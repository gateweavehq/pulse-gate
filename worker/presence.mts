import { base64url } from "jose";
import * as v from "valibot";
import { canonicalJSON } from "../shared/action.mjs";
import type { PolicyDatabase } from "./issuance.js";
import { COUNTDOWN_MS, pickPlan, secondaryMin, secondaryWindow, sideOf, timing } from "../src/presencePlan.js";
import { zodStrictObject } from "./schema.mjs";

// The first 32 bits of a v4 UUID are random. Reconstruct the issued plan
// from the stored nonce without trusting a client-supplied plan.
const issuedPlan = (nonce: string, turnsOnly: boolean) =>
  pickPlan(() => Number.parseInt(nonce.slice(0, 8), 16) / 2 ** 32, turnsOnly);

const nonceMs = 120_000;
const handoffMs = 180_000;

const REACTION_TOLERANCE_MS = 20;
// Zod 4.6.7's `.int()` means a safe integer; its number refuses ±Infinity.
const int = v.pipe(v.number(), v.safeInteger());
const stepAction = v.picklist(["close-eyes", "turn-left", "turn-right"]);
const step = v.pipe(zodStrictObject({
  action: stepAction,
  side: v.nullable(v.picklist(["left", "right"])),
  cueDelayMs: int,
  reactionMs: int,
}), v.check(({ action, side, cueDelayMs, reactionMs }) => {
  const { minDelay, maxDelay, minReaction, maxReaction } = timing(action);
  return side === sideOf(action) && cueDelayMs >= minDelay && cueDelayMs <= maxDelay &&
    reactionMs >= minReaction - REACTION_TOLERANCE_MS && reactionMs <= maxReaction + REACTION_TOLERANCE_MS;
}));
const passEntries = {
  method: v.literal("smartspectra"), liveSignal: v.literal(true),
  challenge: v.strictTuple([step, step, step]), completedAt: v.pipe(int, v.gtValue(0)),
  attention: v.literal("ok"),
};
const pass = zodStrictObject(passEntries);
const storedPass = v.union([
  zodStrictObject({ ...passEntries, plan: v.optional(v.literal("turns")) }),
  zodStrictObject({
    method: v.literal("smartspectra-server"), liveSignal: v.literal(true), attention: v.literal("ok"),
    completedAt: int,
    challenge: v.union([
      v.strictTuple([zodStrictObject({ action: v.picklist(["turn-left", "turn-right"]) })]),
      v.pipe(v.array(zodStrictObject({ action: stepAction })), v.length(3)),
    ]),
  }),
]);
// Zod's discriminated union on `attention`: the two values differ, so a union decides the same.
const result = v.union([pass, zodStrictObject({
  ...passEntries, attention: v.literal("low"), liveSignal: v.boolean(), challenge: v.pipe(v.array(step), v.maxLength(3)),
})]);
// Zod's uuid without a version: any version from 1 to 8, or the nil and max UUIDs.
const uuid = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const submission = zodStrictObject({ id: v.string(), nonce: v.pipe(v.string(), v.regex(uuid)), result });
/** Read by test/zod-parity.test.mjs, which holds the Zod schemas these replaced. */
export const presenceSchemas = { submission, storedPass };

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
  const parsed = v.safeParse(submission, body);
  if (!parsed.success) return null;
  const { nonce, result: check } = parsed.output;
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
  const stored = v.safeParse(storedPass, JSON.parse(row.result_json));
  if (!stored.success) return;
  const check = stored.output;
  if (await hash(check) !== row.result_hash) return;
  const nonce = await hash(["pulsegate-presence-v1", challengeId, digest, row.id, row.result_hash]);
  return { id: row.id, hash: row.result_hash, nonce, expiresAt: row.expires_at,
    claim: { method: check.method, challenge: check.challenge.map(step => step.action), verifiedAt: row.used_at } };
}

export function browserPlan(nonce: string) {
  const draw = Number.parseInt(nonce.slice(0, 8), 16) / 2 ** 32;
  return [draw < 0.5 ? "turn-left" : "turn-right"] as const;
}

const browserTiming = {
  countdown: 2000,
  steadyBefore: 4500,
  jitter: 500,
  prepareLead: 2000,
  turnAndHold: 2500,
  returnWindow: 2000,
  steadyAfter: 4500,
};

export function browserSchedule(nonce: string) {
  const plan = browserPlan(nonce);
  const { countdown: start, steadyBefore, jitter, prepareLead, turnAndHold, returnWindow, steadyAfter } = browserTiming;
  const first = start + steadyBefore + Number.parseInt(nonce.slice(-4), 16) % (jitter + 1);
  const prepare = first - prepareLead;
  const second = first + turnAndHold;
  const end = second + returnWindow;
  return { plan, cues: [{ start, prepare, first, second, end }], duration: end + steadyAfter };
}

