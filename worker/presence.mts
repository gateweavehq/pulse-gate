import { base64url } from "jose";
import { z } from "zod";
import { canonicalJSON } from "../shared/action.mjs";
import type { PolicyDatabase } from "./issuance.js";

const step = z.strictObject({
  action: z.enum(["blink-twice", "turn-left", "turn-right"]),
  duration: z.number().int().positive().max(8000),
});
const result = z.strictObject({
  method: z.literal("smartspectra"), pulseDetected: z.literal(true),
  challenge: z.tuple([step, step]), completedAt: z.number().int().positive(),
  attention: z.enum(["ok", "low"]),
});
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
    return db.prepare(`INSERT INTO staging_presence
      (id, proposal_id, action_hash, agent_id, approver_id, created_at, expires_at)
      SELECT ?, s.id, s.action_hash, d.agent_id, a.id, ?, min(s.expires_at, ?) ${scope}
      RETURNING id AS nonce, expires_at AS expiresAt`)
      .bind(crypto.randomUUID(), now, now + 120_000, agentId, body.id, now).first();
  }
  const parsed = submission.safeParse(body);
  if (!parsed.success) return null;
  const { nonce, result: check } = parsed.data;
  if (check.completedAt > now + 5000 || check.completedAt < now - 60_000) return null;
  const accepted = check.attention === "ok";
  // A low result spends the nonce, leaving no accepted result to sign.
  const resultHash = accepted ? await hash(check) : null;
  const saved = await db.prepare(`UPDATE staging_presence SET used_at = ?, result_json = ?, result_hash = ?,
      expires_at = min(expires_at, ?)
    WHERE id = ? AND used_at IS NULL AND expires_at > ? AND created_at <= ?
      AND (proposal_id, action_hash, agent_id, approver_id) IN (SELECT s.id, s.action_hash, d.agent_id, a.id ${scope})
    RETURNING expires_at AS expiresAt`)
    .bind(now, accepted ? canonicalJSON(check) : null, resultHash,
      now + 60_000, nonce, now, check.completedAt + 5000, agentId, body.id, now).first();
  return accepted ? saved : null;
}

export async function acceptedPresence(db: PolicyDatabase, proposal: string, digest: string, owner: string,
  challengeId: string, recordId?: string) {
  const row = await db.prepare(`SELECT id, result_json, result_hash, used_at, expires_at FROM staging_presence
    WHERE proposal_id = ? AND action_hash = ? AND approver_id = ? AND expires_at > ?
      AND used_at IS NOT NULL AND result_hash IS NOT NULL AND (? IS NULL OR id = ?) ORDER BY used_at DESC, rowid DESC LIMIT 1`)
    .bind(proposal, digest, owner, Date.now(), recordId ?? null, recordId ?? null)
    .first<{ id: string; result_json: string; result_hash: string; used_at: number; expires_at: number }>();
  if (!row) return;
  const check = result.parse(JSON.parse(row.result_json));
  if (check.attention !== "ok" || await hash(check) !== row.result_hash) return;
  const nonce = await hash(["pulsegate-presence-v1", challengeId, digest, row.id, row.result_hash]);
  return { id: row.id, hash: row.result_hash, nonce, expiresAt: row.expires_at,
    claim: { method: check.method, challenge: check.challenge.map(step => step.action), verifiedAt: row.used_at } };
}
