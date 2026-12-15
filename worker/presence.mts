import { base64url } from "jose";
import { z } from "zod";
import { canonicalJSON } from "../shared/action.mjs";
import type { PolicyDatabase } from "./issuance.js";
import { COUNTDOWN_MS, pickPlan, secondaryMin, secondaryWindow, sideOf, timing } from "../src/presencePlan.js";

// The first 32 bits of a v4 UUID are random. Reconstruct the issued plan
// from the stored nonce without trusting a client-supplied plan.
const issuedPlan = (nonce: string, turnsOnly: boolean) =>
  pickPlan(() => Number.parseInt(nonce.slice(0, 8), 16) / 2 ** 32, turnsOnly);

const nonceMs = 120_000;
const handoffMs = 180_000;

const REACTION_TOLERANCE_MS = 20;
const step = z.strictObject({
  action: z.enum(["close-eyes", "turn-left", "turn-right"]),
  side: z.enum(["left", "right"]).nullable(),
  cueDelayMs: z.number().int(),
  reactionMs: z.number().int(),
}).refine(({ action, side, cueDelayMs, reactionMs }) => {
  const { minDelay, maxDelay, minReaction, maxReaction } = timing(action);
  return side === sideOf(action) && cueDelayMs >= minDelay && cueDelayMs <= maxDelay &&
    reactionMs >= minReaction - REACTION_TOLERANCE_MS && reactionMs <= maxReaction + REACTION_TOLERANCE_MS;
});
const pass = z.strictObject({
  method: z.literal("smartspectra"), liveSignal: z.literal(true),
  challenge: z.tuple([step, step, step]), completedAt: z.number().int().positive(),
  attention: z.literal("ok"),
});
const storedPass = pass.extend({ plan: z.literal("turns").optional() });
const result = z.discriminatedUnion("attention", [pass, pass.extend({
  attention: z.literal("low"), liveSignal: z.boolean(), challenge: z.array(step).max(3),
})]);
const submission = z.strictObject({ id: z.string(), nonce: z.uuid(), result });

