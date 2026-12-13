import { getAgentByName, routeAgentRequest } from "agents";
import { agentKeyId, keyHash, matchesHash } from "../shared/agent-key.mjs";
import { serveMcp } from "./staging-mcp.mjs";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { base64url, importJWK, type JWK } from "jose";
import { socketAgentHeader } from "./staging-socket.mjs";
import { ApprovalLive, type LiveState } from "./live.mjs";
import { approveWithPasskey, redeemSignedApproval } from "./approval.mjs";
import { isTopLevelPasskeyResponse } from "./passkeys.js";
import { actionHash, canonicalJSON } from "../shared/action.mjs";
import { Approver, entryFromRow, type QueueRow } from "./approver.mjs";
import { publicKey, sendEmptyPush, validEndpoint } from "./push.mjs";

export { ApprovalLive, Approver };

interface Statement {
  bind(...values: (string | number)[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<WriteResult>;
}
interface WriteResult { success: boolean; meta: { changes: number } }
interface Env {
  Approver: DurableObjectNamespace<Approver>;
  ApprovalLive: DurableObjectNamespace<ApprovalLive>;
  DB: { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<WriteResult[]> };
  STAGING_ENABLED?: string;
  STAGING_ORIGIN: string;
  STAGING_AGENT_KEY?: string;
  STAGING_ACCESS_KEY?: string;
  STAGING_SIGNING_JWK: string;
  STAGING_VAPID_PRIVATE_JWK?: string;
}

const userID = new TextEncoder().encode("pulsegate-staging-tester");
const userHandle = base64url.encode(userID);
const audience = "pulsegate-staging-executor";
const action = { tool: "payments.send", args: { currency: "EUR", amountMinor: 490000, recipient: "vendor@gateweave.com" } };
const summary = "Send €4,900.00 to vendor@gateweave.com (test only)";
const lifetimeMs = 120_000;

type Credential = { id: string; userHandle: string; publicKey: string; counter: number };

type Payment = typeof action.args;
interface Proposal {
  id: string; tool: string; args_json: string; action_hash: string; summary: string;
  status: string; expires_at: number;
}

function allowed(tool: unknown, value: unknown): value is Payment {
  if (tool !== "payments.send" || !value || typeof value !== "object" || Array.isArray(value)) return false;
  const args = value as Payment;
  return Object.keys(args).length === 3 && args.currency === "EUR"
    && Number.isInteger(args.amountMinor) && args.amountMinor >= 1 && args.amountMinor <= 1_000_000
    && typeof args.recipient === "string" && args.recipient.length <= 254
    && /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(args.recipient);
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function bearer(request: Request) {
  const header = request.headers.get("authorization");
  return header?.startsWith("Bearer ") ? header.slice(7) : "";
}

type AgentIdentity = { id: string; isApprover: boolean };

async function agentFrom(request: Request, env: Env): Promise<AgentIdentity | null> {
  const key = bearer(request);
  const legacy = env.STAGING_AGENT_KEY;
  if (legacy && legacy.length >= 32 && matchesHash(key, keyHash(legacy))) return { id: "legacy", isApprover: true };
  const id = agentKeyId(key);
  if (!id) return null;
  const row = await env.DB.prepare("SELECT key_hash, name FROM staging_agents WHERE id = ? AND revoked_at IS NULL")
    .bind(id).first<{ key_hash: string; name: string }>();
  return row && matchesHash(key, row.key_hash) ? { id, isApprover: row.name === "companion" } : null;
}

function testerAuthorized(request: Request, env: Env) {
  const key = env.STAGING_ACCESS_KEY;
  return key && key.length >= 32 && request.headers.get("origin") === env.STAGING_ORIGIN
    && matchesHash(bearer(request), keyHash(key));
}

function missingProposal() {
  return json({ error: "unavailable" }, 404);
}

function field(value: unknown): string {
  return typeof value === "string" && value.length <= 2048 ? value : "";
}

function changed(result: WriteResult): boolean {
  return result.success && result.meta.changes === 1;
}

async function boundedBody(request: Request): Promise<Uint8Array<ArrayBuffer> | Response> {
  const reader = request.body?.getReader();
  if (!reader) return json({ error: "invalid_request" }, 400);
  const buffer = new Uint8Array(16_384);
  let total = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return buffer.subarray(0, total);
      if (total + chunk.value.byteLength > buffer.length) {
        await reader.cancel();
        return json({ error: "request_too_large" }, 413);
      }
      buffer.set(chunk.value, total);
      total += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  const bytes = await boundedBody(request);
  if (bytes instanceof Response) return bytes;
  const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> | null;
  return body && !Array.isArray(body) && typeof body === "object"
    ? body : json({ error: "invalid_request" }, 400);
}

async function publish(env: Env, status: LiveState["status"], id: string, byChallenge = false) {
  try {
    const column = byChallenge ? "challenge_id" : "id";
    const row = await env.DB.prepare(`SELECT id, tool, args_json, summary, expires_at AS expiresAt FROM staging_proposals WHERE ${column} = ?`)
      .bind(id).first<QueueRow>();
    if (!row) return;
    const results = await Promise.allSettled([
      getAgentByName(env.ApprovalLive, row.id).then(async live => {
        await live.publish({ status, summary: row.summary, expiresAt: row.expiresAt, updatedAt: Date.now() });
        if (status === "pending") await live.expireAt(row.expiresAt);
      }),
      getAgentByName(env.Approver, "staging").then(queue => {
        const entry = status === "pending" && entryFromRow(row);
        return entry ? queue.upsert(entry) : queue.remove(row.id);
      }),
    ]);
    if (results.some(result => result.status === "rejected")) console.count("staging live publish failure");
  } catch {
    console.count("staging live publish failure");
  }
}

async function routeLive(request: Request, env: Env, url: URL) {
  // URL.search is empty even when the request target ends in a bare question mark.
  if (request.url.includes("?")) return json({ error: "invalid_request" }, 400);
  const missing = () => json({ error: "not_found" }, 404);
  const response = await routeAgentRequest(request, env, {
    prefix: "staging/agents",
    onBeforeRequest: missing,
    async onBeforeConnect(forwarded, route) {
      const queue = route.className === "Approver" && route.name === "staging"
        && url.pathname === "/staging/agents/approver/staging";
      const proposal = route.className === "ApprovalLive" && url.pathname === "/staging/agents/approval-live/" + route.name;
      if (request.method !== "GET" || (!queue && !proposal)) return missing();
      const agent = url.origin === env.STAGING_ORIGIN && await agentFrom(request, env);
      if (!agent) return json({ error: "unauthorized" }, 401);
      if (queue && !agent.isApprover) return missing();
      if (proposal && !await lookup(env.DB, route.name, agent.isApprover ? undefined : agent.id)) return missingProposal();
      forwarded.headers.set(socketAgentHeader, agent.id);
      forwarded.headers.delete("authorization");
      return forwarded;
    },
  });
  return !response || response.status === 400 ? missing() : response;
}

async function notifySubscribers(db: Env["DB"], secret: string) {
  const jwk = JSON.parse(secret);
  const { results } = await db.prepare("SELECT endpoint FROM staging_push_subscriptions").all<{ endpoint: string }>();
  await Promise.allSettled(results.map(async ({ endpoint }) => {
    const response = await sendEmptyPush(endpoint, jwk);
    if (response.status === 404 || response.status === 410) {
      await db.prepare("DELETE FROM staging_push_subscriptions WHERE endpoint = ?").bind(endpoint).run();
    }
  }));
}

function lookup(db: Env["DB"], id: unknown, owner?: string) {
  const filter = owner === undefined ? "" : " AND coalesce(agent_id, 'legacy') = ?";
  const values = owner === undefined ? [] : [owner];
  return db.prepare(`SELECT id, tool, args_json, action_hash, summary, expires_at,
    CASE WHEN status = 'pending' AND expires_at <= ? THEN 'expired' ELSE status END AS status
    FROM staging_proposals WHERE id = ?${filter}`).bind(Date.now(), field(id), ...values).first<Proposal>();
}

async function expireProposal(env: Env, p: Proposal) {
  if (p.status === "expired") {
    const expired = await env.DB.prepare(`UPDATE staging_proposals SET status = 'expired'
      WHERE id = ? AND status = 'pending' AND expires_at <= ?`).bind(p.id, Date.now()).run();
    if (changed(expired)) await publish(env, "expired", p.id);
  }
}

async function redeem(env: Env, token: string, digest: string) {
  const { kty, crv, x } = JSON.parse(env.STAGING_SIGNING_JWK) as JWK;
  const publicKey = await importJWK({ kty, crv, x } as JWK, "Ed25519");
  if (publicKey instanceof Uint8Array || publicKey.type !== "public") return json({ error: "staging_unavailable" }, 503);
  const used = await redeemSignedApproval(env.DB, token, { audience, actionHash: digest }, { issuer: env.STAGING_ORIGIN, keyId: "pulsegate-staging-1", publicKey });
  return used ? json({ simulated: true }) : json({ error: "receipt_refused" }, 409);
}

async function agentOperation(env: Env, ctx: ExecutionContext, agent: AgentIdentity, route: string, body: Record<string, unknown>, storedAction = false) {
  const db = env.DB;
  const approvalUrl = (id: string) => env.STAGING_ORIGIN + "/staging/#approve=" + id;
  switch (route) {
    case "propose": {
      const { tool, args } = body;
      if (!allowed(tool, args)) return json({ error: "action_not_allowed" }, 400);
      const id = crypto.randomUUID();
      const digest = await actionHash(tool, args);
      const summary = `Send €${(args.amountMinor / 100).toFixed(2)} to ${args.recipient} (test only)`;
      const now = Date.now();
      const result = await db.prepare(`INSERT INTO staging_proposals
        (id, tool, args_json, action_hash, summary, status, created_at, expires_at, agent_id)
        SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, ? WHERE
        (SELECT count(*) FROM staging_proposals WHERE status = 'pending' AND expires_at > ?) < 50
        AND (SELECT count(*) FROM staging_proposals WHERE status = 'pending' AND expires_at > ?
          AND coalesce(agent_id, 'legacy') = ?) < 10`)
        .bind(id, "payments.send", canonicalJSON(args), digest, summary, now, now + 300_000, agent.id, now, now, agent.id).run();
      if (!changed(result)) return json({ error: "too_many_pending" }, 409);
      if (env.STAGING_VAPID_PRIVATE_JWK) {
        ctx.waitUntil(notifySubscribers(db, env.STAGING_VAPID_PRIVATE_JWK).catch(() => console.count("staging push failure")));
      }
      await publish(env, "pending", id);
      return json({ id, digest, summary, approvalUrl: approvalUrl(id), expiresAt: now + 300_000 });
    }
    case "pending": {
      const { results } = await db.prepare(`SELECT id, tool, args_json, action_hash, summary, expires_at
        FROM staging_proposals WHERE status = 'pending' AND expires_at > ?
        AND (? = 1 OR coalesce(agent_id, 'legacy') = ?)
        ORDER BY created_at DESC, rowid DESC LIMIT 50`).bind(Date.now(), Number(agent.isApprover), agent.id).all<Proposal>();
      return json(results.map(p => ({ id: p.id, tool: p.tool, args: JSON.parse(p.args_json),
        digest: p.action_hash, summary: p.summary, expiresAt: p.expires_at, approvalUrl: approvalUrl(p.id) })));
    }
    case "status":
    case "redeem": {
      const observeOnly = route === "status" && body.observeOnly === true;
      const p = await lookup(db, body.id, agent.isApprover && observeOnly ? undefined : agent.id);
      if (!p) return missingProposal();
      if (route === "status") {
        await expireProposal(env, p);
        if (p.status === "approved" && !observeOnly) {
          const claimed = await db.prepare(`UPDATE staging_proposals SET token_taken_at = ?
            WHERE id = ? AND status = 'approved' AND token_taken_at IS NULL AND token IS NOT NULL
            RETURNING status, expires_at AS expiresAt, token`).bind(Date.now(), field(body.id)).first();
          if (claimed) return json(claimed);
        }
        return json({ status: p.status, expiresAt: p.expires_at });
      }
      const tool = storedAction ? p.tool : body.tool;
      const args = storedAction ? JSON.parse(p.args_json) : body.args;
      if (!allowed(tool, args)) return json({ error: "receipt_refused" }, 409);
      const digest = await actionHash(tool, args);
      const token = field(body.token);
      const match = await db.prepare(`SELECT id FROM staging_proposals
        WHERE id = ? AND action_hash = ? AND status = 'approved' AND token = ?`)
        .bind(p.id, digest, token).first();
      if (!match) return json({ error: "receipt_refused" }, 409);
      const response = await redeem(env, token, digest);
      if (response.ok) await publish(env, "redeemed", p.id);
      return response;
    }
    default:
      return json({ error: "not_found" }, 404);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (env.STAGING_ENABLED !== "true") return json({ error: "not_found" }, 404);
    try {
      if (url.pathname.startsWith("/staging/agents/")) return await routeLive(request, env, url);
      if (url.pathname === "/staging/mcp") {
        const agent = url.origin === env.STAGING_ORIGIN && await agentFrom(request, env);
        if (!agent) return json({ error: "unauthorized" }, 401);
        if (request.body) {
          const bytes = await boundedBody(request);
          if (bytes instanceof Response) return bytes;
          request = new Request(request, { body: bytes });
        }
        return await serveMcp(request, agent.id, (route, body) => agentOperation(env, ctx, agent, route, body, true));
      }
      if (!url.pathname.startsWith("/staging/api/")) return json({ error: "not_found" }, 404);
      if (request.method === "GET" && url.pathname === "/staging/api/push/key" && url.origin === env.STAGING_ORIGIN) {
        try {
          return json({ publicKey: await publicKey(JSON.parse(env.STAGING_VAPID_PRIVATE_JWK ?? "")) });
        } catch { return json({ error: "push_unavailable" }, 503); }
      }
      if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
      if (url.origin !== env.STAGING_ORIGIN) return json({ error: "unauthorized" }, 401);
      const agentRoute = url.pathname.startsWith("/staging/api/agent/");
      const agent = agentRoute ? await agentFrom(request, env) : null;
      if (agentRoute ? !agent : !testerAuthorized(request, env)) return json({ error: "unauthorized" }, 401);
      const body = await readBody(request);
      if (body instanceof Response) return body;

      if (agent) return await agentOperation(env, ctx, agent, url.pathname.slice("/staging/api/agent/".length), body);

      const rpID = url.hostname;
      const origin = env.STAGING_ORIGIN;
      const db = env.DB;
      const unavailable = () => json({ error: "approval_unavailable" }, 409);
      const keyConfig = { issuer: origin, keyId: "pulsegate-staging-1" };

      switch (url.pathname) {
        case "/staging/api/push/subscribe":
        case "/staging/api/push/unsubscribe": {
          const { endpoint } = body;
          const subscribe = url.pathname.endsWith("/subscribe");
          if (subscribe && !env.STAGING_VAPID_PRIVATE_JWK) return json({ error: "push_unavailable" }, 503);
          if (!validEndpoint(endpoint)) return json({ error: "invalid_endpoint" }, 400);
          if (subscribe) {
            await db.batch([
              db.prepare("INSERT OR IGNORE INTO staging_push_subscriptions(endpoint, created_at) VALUES (?, ?)").bind(endpoint, Date.now()),
              db.prepare(`DELETE FROM staging_push_subscriptions WHERE endpoint IN
                (SELECT endpoint FROM staging_push_subscriptions ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 10)`),
            ]);
          } else {
            await db.prepare("DELETE FROM staging_push_subscriptions WHERE endpoint = ?").bind(endpoint).run();
          }
          return json({ ok: true });
        }
        case "/staging/api/proposal": {
          const p = await lookup(db, body.id);
          if (!p) return unavailable();
          await expireProposal(env, p);
          return json({ status: p.status, expiresAt: p.expires_at, summary: p.summary, tool: p.tool, args: JSON.parse(p.args_json) });
        }
        case "/staging/api/enroll/start": {
          const options = await generateRegistrationOptions({
            rpName: "PulseGate staging", rpID, userID, userName: "staging-tester",
            attestationType: "none", authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
          });
          const id = crypto.randomUUID();
          await db.prepare("DELETE FROM staging_enrollments WHERE expires_at <= ?").bind(Date.now()).run();
          await db.prepare("INSERT INTO staging_enrollments VALUES (?, ?, ?)")
            .bind(id, options.challenge, Date.now() + lifetimeMs).run();
          return json({ id, options });
        }
        case "/staging/api/enroll/finish": {
          const id = field(body.id);
          const pending = await db.prepare("SELECT challenge FROM staging_enrollments WHERE id = ? AND expires_at > ?")
            .bind(id, Date.now()).first<{ challenge: string }>();
          if (!pending) return json({ error: "enrollment_expired" }, 409);
          const response = body.response as RegistrationResponseJSON | undefined;
          if (!response || !isTopLevelPasskeyResponse(response.response?.clientDataJSON)) {
            return json({ error: "passkey_refused" }, 403);
          }
          const result = await verifyRegistrationResponse({
            response,
            expectedChallenge: pending.challenge, expectedOrigin: origin, expectedRPID: rpID,
            requireUserVerification: true,
          }).catch(() => null);
          if (!result?.verified || !result.registrationInfo) return json({ error: "passkey_refused" }, 403);
          const { credential } = result.registrationInfo;
          const now = Date.now();
          const [inserted, deleted] = await db.batch([
            db.prepare(`INSERT INTO approval_passkeys (id, user_handle, public_key, counter)
              SELECT ?, ?, ?, ? FROM staging_enrollments WHERE id = ? AND challenge = ? AND expires_at > ?`)
              .bind(credential.id, userHandle, base64url.encode(credential.publicKey), credential.counter, id, pending.challenge, now),
            db.prepare("DELETE FROM staging_enrollments WHERE id = ? AND challenge = ? AND expires_at > ?")
              .bind(id, pending.challenge, now),
          ]);
          return changed(inserted) && changed(deleted)
            ? json({ credentialId: credential.id })
            : json({ error: "enrollment_expired" }, 409);
        }
        case "/staging/api/approval/start": {
          const credential = await db.prepare("SELECT id FROM approval_passkeys WHERE id = ? AND user_handle = ? AND revoked_at IS NULL")
            .bind(field(body.credentialId), userHandle).first<{ id: string }>();
          if (!credential) return json({ error: "enroll_passkey_first" }, 409);
          const options = await generateAuthenticationOptions({
            rpID, allowCredentials: [{ id: credential.id }], userVerification: "required",
          });
          const id = crypto.randomUUID();
          const now = Date.now();
          if (body.proposalId !== undefined) {
            const p = await lookup(db, body.proposalId);
            if (!p || p.status !== "pending") return unavailable();
            const [linked, inserted] = await db.batch([
              db.prepare(`UPDATE staging_proposals SET challenge_id = ? WHERE id = ? AND status = 'pending'
                AND expires_at > ? AND (challenge_id IS NULL OR challenge_id IN
                  (SELECT id FROM challenges WHERE status = 'pending' AND expires_at <= ?))`)
                .bind(id, p.id, now, now),
              db.prepare(`INSERT INTO challenges (id, action_hash, summary, nonce, prompt, created_at, expires_at,
                approval_credential_id, approval_audience)
                SELECT challenge_id, action_hash, summary, ?, 'passkey', ?, min(expires_at, ?), ?, ?
                FROM staging_proposals WHERE id = ? AND challenge_id = ?`)
                .bind(options.challenge, now, now + lifetimeMs, credential.id, audience, p.id, id),
            ]);
            return changed(linked) && changed(inserted) ? json({ id, summary: p.summary, options }) : unavailable();
          }
          const digest = await actionHash(action.tool, action.args);
          await db.prepare(`INSERT INTO challenges (id, action_hash, summary, nonce, prompt, created_at, expires_at,
              approval_credential_id, approval_audience) VALUES (?, ?, ?, ?, 'passkey', ?, ?, ?, ?)`)
            .bind(id, digest, summary, options.challenge, now, now + lifetimeMs, credential.id, audience).run();
          return json({ id, summary, options });
        }
        case "/staging/api/approval/finish": {
          const id = field(body.id);
          const snapshot = await db.prepare(`SELECT c.nonce, c.action_hash AS actionHash, s.id AS proposalId, p.id, p.user_handle AS userHandle, p.public_key AS publicKey, p.counter
              FROM challenges c JOIN approval_passkeys p ON p.id = c.approval_credential_id
              LEFT JOIN staging_proposals s ON s.challenge_id = c.id
              WHERE c.id = ? AND c.status = 'pending' AND c.approval_audience = ?
                AND c.expires_at > ? AND p.user_handle = ? AND p.revoked_at IS NULL`)
            .bind(id, audience, Date.now(), userHandle).first<Credential & { nonce: string; actionHash: string; proposalId: string | null }>();
          if (!snapshot) return json({ error: "approval_unavailable" }, 409);
          const privateKey = await importJWK(JSON.parse(env.STAGING_SIGNING_JWK) as JWK, "Ed25519");
          if (privateKey instanceof Uint8Array || privateKey.type !== "private") return json({ error: "staging_unavailable" }, 503);
          const { nonce, actionHash: digest, proposalId, ...credential } = snapshot;
          const token = await approveWithPasskey(db, body.response as AuthenticationResponseJSON, {
            challenge: { id, nonce, actionHash: digest, audience }, credential,
          }, { ...keyConfig, origin, rpID, privateKey });
          if (!token) return json({ error: "passkey_or_approval_refused" }, 403);
          if (!proposalId) return json({ token });
          const stored = await db.prepare(`UPDATE staging_proposals SET status = 'approved', token = ?
            WHERE id = ? AND challenge_id = ? AND action_hash = ? AND status = 'pending'`)
            .bind(token, proposalId, id, digest).run();
          if (!changed(stored)) return unavailable();
          await publish(env, "approved", proposalId);
          return json({ approved: true });
        }
        case "/staging/api/approval/reject": {
          // Success is the returned row: D1 counts the proposal trigger's write in meta.changes.
          const rejected = await db.prepare(`UPDATE challenges SET status = 'rejected'
            WHERE id = ? AND approval_audience = ? AND status = 'pending' AND expires_at > ?
              AND NOT EXISTS (SELECT 1 FROM staging_proposals p WHERE p.challenge_id = challenges.id
                AND (p.action_hash <> challenges.action_hash OR p.status <> 'pending'))
            RETURNING id`)
            .bind(field(body.id), audience, Date.now()).first<{ id: string }>();
          if (rejected) await publish(env, "rejected", rejected.id, true);
          return rejected ? json({ rejected: true }) : json({ error: "approval_unavailable" }, 409);
        }
        case "/staging/api/redeem":
          return redeem(env, field(body.token), await actionHash(action.tool, action.args));
        default:
          return json({ error: "not_found" }, 404);
      }
    } catch (error) {
      if (error instanceof SyntaxError) return json({ error: "invalid_request" }, 400);
      return json({ error: "staging_unavailable" }, 503);
    }
  },
};
