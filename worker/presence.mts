import { base64url } from "jose";
import { z } from "zod";
import { canonicalJSON } from "../shared/action.mjs";
import type { PolicyDatabase } from "./issuance.js";
import { pickPlan, sideOf, timing } from "../src/presencePlan.js";

// The first 32 bits of a v4 UUID are random. Reconstruct the issued plan
// from the stored nonce without trusting a client-supplied plan.
const issuedPlan = (nonce: string) => pickPlan(() => Number.parseInt(nonce.slice(0, 8), 16) / 2 ** 32);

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
const result = z.discriminatedUnion("attention", [pass, pass.extend({
  attention: z.literal("low"), liveSignal: z.boolean(), challenge: z.array(step).max(3),
})]);
const submission = z.strictObject({ id: z.string(), nonce: z.uuid(), result });

async function hash(value: unknown) {
  const bytes = new TextEncoder().encode(canonicalJSON(value));
  return base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export async function presenceOperation(db: PolicyDatabase, agentId: string, body: Record<string, unknown>, start: boolean) {
  const now = Date.now();
  if (typeof body.id !== "string") return null;
  const scope = `FROM staging_proposals s JOIN staging_companions d ON d.agent_id = ?
    JOIN staging_approvers a ON a.id = d.approver_id AND a.revoked_at IS NULL
    WHERE s.id = ? AND s.require_presence = 1 AND s.status = 'pending' AND s.expires_at > ?`;
  if (start) {
    await db.prepare("DELETE FROM staging_presence WHERE expires_at <= ?").bind(now).run();
    const nonce = crypto.randomUUID();
    const created = await db.prepare(`INSERT INTO staging_presence
      (id, proposal_id, action_hash, agent_id, approver_id, created_at, expires_at)
      SELECT ?, s.id, s.action_hash, d.agent_id, a.id, ?, min(s.expires_at, ?) ${scope}
        AND (SELECT count(*) FROM staging_presence r
          WHERE r.proposal_id = s.id AND r.agent_id = d.agent_id AND r.expires_at > ?) < 5
      RETURNING id AS nonce, expires_at AS expiresAt,
        (SELECT name FROM staging_approvers WHERE id = staging_presence.approver_id) AS approverName`)
      .bind(nonce, now, now + 120_000, agentId, body.id, now, now).first();
    if (created) return { ...created, plan: issuedPlan(nonce) };
    const eligible = await db.prepare(`SELECT 1 ${scope}`).bind(agentId, body.id, now).first();
    return eligible ? "limit" : null;
  }
  const parsed = submission.safeParse(body);
  if (!parsed.success) return null;
  const { nonce, result: check } = parsed.data;
  const plan = issuedPlan(nonce);
  if (check.challenge.some((step, i) => step.action !== plan[i])) return null;
  if (check.completedAt > now + 5000 || check.completedAt < now - 60_000) return null;
  const accepted = check.attention === "ok";
  // A low result spends the nonce, leaving no accepted result to sign.
  const resultHash = accepted ? await hash(check) : null;
  const saved = await db.prepare(`UPDATE staging_presence SET used_at = ?, result_json = ?, result_hash = ?,
      expires_at = min(expires_at, ?)
    WHERE id = ? AND used_at IS NULL AND expires_at > ? AND created_at <= ?
      AND EXISTS (SELECT 1 FROM current_presence r WHERE r.id = staging_presence.id)
      AND (proposal_id, action_hash, agent_id, approver_id) IN (SELECT s.id, s.action_hash, d.agent_id, a.id ${scope})
    RETURNING expires_at AS expiresAt`)
    .bind(now, accepted ? canonicalJSON(check) : null, resultHash,
      now + (accepted ? 60_000 : 120_000), nonce, now, check.completedAt + 5000, agentId, body.id, now).first();
  return accepted ? saved : null;
}

export async function acceptedPresence(db: PolicyDatabase, proposal: string, digest: string, owner: string,
  challengeId: string, recordId?: string) {
  const row = await db.prepare(`SELECT id, result_json, result_hash, used_at, expires_at FROM current_presence
    WHERE proposal_id = ? AND action_hash = ? AND approver_id = ? AND expires_at > ?
      AND used_at IS NOT NULL AND result_hash IS NOT NULL AND (? IS NULL OR id = ?) ORDER BY used_at DESC, id DESC LIMIT 1`)
    .bind(proposal, digest, owner, Date.now(), recordId ?? null, recordId ?? null)
    .first<{ id: string; result_json: string; result_hash: string; used_at: number; expires_at: number }>();
  if (!row) return;
  const check = result.safeParse(JSON.parse(row.result_json)).data;
  if (!check) return;
  if (check.attention !== "ok" || await hash(check) !== row.result_hash) return;
  const nonce = await hash(["pulsegate-presence-v1", challengeId, digest, row.id, row.result_hash]);
  return { id: row.id, hash: row.result_hash, nonce, expiresAt: row.expires_at,
    claim: { method: check.method, challenge: check.challenge.map(step => step.action), verifiedAt: row.used_at } };
}