async function hash(value: unknown) {
  const bytes = new TextEncoder().encode(canonicalJSON(value));
  return base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

// Keep even expired attempts while the proposal is live. Otherwise an
// earlier pass could become current again after a later attempt expires.
export async function prunePresence(db: PolicyDatabase, now: number) {
  await db.prepare(`DELETE FROM staging_presence WHERE rowid IN (
    SELECT r.rowid FROM staging_presence r JOIN staging_proposals s ON s.id = r.proposal_id
    WHERE s.status <> 'pending' OR s.expires_at <= ? LIMIT 100
  )`).bind(now).run();
}

export async function presenceOperation(db: PolicyDatabase, agentId: string, body: Record<string, unknown>, start: boolean) {
  const now = Date.now();
  if (typeof body.id !== "string") return null;
  const scope = `FROM staging_proposals s JOIN staging_companions d ON d.agent_id = ?
    JOIN staging_approvers a ON a.id = d.approver_id AND a.revoked_at IS NULL
    WHERE s.id = ? AND s.require_presence = 1 AND s.status = 'pending' AND s.expires_at > ?`;
  if (start) {
    const turnsOnly = body.turnsOnly === true;
    await prunePresence(db, now);
    const nonce = crypto.randomUUID();
    const created = await db.prepare(`INSERT INTO staging_presence
      (id, proposal_id, action_hash, agent_id, approver_id, created_at, expires_at, turns_only)
      SELECT ?, s.id, s.action_hash, d.agent_id, a.id, ?, min(s.expires_at, ?), ? ${scope}
        AND (SELECT count(*) FROM staging_presence r
          WHERE r.proposal_id = s.id AND r.agent_id = d.agent_id AND r.created_at > ?) < 3
      RETURNING id AS nonce, expires_at AS expiresAt,
        (SELECT name FROM staging_approvers WHERE id = staging_presence.approver_id) AS approverName`)
      .bind(nonce, now, now + nonceMs, Number(turnsOnly), agentId, body.id, now, now - nonceMs).first();
    if (created) return { ...created, plan: issuedPlan(nonce, turnsOnly) };
    const eligible = await db.prepare(`SELECT 1 ${scope}`).bind(agentId, body.id, now).first();
    return eligible ? "limit" : null;
  }
  const parsed = submission.safeParse(body);
  if (!parsed.success) return null;
  const { nonce, result: check } = parsed.data;
  const issued = await db.prepare(`SELECT turns_only, created_at FROM staging_presence
    WHERE id = ? AND proposal_id = ? AND agent_id = ? AND used_at IS NULL AND expires_at > ?`)
    .bind(nonce, body.id, agentId, now).first<{ turns_only: number; created_at: number }>();
  if (!issued) return null;
  const plan = issuedPlan(nonce, !!issued.turns_only);
  if (check.challenge.some((step, i) => step.action !== plan[i])) return null;
  if (check.completedAt > now + 5000 || check.completedAt < now - 60_000) return null;
  const accepted = check.attention === "ok";
  if (accepted) {
    // The companion starts its countdown after receiving the nonce. Each
    // step also has an unreported return or eye-closing cue and reaction.
    const minimumMs = check.challenge.reduce((total, { action, cueDelayMs, reactionMs }) =>
      total + cueDelayMs + Math.max(reactionMs, timing(action).minReaction)
        + secondaryMin(action) + secondaryWindow.minReaction, COUNTDOWN_MS);
    if (minimumMs > now - issued.created_at + 2000) return null;
  }
  // A low result spends the nonce, leaving no accepted result to sign.
  const record = issued.turns_only ? { ...check, plan: "turns" } : check;
  const resultHash = accepted ? await hash(record) : null;
  const saved = await db.prepare(`UPDATE staging_presence SET used_at = ?, result_json = ?, result_hash = ?,
      expires_at = CASE WHEN ? = 0 THEN expires_at ELSE min(?,
        (SELECT expires_at FROM staging_proposals WHERE id = staging_presence.proposal_id)) END
    WHERE id = ? AND used_at IS NULL AND expires_at > ? AND created_at <= ?
      AND EXISTS (SELECT 1 FROM current_presence r WHERE r.id = staging_presence.id)
      AND (proposal_id, action_hash, agent_id, approver_id) IN (SELECT s.id, s.action_hash, d.agent_id, a.id ${scope})
    RETURNING expires_at AS expiresAt`)
    .bind(now, accepted ? canonicalJSON(record) : null, resultHash, Number(accepted),
      now + handoffMs, nonce, now, check.completedAt + 5000, agentId, body.id, now).first();
  return accepted ? saved : null;
}

export async function acceptedPresence(db: PolicyDatabase, proposal: string, digest: string, owner: string,
  challengeId: string, recordId?: string) {
  const row = await db.prepare(`SELECT id, result_json, result_hash, used_at, expires_at FROM current_presence
    WHERE proposal_id = ? AND action_hash = ? AND approver_id = ?
      AND used_at IS NOT NULL AND result_hash IS NOT NULL AND (? IS NULL OR id = ?)
    ORDER BY expires_at DESC, used_at DESC, id DESC LIMIT 1`)
    .bind(proposal, digest, owner, recordId ?? null, recordId ?? null)
    .first<{ id: string; result_json: string; result_hash: string; used_at: number; expires_at: number }>();
  if (!row) return;
  if (row.expires_at <= Date.now()) return "expired" as const;
  const check = storedPass.safeParse(JSON.parse(row.result_json)).data;
  if (!check) return;
  if (await hash(check) !== row.result_hash) return;
  const nonce = await hash(["pulsegate-presence-v1", challengeId, digest, row.id, row.result_hash]);
  return { id: row.id, hash: row.result_hash, nonce, expiresAt: row.expires_at,
    claim: { method: check.method, challenge: check.challenge.map(step => step.action), verifiedAt: row.used_at } };
}