export async function startBrowser(db: PolicyDatabase, owner: string, body: Record<string, unknown>) {
  if (typeof body.id !== "string") return null;
  const now = Date.now();
  await prunePresence(db, now);
  const nonce = crypto.randomUUID();
  const schedule = browserSchedule(nonce);
  const row = await db.prepare(`INSERT INTO staging_presence
    (id, proposal_id, action_hash, agent_id, approver_id, created_at, expires_at, turns_only, schedule)
    SELECT ?, s.id, s.action_hash, 'browser-live', ?, ?, min(s.expires_at, ?), ?, ?
    FROM staging_proposals s WHERE s.id = ? AND s.status = 'pending' AND s.require_presence = 1
      AND s.expires_at > ? AND (SELECT count(*) FROM staging_presence
        WHERE approver_id = ? AND agent_id = 'browser-live' AND created_at > ?) < 5
    RETURNING expires_at AS expiresAt`)
    .bind(nonce, owner, now, now + nonceMs, 1, JSON.stringify(schedule),
      body.id, now, owner, now - nonceMs).first();
  return row && { nonce, ...row, ...schedule };
}

const activeBrowser = `id = ? AND agent_id = 'browser-live' AND approver_id = ?
  AND EXISTS (SELECT 1 FROM current_presence r JOIN staging_proposals s ON s.id = r.proposal_id
    JOIN staging_approvers a ON a.id = r.approver_id
    WHERE r.id = staging_presence.id AND s.action_hash = r.action_hash AND s.require_presence = 1
      AND s.status = 'pending' AND s.expires_at > ? AND a.revoked_at IS NULL)`;

export async function claimBrowser(db: PolicyDatabase, owner: string, nonce: string) {
  const now = Date.now();
  // Charge before forwarding. Completing a proposal must not reset the limit.
  const allowed = await db.prepare(`INSERT INTO live_limits VALUES (?, ?, 1)
    ON CONFLICT(approver_id) DO UPDATE SET
      attempts = CASE WHEN since <= ? THEN 1 ELSE attempts + 1 END,
      since = CASE WHEN since <= ? THEN excluded.since ELSE since END
    WHERE since <= ? OR attempts < 3 RETURNING since`)
    .bind(owner, now, now - nonceMs, now - nonceMs, now - nonceMs).first<{ since: number }>();
  if (!allowed) return "limit";
  const row = await db.prepare(`UPDATE staging_presence SET used_at = ?
    WHERE ${activeBrowser} AND expires_at > ? AND used_at IS NULL RETURNING schedule, expires_at AS expiresAt`)
    .bind(now, nonce, owner, now, now).first<{ schedule: string; expiresAt: number }>();
  return row && { ...row, since: allowed.since, claimedAt: now };
}

export async function releaseBrowser(db: PolicyDatabase, owner: string, nonce: string,
  claim: { since: number; claimedAt: number }, timeout: boolean) {
  // Release the nonce first. Refund the attempt only when the nonce was actually
  // released, and only in the window we charged, so repeated timeouts cannot keep
  // the shared container busy without ever spending an attempt.
  const [released] = await db.batch([
    db.prepare(`UPDATE staging_presence SET used_at = NULL, timeout_retried = timeout_retried + ?
      WHERE id = ? AND approver_id = ? AND used_at = ? AND result_hash IS NULL AND expires_at > ?
        AND (? = 0 OR timeout_retried = 0)`)
      .bind(Number(timeout), nonce, owner, claim.claimedAt, Date.now(), Number(timeout)),
    db.prepare(`UPDATE live_limits SET attempts = attempts - 1 WHERE approver_id = ? AND since = ? AND attempts > 0
      AND EXISTS (SELECT 1 FROM staging_presence WHERE id = ? AND approver_id = ? AND used_at IS NULL AND result_hash IS NULL)`)
      .bind(owner, claim.since, nonce, owner),
  ]);
  return released.meta.changes === 1;
}

export async function acceptBrowser(db: PolicyDatabase, owner: string, nonce: string, schedule: string) {
  const now = Date.now();
  const { plan } = JSON.parse(schedule) as ReturnType<typeof browserSchedule>;
  const record = { method: "smartspectra-server", attention: "ok", liveSignal: true,
    completedAt: now, challenge: plan.map(action => ({ action })) };
  return db.prepare(`UPDATE staging_presence SET used_at = ?, result_json = ?, result_hash = ?, schedule = NULL,
    expires_at = min(?, (SELECT expires_at FROM staging_proposals WHERE id = proposal_id))
    WHERE ${activeBrowser} AND used_at < expires_at AND used_at >= ?
      AND result_hash IS NULL AND schedule = ? RETURNING id`)
    .bind(now, canonicalJSON(record), await hash(record), now + handoffMs,
      nonce, owner, now, now - handoffMs, schedule).first();
}
