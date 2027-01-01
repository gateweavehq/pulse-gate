import clipCopy from "../shared/clip-copy.cjs";
import { expireClips, retention, storeClip, type ClipEnv } from "./retention.mjs";
import rejectReasons from "../shared/reject-reasons.cjs";
import ruleLimits from "../shared/rule-limits.cjs";
import { notFound } from "./not-found.js";
import * as Sentry from "@sentry/cloudflare";
import { getAgentByName, routeAgentRequest } from "agents";
import { agentKeyId, keyHash, matchesHash } from "../shared/agent-key.mjs";
import { autoApprovable, describeAction, maxPayment, needsLiveCheck, policyGuide, validateAction } from "./actions.mjs";
import { startBrowser, claimBrowser, releaseBrowser, acceptBrowser, presenceOperation, acceptedPresence, prunePresence } from "./presence.mjs";
import { sandboxPayment } from "./stripe.mjs";
import { serveMcp } from "./staging-mcp.mjs";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { base64url, importJWK, type JWK, jwtVerify } from "jose";
import { socketAgentHeader } from "./staging-socket.mjs";
import { ApprovalLive, type LiveState } from "./live.mjs";
import { approveByPolicy, approveWithPasskey, redeemSignedApproval } from "./approval.mjs";
import type { PolicyDatabase, WriteResult } from "./issuance.js";
import { isTopLevelPasskeyResponse, verifyApprovalPasskey } from "./passkeys.js";
import { type DemoEnv, pruneDemo, serveDemo } from "./demo.mjs";
import { actionHash, canonicalJSON } from "../shared/action.mjs";
import { Approver, entryFromRow, type QueueRow } from "./approver.mjs";
import { publicKey, readPushKeys, sendApprovalPush, sendPush, validEndpoint } from "./push.mjs";
import { singleAppleDestination, targetedTestEnabled, type Destination } from "./targeted.mjs";
import { approverHash, connectivityNonce, connectivityPayload, connectivityWindowMs, singleFcmDestination, validSwVersion,
  type PingDestination } from "./connectivity.mjs";

export { ApprovalLive, Approver };

interface Env extends ClipEnv, DemoEnv {
  LIVE_CHECK?: DurableObjectNamespace;
  STRIPE_SANDBOX_KEY?: string;
  SENTRY_DSN?: string;
  STAGING_ALLOW_DEMO_SECOND_REDEEM?: string;
  Approver: DurableObjectNamespace<Approver>;
  ApprovalLive: DurableObjectNamespace<ApprovalLive>;
  DB: PolicyDatabase;
  STAGING_ENABLED?: string;
  STAGING_ORIGIN: string;
  STAGING_AGENT_KEY?: string;
  STAGING_ACCESS_KEY?: string;
  STAGING_SIGNING_JWK: string;
  STAGING_VAPID_PRIVATE_JWK?: string;
  // Staging only, set on a temporary deployment for one targeted test push.
  STAGING_TARGETED_TEST_PUSH?: string;
  // Staging only, set on a temporary deployment for one neutral connectivity push.
  STAGING_CONNECTIVITY_PING?: string;
}

const userID = new TextEncoder().encode("pulsegate-staging-tester");
const userHandle = base64url.encode(userID);
const signingKeyId = "pulsegate-staging-1";
const audience = "pulsegate-staging-executor";
const action = { tool: "payments.send", args: { currency: "EUR", amountMinor: 490000, recipient: "vendor@gateweave.com" } };
const summary = "Send €4,900.00 to vendor@gateweave.com (test only)";
const lifetimeMs = 120_000;

type Credential = { id: string; userHandle: string; publicKey: string; counter: number };

interface Proposal {
  reject_reason: string | null;
  reject_note: string | null;
  require_presence: number;
  id: string; tool: string; args_json: string; action_hash: string; summary: string;
  status: string; expires_at: number; reason: string | null; agentName: string | null; agentId: string | null; receiptExpiresAt?: number;
  ownerApproverId: string | null;
}

const proposalColumns = `require_presence, reject_reason, reject_note, id, tool, args_json, action_hash, summary, expires_at, reason, agent_id AS agentId, owner_approver_id AS ownerApproverId,
  (SELECT a.name FROM staging_agents a WHERE a.id = staging_proposals.agent_id) AS agentName`;

function rejection(p: Proposal) {
  if (p.status === "rejected") return { rejectReason: p.reject_reason, rejectNote: p.reject_note };
}

function presentation(p: Proposal) {
  try {
    const view = describeAction(p.tool, JSON.parse(p.args_json));
    if (view) return { ...view, ...(p.require_presence && { requirePresence: true }), summary: p.summary, reason: p.reason, agentName: p.agentName };
  } catch { /* Older rows may no longer be valid JSON. */ }
  return null;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function agentUnauthorized() {
  const response = json({
    error: "unauthorized",
    detail: "Send Authorization: Bearer <agent key>. Keys are issued per agent by the operator.",
  }, 401);
  response.headers.set("WWW-Authenticate", "Bearer");
  return response;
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

const sessionSeconds = 12 * 60 * 60;
const cookieName = "__Host-pg_session";
type Session = { id: string; name: string; token_hash: string; created_at: number; passkey_id: string | null };

function migrationKey(env: Env) {
  const key = env.STAGING_ACCESS_KEY;
  return key && key.length >= 32 ? key : null;
}

async function readSession(request: Request, env: Env) {
  const token = request.headers.get("cookie")?.match(/(?:^|;\s*)__Host-pg_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
  if (!token) return null;
  const now = Date.now();
  const session = await env.DB.prepare(`SELECT a.id, a.name, s.token_hash, s.created_at, s.last_seen_at, s.passkey_id FROM staging_sessions s
    JOIN staging_approvers a ON a.id = s.approver_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND s.revoked_at IS NULL AND a.revoked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM approval_passkeys WHERE id = s.passkey_id AND revoked_at IS NOT NULL)`)
    .bind(keyHash(token), now).first<Session & { last_seen_at: number | null }>();
  const cutoff = now - 300_000;
  if (session && (session.last_seen_at === null || session.last_seen_at <= cutoff)) {
    // Activity is informational: a failed write must never fail the request.
    try {
      await env.DB.prepare(`UPDATE staging_sessions SET last_seen_at = ? WHERE token_hash = ?
        AND (last_seen_at IS NULL OR last_seen_at <= ?)`).bind(now, session.token_hash, cutoff).run();
    } catch { /* Keep serving the request. */ }
  }
  return session;
}

function browserLabel(request: Request) {
  const ua = request.headers.get("User-Agent") ?? "";
  const browser = /Edg(e|A|iOS)?\//i.test(ua) ? "Edge"
    : /Firefox|FxiOS/i.test(ua) ? "Firefox"
    : /Chrome|CriOS/i.test(ua) ? "Chrome"
    : /Safari/i.test(ua) ? "Safari" : "Browser";
  const platform = /iPhone/i.test(ua) ? "iPhone" : /iPad/i.test(ua) ? "iPad"
    : /Android/i.test(ua) ? "Android" : /Windows/i.test(ua) ? "Windows"
    : /Macintosh/i.test(ua) ? "Mac" : /Linux/i.test(ua) ? "Linux" : "";
  return platform ? browser + " on " + platform : browser;
}

function requireRecentSession(session: Session, now: number) {
  if (session.created_at > now || now - session.created_at > 600_000) return json({ error: "step_up_required" }, 403);
}

async function listDevices(db: Env["DB"], session: Session) {
  const [sessions, passkeys, companions] = await Promise.all([
    db.prepare(`SELECT substr(token_hash, 1, 24) AS id, user_agent_label AS label, created_at AS createdAt,
      last_seen_at AS lastSeenAt, expires_at AS expiresAt, token_hash = ? AS current
      FROM staging_sessions WHERE approver_id = ? AND expires_at > ? AND revoked_at IS NULL
      ORDER BY current DESC, coalesce(last_seen_at, created_at) DESC`)
      .bind(session.token_hash, session.id, Date.now()).all<{ current: number }>(),
    db.prepare(`SELECT id, label, created_at AS createdAt, last_used_at AS lastUsedAt
      FROM approval_passkeys WHERE approver_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`)
      .bind(session.id).all(),
    db.prepare(`SELECT a.id AS agentId, a.name FROM staging_companions c JOIN staging_agents a ON a.id = c.agent_id
      WHERE c.approver_id = ? AND a.revoked_at IS NULL`).bind(session.id).all(),
  ]);
  return json({
    sessions: sessions.results.map(row => ({ ...row, current: !!row.current })),
    passkeys: passkeys.results,
    companions: companions.results,
  });
}

async function changeDevice(db: Env["DB"], session: Session, path: string, body: Record<string, unknown>) {
  const now = Date.now();
  const id = field(body.id);
  const missing = () => json({ error: "device_unavailable" }, 404);
  const done = () => json({ ok: true });
  if (path === "/api/devices/session/revoke") {
    const revoked = await db.prepare(`UPDATE staging_sessions SET revoked_at = ?
      WHERE approver_id = ? AND substr(token_hash, 1, 24) = ? AND revoked_at IS NULL AND expires_at > ?
      RETURNING token_hash`).bind(now, session.id, id, now).first<{ token_hash: string }>();
    if (!revoked) return missing();
    return revoked.token_hash === session.token_hash ? sessionResponse({ signedIn: false }, "") : done();
  }
  if (path === "/api/devices/sessions/revoke-others") {
    await db.prepare(`UPDATE staging_sessions SET revoked_at = ?
      WHERE approver_id = ? AND token_hash <> ? AND revoked_at IS NULL AND expires_at > ?`)
      .bind(now, session.id, session.token_hash, now).run();
    return done();
  }
  const challenge = requireRecentSession(session, now);
  if (challenge) return challenge;
  if (path === "/api/devices/passkey/rename") {
    const label = typeof body.label === "string" ? body.label.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
    if (!label || [...label].length > 40) return json({ error: "invalid_label" }, 400);
    const result = await db.prepare(`UPDATE approval_passkeys SET label = ?
      WHERE approver_id = ? AND id = ? AND revoked_at IS NULL`).bind(label, session.id, id).run();
    return changed(result) ? done() : missing();
  }
  if (path === "/api/devices/passkey/remove") {
    const [result] = await db.batch([
      db.prepare(`UPDATE approval_passkeys SET revoked_at = ?
        WHERE approver_id = ? AND id = ? AND revoked_at IS NULL
        AND (SELECT count(*) FROM approval_passkeys WHERE approver_id = ? AND id <> ? AND revoked_at IS NULL) > 0`)
        .bind(now, session.id, id, session.id, id),
      db.prepare(`UPDATE staging_sessions SET revoked_at = ?
        WHERE changes() = 1 AND approver_id = ? AND passkey_id = ? AND revoked_at IS NULL`)
        .bind(now, session.id, id),
    ]);
    if (changed(result)) return session.passkey_id === id ? sessionResponse({ ok: true, signedOut: true }, "") : done();
    const active = await db.prepare("SELECT id FROM approval_passkeys WHERE approver_id = ? AND id = ? AND revoked_at IS NULL")
      .bind(session.id, id).first();
    return active ? json({ error: "last_passkey" }, 409) : missing();
  }
  if (path === "/api/devices/companion/unlink") {
    const result = await db.prepare("DELETE FROM staging_companions WHERE approver_id = ? AND agent_id = ?")
      .bind(session.id, field(body.agentId)).run();
    return changed(result) ? done() : missing();
  }
  return missing();
}

function sessionResponse(body: unknown, token: string) {
  const response = json(body);
  response.headers.set("Set-Cookie", `${cookieName}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${token ? sessionSeconds : 0}`);
  return response;
}

function newSessionToken() {
  return base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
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

const guideCodes = new Set(["import", "fileset", "wasm_compile", "wasm_runtime", "csp", "webgl", "model", "memory", "timeout", "other"]);

function guideError(value: string | null) {
  // Two 12-character codes plus "gpu:" and ",cpu:".
  if (!value || value.length > 33) return "na";
  const pair = /^gpu:([a-z_]+),cpu:([a-z_]+)$/.exec(value);
  return pair && guideCodes.has(pair[1]) && guideCodes.has(pair[2]) ? value : "na";
}

async function boundedBody(request: Request, limit = 16_384): Promise<Uint8Array<ArrayBuffer> | Response> {
  const reader = request.body?.getReader();
  if (!reader) return json({ error: "invalid_request" }, 400);
  const buffer = new Uint8Array(limit);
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

async function submitBrowser(request: Request, env: Env, owner: string, nonce: string, ctx: ExecutionContext, policy: ReturnType<typeof retention>) {
  const fail = (status: number) => json({ pass: false, reason: "processing_error" }, status);
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "video/webm" && type !== "video/mp4") return fail(415);
  const limit = 25 * 1024 * 1024;
  if (Number(request.headers.get("content-length")) > limit) return fail(413);
  const claim = await claimBrowser(env.DB, owner, nonce);
  if (claim === "limit") return fail(429);
  if (!claim) return fail(409);
  const unavailable = async (timeout: boolean) => {
    const response = fail(503);
    const released = await releaseBrowser(env.DB, owner, nonce, claim, timeout);
    if (released && claim.expiresAt > Date.now() + 1000) response.headers.set("Retry-After", "1");
    return response;
  };
  let signal: AbortSignal | undefined;
  try {
    // Only buffer known-length uploads when we need the bytes after the verdict.
    const keep = policy.mode === "all" || (policy.mode === "optin" && request.headers.get("X-Keep-Clip") === "1");
    const length = Number(request.headers.get("content-length"));
    const clip = !keep && request.headers.has("content-length") ? request.body
      : await boundedBody(request, Number.isInteger(length) && length > 0 ? length : limit);
    if (!clip) return fail(400);
    if (clip instanceof Response) return fail(clip.status);
    const binding = env.LIVE_CHECK!;
    const instance = binding.get(binding.idFromName("live"));
    signal = AbortSignal.timeout(90_000);
    const fraction = request.headers.get("X-Face-Size") ?? "";
    const faceSize = /^(0\.[0-9][05]|1\.00)$/.test(fraction) ? fraction : "na";
    const guideErr = guideError(request.headers.get("X-Guide-Error"));
    const status = request.headers.get("X-Guide") ?? "";
    const guide = /^(ok|load_failed|no_wasm|timeout|detect_error)$/.test(status) ? status : "na";
    const zoom = request.headers.get("X-Default-Zoom");
    const defaultZoom = zoom === "0" || zoom === "1" ? zoom : "na";
    const flag = request.headers.get("X-Framed");
    const framed = flag === "0" || flag === "1" ? flag : "na";
    const response = await instance.fetch("http://live/analyze", {
      signal,
      method: "POST", headers: { "Content-Type": type, "X-Live-Plan": claim.schedule, "X-Face-Size": faceSize, "X-Framed": framed, "X-Default-Zoom": defaultZoom }, body: clip,
    });
    if (response.status === 503) {
      return unavailable(response.headers.has("X-Live-Timeout"));
    }
    if (!response.ok) return fail(503);
    const result = await response.json<{ pass: boolean; reason: string; faceCoverage: number; frames: number;
      srcLuma?: number | "na"; exposure: number; passUsed: number; covered: number; total: number; perSec: number[]; lumaPerSec: number[]; probeErr: string; srcW: number; srcH: number; rotation: number }>();
    const reasons = ["not_accepted", "no_face", "too_short", "processing_error", "no_live_signal",
      "step_missed:turn-left", "step_missed:turn-right", "step_missed:close-eyes"];
    let reason = reasons.includes(result.reason) ? result.reason : "processing_error";
    const agent = request.headers.get("user-agent") ?? "";
    const ua = /iPhone|iPad|iPod|Macintosh.*Mobile/i.test(agent) ? "ios" : /Android/i.test(agent) ? "android" : "desktop";
    const coverage = Number.isFinite(result.faceCoverage) ? Math.min(1, Math.max(0, result.faceCoverage)) : 0;
    const frames = Number.isInteger(result.frames) && result.frames >= 0 && result.frames <= 690 ? result.frames : 0;
    const { covered, total, perSec } = result;
    const bins = Number.isInteger(total) && Number.isInteger(covered) && covered >= 0 && covered <= total && total <= 92
      ? covered + "/" + total : "0/0";
    const counts = Array.isArray(perSec) && perSec.length === Math.ceil(frames / 30)
      && perSec.every(n => Number.isInteger(n) && n >= 0 && n <= 30) ? perSec.join(",") : "";
    const srcLuma = typeof result.srcLuma === "number" && Number.isInteger(result.srcLuma) && result.srcLuma >= 0 && result.srcLuma <= 255 ? result.srcLuma : "na";
    const lumaPerSec = frames && Array.isArray(result.lumaPerSec) && result.lumaPerSec.length === Math.ceil(frames / 30)
      && result.lumaPerSec.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? result.lumaPerSec.join(",") : "na";
    const probeErr = ["exit", "timeout", "parse", "nostream"].includes(result.probeErr) ? result.probeErr : "na";
    const brightness = request.headers.get("X-Canvas-Luma") ?? "";
    const canvasLuma = /^(0|[1-9][0-9]{0,2})$/.test(brightness) && Number(brightness) <= 255 ? Number(brightness) : "na";
    const format = request.headers.get("X-Rec-Mime") ?? "";
    const recMime = ["webm", "mp4", "other"].includes(format) ? format : "na";
    const exposure = result.exposure === 0 || result.exposure === 1 ? result.exposure : "na";
    const pass = result.passUsed === 1 || result.passUsed === 2 ? result.passUsed : "na";
    const share = request.headers.get("X-Client-Face") ?? "";
    const clientFace = /^(0\.[0-9]|1\.0)$/.test(share) ? share : "na";
    const size = (n: number) => Number.isInteger(n) && n >= 1 && n <= 4096 ? n : "na";
    const srcW = size(result.srcW), srcH = size(result.srcH);
    const rotation = [0, 90, 180, 270, -90, -180, -270].includes(result.rotation) ? result.rotation : "na";
    try {
      if (result.pass === true) {
        reason = "not_accepted";
        if (!await acceptBrowser(env.DB, owner, nonce, claim.schedule)) return fail(409);
        reason = "pass";
        return json({ pass: true, reason: null });
      }
    } finally {
      if (keep && env.CLIPS && clip instanceof Uint8Array) {
        ctx.waitUntil(storeClip(env.CLIPS, policy.days, clip, type, { reason, coverage: coverage.toFixed(1), ua, framed }));
      }
      console.log(`live_check verdict reason=${reason} coverage=${coverage.toFixed(1)} frames=${frames} ua=${ua} bins=${bins} perSec=${counts} clientFace=${clientFace} srcW=${srcW} srcH=${srcH} rotation=${rotation} framed=${framed} lumaPerSec=${lumaPerSec} probeErr=${probeErr} canvasLuma=${canvasLuma} recMime=${recMime} faceSize=${faceSize} exposure=${exposure} pass=${pass} guide=${guide} defaultZoom=${defaultZoom} guideErr=${guideErr} srcLuma=${srcLuma}`);
      Sentry.logger.info("live_check verdict", {
        reason, coverage: coverage.toFixed(1), frames, bins, perSec: counts, clientFace, ua, srcW, srcH, rotation, framed,
        lumaPerSec, probeErr, canvasLuma, recMime, faceSize, exposure, pass, guide, defaultZoom, guideErr, srcLuma,
      });
    }
    return json({ pass: false, reason });
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === "TimeoutError")) {
      return unavailable(true);
    }
    return fail(503);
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
    const row = await env.DB.prepare(`SELECT id, tool, args_json, summary, require_presence AS requirePresence, expires_at AS expiresAt,
      owner_approver_id AS ownerApproverId FROM staging_proposals WHERE ${column} = ?`)
      .bind(id).first<QueueRow & { ownerApproverId: string | null }>();
    if (!row) return;
    const results = await Promise.allSettled([
      getAgentByName(env.ApprovalLive, row.id).then(async live => {
        await live.publish({ status, summary: row.summary, expiresAt: row.expiresAt, updatedAt: Date.now() });
        if (status === "pending") await live.expireAt(row.expiresAt);
      }),
      // Only the owner's queue ever holds the proposal. There is no shared queue.
      !row.ownerApproverId ? undefined : getAgentByName(env.Approver, row.ownerApproverId).then(queue => {
        const entry = status === "pending" && entryFromRow(row);
        return entry ? queue.upsert(entry) : queue.remove(row.id);
      }),
    ]);
    if (results.some(result => result.status === "rejected")) console.count("staging live publish failure");
  } catch {
    console.count("staging live publish failure");
  }
}

// The agent-facing queue name "staging" means the queue of the approver the agent is linked to.
const queueAlias = "staging";

async function routeLive(request: Request, env: Env, url: URL, prefix: string) {
  // URL.search is empty even when the request target ends in a bare question mark.
  if (request.url.includes("?")) return json({ error: "invalid_request" }, 400);
  const missing = () => json({ error: "not_found" }, 404);
  const queuePath = /^\/agents\/approver\/([^/]+)$/.exec(url.pathname);
  let queueOwner: string | null = null;
  if (queuePath && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    const agent = url.origin === env.STAGING_ORIGIN && await agentFrom(request, env);
    if (!agent) return json({ error: "unauthorized" }, 401);
    // An agent may open only its own approver's queue. Being an approver-role agent is not enough.
    queueOwner = await ownerOf(env.DB, agent.id);
    if (!queueOwner || (queuePath[1] !== queueAlias && queuePath[1] !== queueOwner)) return missing();
    const target = new URL(request.url);
    target.pathname = target.pathname.replace(/[^/]+$/, encodeURIComponent(queueOwner));
    request = new Request(target, request);
  }
  const response = await routeAgentRequest(request, env, {
    prefix,
    onBeforeRequest: missing,
    async onBeforeConnect(forwarded, route) {
      const queue = route.className === "Approver" && queueOwner !== null && route.name === encodeURIComponent(queueOwner);
      const proposal = route.className === "ApprovalLive" && url.pathname === "/agents/approval-live/" + route.name;
      if (request.method !== "GET" || (!queue && !proposal)) return missing();
      const agent = url.origin === env.STAGING_ORIGIN && await agentFrom(request, env);
      if (!agent) return json({ error: "unauthorized" }, 401);
      if (proposal) {
        const p = await lookup(env.DB, route.name);
        if (!p || !await agentMaySee(env.DB, agent, p)) return missingProposal();
      }
      forwarded.headers.set(socketAgentHeader, agent.id);
      forwarded.headers.delete("authorization");
      return forwarded;
    },
  });
  return !response || response.status === 400 ? missing() : response;
}

// The one approver an agent proposes to: its linked, non-revoked approver. Legacy shared keys have none.
async function ownerOf(db: Env["DB"], agentId: string) {
  if (agentId === "legacy") return null;
  const row = await db.prepare(`SELECT c.approver_id AS id FROM staging_companions c
    JOIN staging_approvers a ON a.id = c.approver_id AND a.revoked_at IS NULL
    WHERE c.agent_id = ?`).bind(agentId).first<{ id: string }>();
  return row?.id ?? null;
}

// Delivery goes to the owner's own endpoints only, one attempt each. A failed endpoint is not retried;
// one the push service reports gone is deleted. Returns how many endpoints were tried.
async function sendTo(db: Env["DB"], secret: string, ownerId: string, proposalId: string) {
  const jwk = JSON.parse(secret);
  await db.prepare("DELETE FROM staging_push_subscriptions WHERE approver_id IS NULL").run();
  const { results } = await db.prepare(`SELECT s.endpoint, s.keys_json FROM staging_push_subscriptions s
    JOIN staging_approvers a ON a.id = s.approver_id AND a.revoked_at IS NULL
    WHERE s.approver_id = ? ORDER BY s.created_at, s.rowid`)
    .bind(ownerId).all<{ endpoint: string; keys_json: string | null }>();
  await Promise.allSettled(results.map(async ({ endpoint, keys_json }) => {
    const response = await sendApprovalPush(endpoint, jwk, proposalId, keys_json ? JSON.parse(keys_json) : undefined);
    if (response.status === 404 || response.status === 410) {
      await db.prepare("DELETE FROM staging_push_subscriptions WHERE endpoint = ? AND approver_id = ?").bind(endpoint, ownerId).run();
    }
  }));
  return results.length;
}

// An agent may observe a proposal it created, or one owned by the approver it is linked to.
async function agentMaySee(db: Env["DB"], agent: AgentIdentity, p: Proposal) {
  if ((p.agentId ?? "legacy") === agent.id) return true;
  if (!p.ownerApproverId || agent.id === "legacy") return false;
  return !!await db.prepare("SELECT 1 FROM staging_companions WHERE agent_id = ? AND approver_id = ?")
    .bind(agent.id, p.ownerApproverId).first();
}

// A proposal exists only for its owner's sessions. Everyone else gets the same 404 as an unknown id.
function ownedBy(p: Proposal | null, session: Session | null): p is Proposal {
  return !!p && !!session && !!p.ownerApproverId && p.ownerApproverId === session.id;
}

async function proposeTargeted(env: Env, db: Env["DB"], owner: string, approverId: string, insert: () => Promise<boolean>, id: string) {
  if (!env.STAGING_VAPID_PRIVATE_JWK) return json({ error: "push_unavailable" }, 503);
  const jwk = JSON.parse(env.STAGING_VAPID_PRIVATE_JWK);
  const approver = await db.prepare("SELECT id FROM staging_approvers WHERE id = ? AND revoked_at IS NULL")
    .bind(approverId).first<{ id: string }>();
  // The target must be the agent's own approver: a targeted push never reaches another profile.
  if (!approver || approver.id !== owner) return json({ error: "unknown_approver" }, 404);
  const { results } = await db.prepare(`SELECT endpoint, keys_json FROM staging_push_subscriptions
    WHERE approver_id = ? ORDER BY endpoint`).bind(approver.id).all<Destination>();
  const check = singleAppleDestination(results);
  if (!check.ok) return json({ error: check.error }, 409);
  if (!await insert()) return json({ error: "too_many_pending" }, 409);
  // One attempt to the one checked endpoint. No retry, queue or cron sends this again.
  const { endpoint, keys_json } = check.destination;
  let status: number | null = null;
  try {
    status = (await sendApprovalPush(endpoint, jwk, id, keys_json ? JSON.parse(keys_json) : undefined)).status;
  } catch {
    console.count("staging targeted push failure");
  }
  await publish(env, "pending", id);
  return { pushStatus: status };
}

// One neutral push to one approver's single FCM device. Only the dispatch record is stored. Nothing is
// queued or retried, and the subscription is left as it is whatever the push service answers.
async function connectivityPing(env: Env, body: Record<string, unknown>, nonce: string) {
  if (typeof body.approverId !== "string" || !field(body.approverId)) return json({ error: "invalid_approver" }, 400);
  if (!env.STAGING_VAPID_PRIVATE_JWK) return json({ error: "push_unavailable" }, 503);
  const jwk = JSON.parse(env.STAGING_VAPID_PRIVATE_JWK);
  const approver = await env.DB.prepare("SELECT id FROM staging_approvers WHERE id = ? AND revoked_at IS NULL")
    .bind(body.approverId).first<{ id: string }>();
  if (!approver) return json({ error: "unknown_approver" }, 404);
  const { results } = await env.DB.prepare(`SELECT endpoint, keys_json, sw_version FROM staging_push_subscriptions
    WHERE approver_id = ? ORDER BY endpoint`).bind(approver.id).all<PingDestination>();
  const check = await singleFcmDestination(results);
  // A refused destination, such as an older worker, does not use up the approver's ping.
  if (!check.ok) return json({ error: check.error }, 409);
  // Single use: claim the slot atomically before sending. One per approver and flag nonce within 24 hours.
  const hash = await approverHash(approver.id);
  const now = Date.now();
  const claim = await env.DB.prepare(`INSERT INTO staging_connectivity_pings (approver_hash, nonce, sent_at, result)
    SELECT ?, ?, ?, 'sending' WHERE NOT EXISTS (SELECT 1 FROM staging_connectivity_pings
      WHERE approver_hash = ? AND nonce = ? AND sent_at > ?)`)
    .bind(hash, nonce, now, hash, nonce, now - connectivityWindowMs).run();
  if (!changed(claim)) return json({ error: "already_sent" }, 409);
  // One attempt to the one checked endpoint.
  let status: number | null = null;
  try {
    status = (await sendPush(check.endpoint, jwk, connectivityPayload, check.keys)).status;
  } catch {
    console.count("staging connectivity push failure");
  }
  await env.DB.prepare(`UPDATE staging_connectivity_pings SET result = ? WHERE approver_hash = ? AND nonce = ? AND sent_at = ?`)
    .bind(status === null ? "failed" : String(status), hash, nonce, now).run();
  return json({ sent: true, kind: connectivityPayload.kind, pushStatus: status });
}

// creator: only proposals that agent created. approver: only proposals that approver owns, checked in SQL.
function lookup(db: Env["DB"], id: unknown, creator?: string, approver?: string) {
  const filter = (creator === undefined ? "" : " AND coalesce(agent_id, 'legacy') = ?")
    + (approver === undefined ? "" : " AND owner_approver_id = ?");
  const values = [...(creator === undefined ? [] : [creator]), ...(approver === undefined ? [] : [approver])];
  return db.prepare(`SELECT ${proposalColumns},
    (SELECT r.expires_at FROM approval_receipts r WHERE r.challenge_id = staging_proposals.challenge_id) AS receiptExpiresAt,
    CASE WHEN status = 'pending' AND expires_at <= ? THEN 'expired' ELSE status END AS status
    FROM staging_proposals WHERE id = ?${filter}`).bind(Date.now(), field(id), ...values).first<Proposal>();
}

async function expireProposal(env: Env, p: Proposal) {
  if (p.status === "expired") {
    const expired = await env.DB.prepare(`UPDATE staging_proposals SET status = 'expired'
      WHERE id = ? AND status = 'pending' AND expires_at <= ? RETURNING id`).bind(p.id, Date.now()).first();
    if (expired) await publish(env, "expired", p.id);
  }
}

async function stagingJwks(env: Env) {
  const cors = { "Access-Control-Allow-Origin": "*" };
  try {
    const jwk: JWK = JSON.parse(env.STAGING_SIGNING_JWK);
    const { kty, crv, x } = jwk;
    if (kty !== "OKP" || crv !== "Ed25519" || typeof x !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(x)) throw new Error("Invalid signing key");
    const key = await importJWK(jwk, "Ed25519");
    if (key instanceof Uint8Array || key.type !== "private" || !key.usages.includes("sign")) {
      throw new Error("Invalid signing key");
    }
    return Response.json({ keys: [{ kty, crv, x, kid: signingKeyId, alg: "Ed25519", use: "sig" }] }, {
      headers: { ...cors, "Content-Type": "application/jwk-set+json", "Cache-Control": "public, max-age=300" },
    });
  } catch {
    return Response.json({ error: "staging_unavailable" }, {
      status: 503, headers: { ...cors, "Cache-Control": "no-store" },
    });
  }
}

async function stagingPublicKey(env: Env) {
  const { kty, crv, x } = JSON.parse(env.STAGING_SIGNING_JWK) as JWK;
  return importJWK({ kty, crv, x } as JWK, "Ed25519");
}

// The alert exception needs proof of the same, still-valid receipt. Never consume a receipt here.
async function isDemoReplay(env: Env, proposal: Proposal, token: string): Promise<boolean> {
  try {
    const now = Date.now();
    const { payload, protectedHeader } = await jwtVerify(token, await stagingPublicKey(env), {
      algorithms: ["Ed25519"], typ: "pulsegate-approval+jwt", issuer: env.STAGING_ORIGIN, audience,
      requiredClaims: ["jti", "exp", "act"], currentDate: new Date(now),
    });
    if (protectedHeader.kid !== signingKeyId || payload.act !== proposal.action_hash || !payload.jti) return false;
    return !!await env.DB.prepare(`SELECT 1 FROM approval_receipts r JOIN staging_proposals p
      ON p.challenge_id = r.challenge_id WHERE p.id = ? AND r.jti = ? AND r.consumed_at IS NOT NULL AND r.expires_at > ?`)
      .bind(proposal.id, payload.jti, now).first();
  } catch {
    // Keep the ordinary refusal visible if signature, expiry or read-back cannot be verified.
    return false;
  }
}

async function redeem(env: Env, token: string, digest: string, tier: "practice" | "presence" | "standard") {
  const publicKey = await stagingPublicKey(env);
  if (publicKey instanceof Uint8Array || publicKey.type !== "public") return json({ error: "staging_unavailable" }, 503);
  let expired = false;
  const used = await redeemSignedApproval(env.DB, token, { audience, actionHash: digest,
    practice: tier === "practice", requirePresence: tier === "presence" }, { issuer: env.STAGING_ORIGIN, keyId: signingKeyId, publicKey },
    Date.now, () => { expired = true; });
  if (expired) return json({ error: "receipt_expired" }, 409);
  return used ? json({ simulated: true }) : json({ error: "receipt_refused" }, 409);
}

const maxDaily = ruleLimits.daily;
const day = 86_400_000;
const maxEmails = ruleLimits.emails;
const labels = new Map([
  ["payments.send", "Payments"],
  ["payments.refund", "Refunds"],
  ["email.send", "Single-recipient emails"],
]);

function ruleProblem(action: string, max: unknown, daily: unknown) {
  const valid = (n: unknown, limit: number): n is number =>
    typeof n === "number" && Number.isInteger(n) && n > 0 && n <= limit;
  if (!labels.has(action)) return "This action always requires approval";
  if (action === "email.send") {
    if (max !== null) return "Emails cannot have a payment limit";
    if (!valid(daily, maxEmails)) return "Set a daily limit of 1 to 50 emails";
  } else {
    if (!valid(max, maxPayment)) return `Set a per-request limit from €0.01 to €${maxPayment / 100}`;
    if (!valid(daily, maxDaily)) return "Set a daily limit from €0.01 to €500";
    if (daily < max) return "Daily limit is lower than the per-request limit";
  }
}

// Only the row visible to the owner can approve, even with legacy duplicates.
const newest = `r.rowid = (SELECT s.rowid FROM staging_policy_rules s
  WHERE s.approver_id = r.approver_id AND s.action = r.action AND s.agent_id IS r.agent_id
    AND s.revoked_at IS NULL ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1)`;

// For email.send, daily_limit_minor stores an email count instead of cents.
// Corrupt historical amounts exhaust the allowance instead of silently freeing it.
const usage = `(SELECT coalesce(sum(CASE
    WHEN r.action = 'email.send' THEN 1
    WHEN json_valid(p.args_json) THEN CASE WHEN json_type(p.args_json, '$.amountMinor') = 'integer'
      AND json_extract(p.args_json, '$.amountMinor') BETWEEN 1 AND ${maxPayment}
      THEN json_extract(p.args_json, '$.amountMinor') ELSE ${maxDaily} END
    ELSE ${maxDaily} END), 0)
  FROM staging_proposals p WHERE p.decided_by = 'policy:' || r.id
    AND p.tool = r.action AND p.status IN ('approved', 'redeemed') AND p.decided_at > ?)`;

async function listRules(db: Env["DB"], session: Session, overview: boolean) {
  const { results } = await db.prepare(`SELECT id, action, max_amount_minor AS maxAmountMinor,
    daily_limit_minor AS dailyLimitMinor, agent_id AS agentId, ${usage} AS used
    FROM staging_policy_rules r WHERE approver_id = ? AND revoked_at IS NULL AND ${newest}
    ORDER BY created_at DESC, rowid DESC`)
    .bind(Date.now() - day, session.id).all<{
      id: string; action: string; agentId: string | null; maxAmountMinor: number | null;
      dailyLimitMinor: number | null; used: number;
    }>();
  const rules = results.map(({ used, ...rule }) => {
    const problem = ruleProblem(rule.action, rule.maxAmountMinor, rule.dailyLimitMinor);
    return { ...rule, label: labels.get(rule.action) ?? "Unsupported rule", valid: !problem, problem,
      ...(rule.action === "email.send" ? { usedCount: used } : { usedMinor: used }) };
  });
  return json(overview ? { rules, guide: policyGuide() } : rules);
}

async function changeRule(db: Env["DB"], session: Session, body: Record<string, unknown>) {
  const now = Date.now();
  const scope = "approver_id = ? AND action = ? AND agent_id IS ? AND revoked_at IS NULL";
  if ("revoke" in body) {
    // Retire hidden duplicates too, but never revoke a replacement via a stale id.
    const result = await db.prepare(`UPDATE staging_policy_rules SET revoked_at = ?
      WHERE approver_id = ? AND revoked_at IS NULL AND (action, agent_id) IS
        (SELECT action, agent_id FROM staging_policy_rules
          WHERE id = ? AND approver_id = ? AND revoked_at IS NULL)`)
      .bind(now, session.id, field(body.revoke), session.id).run();
    return result.meta.changes > 0 ? json({ revoked: true }) : json({ error: "not_found" }, 404);
  }
  const challenge = requireRecentSession(session, now);
  if (challenge) return challenge;
  const { action, agentId = null, maxAmountMinor: max = null, dailyLimitMinor: daily = null } = body;
  if (agentId !== null && (typeof agentId !== "string" || !field(agentId).trim())) {
    return json({ error: "invalid_rule", detail: "Enter a valid agent ID" }, 400);
  }
  const kind = field(action);
  const detail = ruleProblem(kind, max, daily);
  if (detail) return json({ error: "invalid_rule", detail }, 400);
  const id = crypto.randomUUID();
  const key = [session.id, kind, agentId];
  const [, result] = await db.batch([
    db.prepare(`UPDATE staging_policy_rules SET revoked_at = ? WHERE ${scope}`).bind(now, ...key),
    db.prepare(`INSERT INTO staging_policy_rules
      (id, approver_id, action, max_amount_minor, daily_limit_minor, agent_id, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM staging_policy_rules WHERE ${scope})
        AND (SELECT count(*) FROM staging_policy_rules WHERE approver_id = ? AND revoked_at IS NULL) < 10`)
      .bind(id, session.id, kind, max as number | null, daily as number, agentId, now, ...key, session.id),
  ]);
  return changed(result) ? json({ id }) : json({ error: "too_many_rules" }, 409);
}

async function applyPolicy(env: Env, agent: string, owner: string, tool: string, args: unknown, reason: string | null,
  p: { id: string; digest: string; summary: string; expiresAt: number }, now: number) {
  const amount = tool === "email.send" ? 1 : (args as { amountMinor: number }).amountMinor;
  // Re-evaluate the entire predicate inside the write, including any concurrent spend.
  // Only the owner's own rules apply: another approver's rule never decides this proposal. The agent must
  // still be linked to that owner at the write, as on the pending path, so an unlink or relink decides nothing.
  const eligible = `FROM staging_policy_rules r JOIN staging_approvers a ON a.id = r.approver_id
    JOIN staging_companions c ON c.approver_id = r.approver_id AND c.agent_id = ?
    WHERE r.approver_id = ? AND a.revoked_at IS NULL AND r.revoked_at IS NULL AND r.action = ? AND (r.agent_id IS NULL OR r.agent_id = ?)
    AND ${newest}
    AND ((r.action = 'email.send' AND r.max_amount_minor IS NULL AND r.daily_limit_minor BETWEEN 1 AND ${maxEmails})
      OR (r.action <> 'email.send' AND r.max_amount_minor BETWEEN ? AND ${maxPayment}
        AND r.daily_limit_minor BETWEEN r.max_amount_minor AND ${maxDaily}))
    AND ${usage} + ? <= r.daily_limit_minor`;
  const params = [agent, owner, tool, agent, amount, now - day, amount];
  const db = env.DB;
  const rule = await db.prepare(`SELECT r.id, r.approver_id, r.max_amount_minor AS maxAmountMinor ${eligible}
    ORDER BY r.agent_id IS NULL, r.created_at, r.id LIMIT 1`).bind(...params)
    .first<{ id: string; approver_id: string; maxAmountMinor: number | null }>();
  if (!rule) return null;
  const privateKey = await importJWK(JSON.parse(env.STAGING_SIGNING_JWK), "Ed25519");
  if (privateKey instanceof Uint8Array || privateKey.type !== "private") throw new Error("Invalid signing key");
  const challenge = { id: crypto.randomUUID(), nonce: crypto.randomUUID(), actionHash: p.digest, audience };
  const issued = await approveByPolicy(db, rule.id, { challenge, approverId: rule.approver_id },
    token => db.prepare(`INSERT INTO staging_proposals
      (id, tool, args_json, action_hash, summary, status, created_at, expires_at, agent_id, reason,
       challenge_id, token, decided_by, decided_at, owner_approver_id)
      SELECT ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, ?, 'policy:' || r.id, ?, r.approver_id
      ${eligible} AND r.id = ? AND r.approver_id = ?`)
      .bind(p.id, tool, canonicalJSON(args), p.digest, p.summary, now, p.expiresAt, agent, reason,
        challenge.id, token, now, ...params, rule.id, rule.approver_id),
    { issuer: env.STAGING_ORIGIN, keyId: signingKeyId, privateKey }, now);
  return issued ? { id: rule.id, maxAmountMinor: rule.maxAmountMinor } : null;
}

interface Decision extends Proposal {
  agentId: string | null;
  decided_by: string | null;
  decidedAt: number;
  createdAt: number;
  owner: string | null;
  approver: string | null;
  recordId: string | null;
  issuedAt: number | null;
  validUntil: number | null;
  usedAt: number | null;
  ruleAction: string | null;
  maximum: number | null;
  daily: number | null;
}

async function history(db: Env["DB"], session: Session, url: URL) {
  const id = url.pathname.slice("/api/history/".length);
  const cursor = url.searchParams.get("before");
  const tie = url.searchParams.get("beforeId");
  const before = Number(cursor ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(before) || (cursor === null ? tie !== null : !cursor || !tie)) {
    return json({ error: "invalid_request" }, 400);
  }
  // Page before joining. The id breaks ties when decisions share a millisecond.
  const { results } = await db
    .prepare(`WITH page AS (
    SELECT ${proposalColumns}, decided_by, created_at AS createdAt, challenge_id,
      CASE WHEN status = 'pending' THEN 'expired' ELSE status END AS status,
      coalesce(decided_at, CASE WHEN status IN ('expired','pending') THEN expires_at ELSE created_at END) AS decidedAt
    FROM staging_proposals WHERE (status <> 'pending' OR expires_at <= ?)
      AND owner_approver_id = ?
      AND ${id ? "id = ?" : "(decidedAt, id) < (?, ?)"}
    ORDER BY decidedAt DESC, id DESC LIMIT 31)
    SELECT p.*, r.approver_id AS owner, a.name AS approver,
      CASE WHEN length(r.jti)>8 THEN substr(r.jti,1,8) END AS recordId,
      r.issued_at AS issuedAt, r.expires_at AS validUntil, r.consumed_at AS usedAt,
      s.action AS ruleAction, s.max_amount_minor AS maximum, s.daily_limit_minor AS daily
    FROM page p LEFT JOIN approval_receipts r ON r.challenge_id=p.challenge_id
    LEFT JOIN staging_approvers a ON a.id=r.approver_id
    LEFT JOIN staging_policy_rules s ON s.id=substr(p.decided_by,8) AND s.action=p.tool
    ORDER BY p.decidedAt DESC,p.id DESC`)
    .bind(Date.now(), session.id, ...(id ? [id] : [before, tie ?? ""]))
    .all<Decision>();
  if (id && !results.length) return json({ error: "not_found" }, 404);
  const rows = results.slice(0, 30).map((p) => {
    const view = presentation(p);
    const automatic = p.decided_by?.startsWith("policy:");
    const label = (labels.get(p.tool) ?? "Approval") + " rule";
    const decidedBy =
      p.status === "expired" || p.status === "rejected"
        ? p.status
        : automatic
          ? "Automatic: " + label
          : p.owner === session.id
            ? "you"
            : p.approver || "another approver";
    const row = {
      id: p.id,
      title: view?.title ?? "Unknown action",
      summary: view?.summary ?? "",
      risk: view?.risk ?? "high",
      status: p.status,
      decidedBy,
      decidedAt: p.decidedAt,
      agentId: p.agentId,
    };
    if (!id) return row;
    // Rule edits create a new id. The retained row holds the original limits.
    // Completed proposals lose presence data, but issuance proves a required check passed.
    return {
      ...row,
      ...(p.status === "rejected" && p.decided_by && p.decided_by !== "rejected" && {
        decidedBy: p.decided_by === session.id ? "you" : "another approver",
      }),
      ...rejection(p),
      facts: view?.facts ?? [],
      reason: view?.reason,
      agentName: p.agentName,
      createdAt: p.createdAt,
      expiresAt: p.expires_at,
      usedAt: p.usedAt,
      requirePresence: Boolean(p.require_presence),
      presenceCompleted: Boolean(p.require_presence && p.issuedAt != null),
      rule: automatic
        ? { label, currentLabelOnly: !p.ruleAction, maxAmountMinor: p.maximum, dailyLimitMinor: p.daily }
        : null,
      actionFingerprint: /^[a-f0-9]{64}$/.test(p.action_hash) ? p.action_hash.slice(0, 12) : null,
      record:
        p.issuedAt == null
          ? null
          : { id: p.recordId, issuedAt: p.issuedAt, expiresAt: p.validUntil, used: p.usedAt != null },
    };
  });
  const response = json(id ? rows[0] : rows);
  if (!id) response.headers.set("X-Has-More", String(results.length > 30));
  return response;
}
async function paymentReview(db: Env["DB"], p: Proposal, owner?: string) {
  if (p.tool !== "payments.send" && p.tool !== "payments.refund") return {};
  if (!owner || p.status !== "pending") return { maxPayment };
  // Both global and agent-specific rules can approve. Only report an exceeded
  // personal limit if the amount exceeds every applicable valid rule.
  const rule = await db.prepare(`SELECT max(r.max_amount_minor) AS ceiling FROM staging_policy_rules r
    WHERE r.approver_id = ? AND r.action = ? AND r.revoked_at IS NULL AND ${newest}
      AND (r.agent_id IS NULL OR r.agent_id = (SELECT agent_id FROM staging_proposals WHERE id = ?))
      AND r.max_amount_minor BETWEEN 1 AND ${maxPayment}
      AND r.daily_limit_minor BETWEEN r.max_amount_minor AND ${maxDaily}`)
    .bind(owner, p.tool, p.id).first<{ ceiling: number | null }>();
  const limits = { maxPayment, automaticLimit: rule?.ceiling ?? undefined };
  if (p.tool !== "payments.send") return limits;
  const { recipient } = JSON.parse(p.args_json);
  // Receipt ownership includes both passkey and policy approvals, even after expiry.
  const paid = await db.prepare(`SELECT 1 FROM approval_receipts r
    JOIN staging_proposals p ON p.challenge_id = r.challenge_id
    WHERE r.approver_id = ? AND p.tool = 'payments.send'
      AND p.status IN ('approved', 'redeemed') AND json_extract(p.args_json, '$.recipient') = ? COLLATE NOCASE
    LIMIT 1`).bind(owner, recipient).first();
  return { ...limits, firstPayment: !paid };
}

async function waitingFor(db: Env["DB"], p: Proposal, owner?: string) {
  if (!owner || !p.require_presence || p.status !== "pending") return {};
  // The signed-in approver may see whether their own check is ready or expired so the
  // approval page can guide them; another account's presence only reads as waitingFor.
  const row = await db.prepare(`SELECT r.approver_id = ? AS mine, r.expires_at > ? AS live FROM current_presence r
    JOIN staging_approvers a ON a.id = r.approver_id AND a.revoked_at IS NULL
    WHERE r.proposal_id = ? AND r.action_hash = ?
      AND r.used_at IS NOT NULL AND r.result_hash IS NOT NULL
    ORDER BY mine DESC, r.used_at DESC, r.id DESC LIMIT 1`)
    .bind(owner, Date.now(), p.id, p.action_hash).first<{ mine: number; live: number }>();
  if (!row) return {};
  if (row.mine) return row.live ? { presenceReady: true } : { presenceExpired: true };
  return row.live ? { waitingFor: true } : {};
}

// The approval error body keeps its original shape: another account's live check only.
async function errorWaitingFor(db: Env["DB"], p: Proposal, owner?: string) {
  if (!owner || !p.require_presence || p.status !== "pending") return {};
  const row = await db.prepare(`SELECT r.approver_id = ? AS mine FROM current_presence r
    JOIN staging_approvers a ON a.id = r.approver_id AND a.revoked_at IS NULL
    WHERE r.proposal_id = ? AND r.action_hash = ? AND r.expires_at > ?
      AND r.used_at IS NOT NULL AND r.result_hash IS NOT NULL
    ORDER BY mine DESC, r.used_at DESC, r.id DESC LIMIT 1`)
    .bind(owner, p.id, p.action_hash, Date.now()).first<{ mine: number }>();
  return row && !row.mine ? { waitingFor: true } : {};
}

async function agentOperation(env: Env, ctx: ExecutionContext, agent: AgentIdentity, route: string, body: Record<string, unknown>, pagePath: string,
  mcp?: { demoSecondRedeem: boolean }) {
  const db = env.DB;
  const link = async () => {
    if (!agent.isApprover || agent.id === "legacy") return {};
    return await db.prepare(`SELECT a.name AS approverName FROM staging_companions c
      JOIN staging_approvers a ON a.id = c.approver_id AND a.revoked_at IS NULL
      WHERE c.agent_id = ?`).bind(agent.id).first() ?? {};
  };
  const approvalUrl = (id: string) => env.STAGING_ORIGIN + pagePath + "#approve=" + id;
  switch (route) {
    case "presence/start":
    case "presence/finish": {
      if (!agent.isApprover || agent.id === "legacy") return missingProposal();
      const result = await presenceOperation(db, agent.id, body, route === "presence/start");
      if (result === "limit") return json({ error: "nonce_limit" }, 429);
      return result ? json(result) : json({ error: "presence_refused" }, 409);
    }
    case "connectivity-ping": {
      // Staging-only: off unless the deployment sets the flag, never over MCP.
      const nonce = connectivityNonce(env);
      if (mcp || !nonce) return json({ error: "not_found" }, 404);
      return await connectivityPing(env, body, nonce);
    }
    case "propose": {
      const { tool, args } = body;
      const refuse = (detail: string) => json({ error: "action_not_allowed", detail }, 400);
      const { view, detail } = validateAction(tool, args);
      if (!view || typeof tool !== "string") return refuse(detail ?? "unknown action");
      if (body.requireHuman !== undefined && typeof body.requireHuman !== "boolean") return refuse("requireHuman must be a boolean");
      if (body.requirePresence !== undefined && typeof body.requirePresence !== "boolean") return refuse("requirePresence must be a boolean");
      // Staging-only targeted test path: off unless the deployment sets the flag, never over MCP.
      const targeted = body.approverId !== undefined;
      if (targeted && (mcp || !targetedTestEnabled(env))) return json({ error: "not_found" }, 404);
      if (targeted && (typeof body.approverId !== "string" || !field(body.approverId))) return refuse("approverId must be an approver ID");
      const requirePresence = needsLiveCheck(tool, args, view.risk, body.requirePresence === true);
      const reason = typeof body.reason === "string" ? body.reason.trim() : null;
      if (body.reason !== undefined &&
          (!reason || reason.length > 200 || /\p{Cc}/u.test(body.reason as string))) {
        return refuse("reason must be 1 to 200 characters without control characters");
      }
      // No owner, no proposal: nothing is stored, sent or published.
      const owner = await ownerOf(db, agent.id);
      if (!owner) return json({ error: "no_approver" }, 409);
      const id = crypto.randomUUID();
      const digest = await actionHash(tool, args);
      const { summary, title, risk } = view;
      const now = Date.now();
      const fields = { ...(requirePresence && { requirePresence }), id, digest, summary, title, risk, approvalUrl: approvalUrl(id), expiresAt: now + 300_000 };
      if (!targeted && !requirePresence && !body.requireHuman && autoApprovable(tool, args)) {
        const rule = await applyPolicy(env, agent.id, owner, tool, args, reason, fields, now);
        if (rule) return json({ ...fields, status: "approved", autoApproved: true, rule });
      }
      // The owner is resolved again inside the write, so a link removed meanwhile stores nothing.
      const insert = async () => changed(await db.prepare(`INSERT INTO staging_proposals
        (id, tool, args_json, action_hash, summary, status, created_at, expires_at, agent_id, reason, require_presence,
         target_approver_id, owner_approver_id)
        SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, c.approver_id
        FROM staging_companions c JOIN staging_approvers a ON a.id = c.approver_id AND a.revoked_at IS NULL
        WHERE c.agent_id = ? AND c.approver_id = ?
        AND (SELECT count(*) FROM staging_proposals WHERE status = 'pending' AND expires_at > ?) < 50
        AND (SELECT count(*) FROM staging_proposals WHERE status = 'pending' AND expires_at > ?
          AND coalesce(agent_id, 'legacy') = ?) < 10
        AND (SELECT count(*) FROM staging_proposals WHERE status = 'pending' AND expires_at > ?
          AND owner_approver_id = ?) < 20`)
        .bind(id, tool, canonicalJSON(args), digest, summary, now, now + 300_000, agent.id, reason, Number(requirePresence),
          targeted ? owner : null, agent.id, owner, now, now, agent.id, now, owner).run());
      if (targeted) {
        const sent = await proposeTargeted(env, db, owner, body.approverId as string, insert, id);
        return sent instanceof Response ? sent : json({ ...fields, targeted: true, ...sent });
      }
      if (!await insert()) return json({ error: "too_many_pending" }, 409);
      // Without a destination the proposal still waits in the owner's queue. It is never re-routed.
      let delivery = "none";
      if (env.STAGING_VAPID_PRIVATE_JWK) {
        try {
          const destinations = await db.prepare("SELECT count(*) AS n FROM staging_push_subscriptions WHERE approver_id = ?")
            .bind(owner).first<{ n: number }>();
          if (destinations?.n) {
            delivery = "push";
            ctx.waitUntil(sendTo(db, env.STAGING_VAPID_PRIVATE_JWK, owner, id).catch(() => console.count("staging push failure")));
          }
        } catch {
          // A push failure never fails the proposal.
          console.count("staging push failure");
        }
      }
      await publish(env, "pending", id);
      return json({ ...fields, delivery });
    }
    case "pending": {
      const account = await link();
      // The creator, or an agent linked to the owner. Being an approver-role agent grants no wider view.
      const { results } = await db.prepare(`SELECT ${proposalColumns}
        FROM staging_proposals WHERE status = 'pending' AND expires_at > ?
        AND (coalesce(agent_id, 'legacy') = ?
          OR owner_approver_id IN (SELECT approver_id FROM staging_companions WHERE agent_id = ?))
        ORDER BY created_at DESC, rowid DESC LIMIT 50`).bind(Date.now(), agent.id, agent.id).all<Proposal>();
      return json(results.flatMap(p => {
        const view = presentation(p);
        return view ? [{ id: p.id, tool: p.tool, args: JSON.parse(p.args_json),
          digest: p.action_hash, ...view, ...account, expiresAt: p.expires_at, approvalUrl: approvalUrl(p.id) }] : [];
      }));
    }
    case "status":
    case "redeem": {
      const observeOnly = route === "status" && body.observeOnly === true;
      const p = await lookup(db, body.id, observeOnly ? undefined : agent.id);
      if (!p || !await agentMaySee(db, agent, p)) return missingProposal();
      if (route === "status") {
        await expireProposal(env, p);
        if (p.status === "approved" && !observeOnly) {
          const claimed = await db.prepare(`UPDATE staging_proposals SET token_taken_at = ?
            WHERE id = ? AND status = 'approved' AND token_taken_at IS NULL AND token IS NOT NULL
            RETURNING status, expires_at AS expiresAt, token, decided_at - created_at AS waitMs,
              decided_by = 'passkey' AS passkey`).bind(Date.now(), field(body.id))
            .first<{ status: string; expiresAt: number; token: string; waitMs: number | null; passkey: number }>();
          if (claimed) {
            const { waitMs, passkey, ...fields } = claimed;
            // A claim happens once. Report the persisted decision time, excluding polling and network delay.
            if (env.SENTRY_DSN?.trim() && waitMs !== null && waitMs >= 0) {
              Sentry.getActiveSpan()?.setAttributes({ "approval.wait_ms": waitMs, "approval.method": passkey ? "passkey" : "rule" });
            }
            return json({ ...fields, ...await link() });
          }
        }
        return json({ status: p.status, expiresAt: p.expires_at, ...rejection(p), ...await link() });
      }
      const tool = mcp ? p.tool : body.tool;
      const args = mcp ? JSON.parse(p.args_json) : body.args;
      if (!describeAction(tool, args) || (mcp && body.tool && tool !== body.tool)) return json({ error: "receipt_refused" }, 409);
      const digest = await actionHash(tool, args);
      const token = field(body.token);
      const match = await db.prepare(`SELECT id FROM staging_proposals
        WHERE id = ? AND action_hash = ? AND status = 'approved' AND token = ?`)
        .bind(p.id, digest, token).first();
      if (!match) {
        if (mcp?.demoSecondRedeem && p.status === "redeemed" && !body.tool && env.SENTRY_DSN?.trim()
            && await isDemoReplay(env, p, token)) {
          Sentry.getActiveSpan()?.setAttribute("pulsegate.demo_second_redeem", true);
        }
        return json({ error: "receipt_refused" }, 409);
      }
      const response = await redeem(env, token, digest, p.require_presence ? "presence" : "standard");
      if (!response.ok) return response;
      const stripe = tool === "payments.send" ? await sandboxPayment(env.STRIPE_SANDBOX_KEY, p.id, agent.id, args) : {};
      await publish(env, "redeemed", p.id);
      return json({ simulated: true, executed: "simulated", action: tool, ...stripe });
    }
    default:
      return json({ error: "not_found" }, 404);
  }
}

const handler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const policy = retention(env);
    // Migration aliases: remove after clients move. Old companions validate the legacy approval link.
    if (url.pathname === "/staging/" || url.pathname === "/staging/index.html") {
      return new Response(null, { status: 301, headers: { Location: "/" } });
    }
    // The privacy page lives on the public site; the footer links there too.
    if (url.pathname === "/privacy" || url.pathname === "/privacy.html") {
      return new Response(null, { status: 301, headers: { Location: "https://pulse.gateweave.com/privacy" } });
    }
    const legacy = url.pathname.startsWith("/staging/api/") || url.pathname.startsWith("/staging/agents/") || url.pathname === "/staging/mcp";
    const pagePath = legacy ? "/staging/" : "/";
    if (legacy) {
      // Count alias use so the aliases can be removed once this stays at zero.
      console.log(JSON.stringify({ event: "staging_legacy_path", kind: url.pathname.split("/")[2] }));
      url.pathname = url.pathname.slice("/staging".length);
    }
    if (env.STAGING_ENABLED !== "true") return json({ error: "not_found" }, 404);
    try {
      if (url.pathname === "/.well-known/jwks.json" && request.method === "GET" && url.origin === env.STAGING_ORIGIN) {
        return stagingJwks(env);
      }
      if (url.pathname.startsWith("/agents/")) return await routeLive(request, env, url, legacy ? "staging/agents" : "agents");
      if (url.pathname === "/mcp") {
        const agent = url.origin === env.STAGING_ORIGIN && await agentFrom(request, env);
        if (!agent) return agentUnauthorized();
        if (request.body) {
          const bytes = await boundedBody(request);
          if (bytes instanceof Response) return bytes;
          request = new Request(request, { body: bytes });
        }
        const demoSecondRedeem = env.STAGING_ALLOW_DEMO_SECOND_REDEEM === "1"
          && request.headers.get("X-PulseGate-Demo-Second-Redeem") === "1";
        return await serveMcp(request, agent.id, (route, body) =>
          agentOperation(env, ctx, agent, route, body, pagePath, { demoSecondRedeem }), !!env.SENTRY_DSN?.trim());
      }
      if (!url.pathname.startsWith("/api/")) return notFound(request);
      if (request.method === "GET" && url.pathname === "/api/push/key" && url.origin === env.STAGING_ORIGIN) {
        try {
          return json({ publicKey: await publicKey(JSON.parse(env.STAGING_VAPID_PRIVATE_JWK ?? "")) });
        } catch { return json({ error: "push_unavailable" }, 503); }
      }
      if (request.method === "GET" && url.pathname === "/api/session" && url.origin === env.STAGING_ORIGIN) {
        const session = await readSession(request, env);
        return json({ signedIn: !!session, name: session?.name ?? null, keyPathEnabled: !!migrationKey(env) });
      }
      if (request.method === "GET" && (url.pathname === "/api/devices" || url.pathname === "/api/policy" || /^\/api\/history(?:\/[^/]+)?$/.test(url.pathname))) {
        const session = url.origin === env.STAGING_ORIGIN && await readSession(request, env);
        if (!session) return json({ error: "unauthorized" }, 401);
        if (url.pathname === "/api/devices") return await listDevices(env.DB, session);
        return await (url.pathname !== "/api/policy" ? history(env.DB, session, url) : listRules(env.DB, session, url.searchParams.get("overview") === "1"));
      }
      const live = url.pathname.startsWith("/api/live/");
      if (live && !env.LIVE_CHECK) return json({ error: "not_found" }, 404);
      if (request.method === "HEAD" && url.pathname === "/api/live/start") {
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", ...clipCopy.consentHeaders(policy) } });
      }
      if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
      if (url.pathname.startsWith("/api/demo/")) {
        if (url.origin !== env.STAGING_ORIGIN) return json({ error: "not_found" }, 404);
        const body = await readBody(request);
        return body instanceof Response ? body : await serveDemo(request, env, url.pathname.slice("/api/demo/".length), body,
          { origin: env.STAGING_ORIGIN, keyId: signingKeyId, signingJwk: env.STAGING_SIGNING_JWK });
      }
      const agentRoute = url.pathname.startsWith("/api/agent/");
      const agent = agentRoute && url.origin === env.STAGING_ORIGIN ? await agentFrom(request, env) : null;
      if (agentRoute && !agent) return agentUnauthorized();
      if (!agentRoute && (url.origin !== env.STAGING_ORIGIN || request.headers.get("origin") !== env.STAGING_ORIGIN)) return json({ error: "unauthorized" }, 401);
      const ceremony = ["/api/enroll/start", "/api/enroll/finish",
        "/api/session/start", "/api/session/finish"].includes(url.pathname);
      if (ceremony && env.CEREMONY_LIMITER) {
        const key = "ceremony:" + (request.headers.get("CF-Connecting-IP") ?? "unknown");
        const { success } = await env.CEREMONY_LIMITER.limit({ key });
        if (!success) {
          const response = json({ error: "busy" }, 429);
          response.headers.set("Retry-After", "60");
          return response;
        }
      }
      const session = agentRoute ? null : await readSession(request, env);
      if (live) {
        if (!session) return json({ error: "unauthorized" }, 401);
        if (url.pathname === "/api/live/submit") {
          return await submitBrowser(request, env, session.id, url.searchParams.get("nonce") ?? "", ctx, policy);
        }
        if (url.pathname !== "/api/live/start") return json({ error: "not_found" }, 404);
        const body = await readBody(request);
        if (body instanceof Response) return body;
        const issued = await startBrowser(env.DB, session.id, body);
        return issued ? json(issued) : json({ error: "presence_refused" }, 409);
      }
      if (!agentRoute && !ceremony && !session) {
        const key = migrationKey(env);
        if (!key || !matchesHash(bearer(request), keyHash(key))) return json({ error: "unauthorized" }, 401);
      }
      const body = await readBody(request);
      if (body instanceof Response) return body;

      if (agent) return await agentOperation(env, ctx, agent, url.pathname.slice("/api/agent/".length), body, pagePath);

      const rpID = url.hostname;
      const origin = env.STAGING_ORIGIN;
      const db = env.DB;
      const unavailable = () => json({ error: "approval_unavailable" }, 409);
      const keyConfig = { issuer: origin, keyId: signingKeyId };

      if (url.pathname.startsWith("/api/devices/")) {
        if (!session) return json({ error: "unauthorized" }, 401);
        return await changeDevice(db, session, url.pathname, body);
      }
      switch (url.pathname) {
        case "/api/policy":
          if (!session) return json({ error: "unauthorized" }, 401);
          return await changeRule(db, session, body);
        case "/api/push/subscribe":
        case "/api/push/unsubscribe": {
          const { endpoint } = body;
          const subscribe = url.pathname.endsWith("/subscribe");
          if (subscribe && !env.STAGING_VAPID_PRIVATE_JWK) return json({ error: "push_unavailable" }, 503);
          if (!validEndpoint(endpoint)) return json({ error: "invalid_endpoint" }, 400);
          if (subscribe) {
            // A device belongs to a signed-in approver. Ownerless endpoints are never sent to.
            if (!session) return json({ error: "unauthorized" }, 401);
            const keys = await readPushKeys(body.keys);
            if (body.keys !== undefined && !keys) return json({ error: "invalid_push_keys" }, 400);
            // The service worker reports its version (staging/assets/sw.js). A new owner clears it,
            // and the owner's own refresh without one keeps it.
            const swVersion = validSwVersion(body.swVersion) ? body.swVersion : null;
            await db.batch([
              db.prepare(`DELETE FROM staging_push_subscriptions WHERE approver_id IS NULL OR approver_id IN
                (SELECT id FROM staging_approvers WHERE revoked_at IS NOT NULL)`),
              db.prepare(`INSERT INTO staging_push_subscriptions(endpoint, created_at, approver_id, keys_json, sw_version)
                VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET
                keys_json = CASE WHEN excluded.approver_id = approver_id
                  THEN coalesce(excluded.keys_json, keys_json) ELSE excluded.keys_json END,
                sw_version = CASE WHEN excluded.sw_version IS NOT NULL THEN excluded.sw_version
                  WHEN excluded.approver_id = approver_id THEN sw_version ELSE NULL END,
                approver_id = excluded.approver_id`)
                .bind(endpoint, Date.now(), session.id, keys ? JSON.stringify(keys) : null, swVersion),
              // Keep each approver's ten newest devices. One account never trims another's.
              db.prepare(`DELETE FROM staging_push_subscriptions WHERE approver_id = ? AND endpoint IN
                (SELECT endpoint FROM staging_push_subscriptions WHERE approver_id = ?
                  ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 10)`).bind(session.id, session.id),
            ]);
          } else {
            await db.prepare("DELETE FROM staging_push_subscriptions WHERE endpoint = ?").bind(endpoint).run();
          }
          return json({ ok: true });
        }
        case "/api/proposal": {
          // Only the owner's session reads a proposal. Unknown and foreign ids get the same 404.
          const p = session ? await lookup(db, body.id, undefined, session.id) : null;
          if (!session || !ownedBy(p, session)) return missingProposal();
          await expireProposal(env, p);
          const view = presentation(p);
          if (!view) return unavailable();
          return json({ status: p.status, expiresAt: p.expires_at, ...view, ...await paymentReview(db, p, session.id),
            ...await waitingFor(db, p, session.id), tool: p.tool, args: JSON.parse(p.args_json),
            ...(p.status === "approved" && { receiptExpiresAt: p.receiptExpiresAt }), agentId: p.agentId });
        }
        case "/api/pending": {
          if (!session) return json({ error: "unauthorized" }, 401);
          const { results } = await db.prepare(`SELECT ${proposalColumns} FROM staging_proposals
            WHERE status = 'pending' AND expires_at > ? AND owner_approver_id = ?
            ORDER BY created_at DESC, rowid DESC LIMIT 20`).bind(Date.now(), session.id).all<Proposal>();
          return json(results.flatMap(p => {
            const view = presentation(p);
            return view ? [{ id: p.id, title: view.title, summary: p.summary, risk: view.risk, agentName: p.agentName, agentId: p.agentId, expiresAt: p.expires_at }] : [];
          }));
        }
        case "/api/pending/latest": {
          if (!session) return json({ id: null });
          const row = await db.prepare(`SELECT id FROM staging_proposals WHERE status = 'pending' AND expires_at > ?
            AND owner_approver_id = ?
            ORDER BY created_at DESC, rowid DESC LIMIT 1`).bind(Date.now(), session.id).first<{ id: string }>();
          return json({ id: row?.id ?? null });
        }
        case "/api/enroll/start": {
          const hash = keyHash(field(body.invite));
          const invite = await db.prepare("SELECT approver_name FROM staging_invites WHERE code_hash = ? AND expires_at > ? AND used_at IS NULL")
            .bind(hash, Date.now()).first<{ approver_name: string }>();
          if (!invite) return json({ error: "invite_refused" }, 403);
          const id = crypto.randomUUID();
          const options = await generateRegistrationOptions({
            rpName: "PulseGate staging", rpID, userID: new TextEncoder().encode(id), userName: invite.approver_name,
            attestationType: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" },
          });
          await db.prepare("DELETE FROM staging_enrollments WHERE expires_at <= ?").bind(Date.now()).run();
          await db.prepare("INSERT INTO staging_enrollments (id, challenge, expires_at, invite_hash) VALUES (?, ?, ?, ?)")
            .bind(id, options.challenge, Date.now() + lifetimeMs, hash).run();
          return json({ id, options });
        }
        case "/api/enroll/finish": {
          const id = field(body.id);
          const hash = keyHash(field(body.invite));
          const invite = await db.prepare("SELECT code_hash FROM staging_invites WHERE code_hash = ? AND expires_at > ? AND used_at IS NULL")
            .bind(hash, Date.now()).first();
          if (!invite) return json({ error: "invite_refused" }, 403);
          const pending = await db.prepare("SELECT challenge FROM staging_enrollments WHERE id = ? AND expires_at > ? AND invite_hash = ?")
            .bind(id, Date.now(), hash).first<{ challenge: string }>();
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
          const token = newSessionToken();
          // Only this transaction can see the negative marker. Commit the usage timestamp after the gated writes.
          const claim = -now;
          const claimedInvite = "FROM staging_invites WHERE code_hash = ? AND used_at = ?";
          const [claimed] = await db.batch([
            db.prepare(`UPDATE staging_invites SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
              AND EXISTS (SELECT 1 FROM staging_enrollments WHERE id = ? AND invite_hash = ? AND challenge = ? AND expires_at > ?)`)
              .bind(claim, hash, now, id, hash, pending.challenge, now),
            db.prepare(`INSERT INTO staging_approvers (id, name, created_at)
              SELECT ?, approver_name, ? ${claimedInvite}`).bind(id, now, hash, claim),
            db.prepare(`INSERT INTO approval_passkeys (id, user_handle, public_key, counter, approver_id, created_at)
              SELECT ?, ?, ?, ?, ?, ? ${claimedInvite}`)
              .bind(credential.id, base64url.encode(new TextEncoder().encode(id)), base64url.encode(credential.publicKey), credential.counter, id, now, hash, claim),
            db.prepare(`INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at, user_agent_label, passkey_id)
              SELECT ?, ?, ?, ?, ?, ? ${claimedInvite}`).bind(keyHash(token), id, now, now + sessionSeconds * 1000, browserLabel(request), credential.id, hash, claim),
            db.prepare(`DELETE FROM staging_enrollments WHERE id = ? AND EXISTS (SELECT 1 ${claimedInvite})`).bind(id, hash, claim),
            db.prepare("UPDATE staging_invites SET used_at = ? WHERE code_hash = ? AND used_at = ?").bind(now, hash, claim),
          ]);
          return changed(claimed) ? sessionResponse({ credentialId: credential.id }, token) : json({ error: "invite_refused" }, 403);
        }
        case "/api/session/start": {
          const remembered = field(body.credentialId);
          const options = await generateAuthenticationOptions({ rpID, userVerification: "required",
            allowCredentials: remembered ? [{ id: remembered }] : undefined });
          const id = crypto.randomUUID();
          const now = Date.now();
          const [, inserted] = await db.batch([
            db.prepare("DELETE FROM staging_signins WHERE expires_at <= ?").bind(now),
            db.prepare(`INSERT INTO staging_signins (id, challenge, expires_at)
              SELECT ?, ?, ? WHERE (SELECT count(*) FROM staging_signins WHERE expires_at > ?) < 200`)
              .bind(id, options.challenge, now + lifetimeMs, now),
          ]);
          if (!changed(inserted)) return json({ error: "busy" }, 429);
          return json({ id, options });
        }
        case "/api/session/finish": {
          const denied = () => json({ error: "passkey_refused" }, 403);
          const pending = await db.prepare("DELETE FROM staging_signins WHERE id = ? AND expires_at > ? RETURNING challenge")
            .bind(field(body.id), Date.now()).first<{ challenge: string }>();
          if (!pending) return denied();
          const response = body.response as AuthenticationResponseJSON;
          const credential = await db.prepare(`SELECT p.id, p.public_key AS publicKey, p.user_handle AS userHandle, p.counter, a.id AS owner
            FROM approval_passkeys p JOIN staging_approvers a ON p.approver_id = a.id
            WHERE p.id = ? AND p.revoked_at IS NULL AND a.revoked_at IS NULL`)
            .bind(field(response?.id)).first<Credential & { owner: string }>();
          if (!credential) return denied();
          const verified = await verifyApprovalPasskey(response, { challenge: pending.challenge, origin, rpID,
            userHandle: credential.userHandle, credential: { ...credential, publicKey: Uint8Array.from(base64url.decode(credential.publicKey)) } });
          if (!verified) return denied();
          const now = Date.now();
          const token = newSessionToken();
          const [updated] = await db.batch([
            db.prepare(`UPDATE approval_passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND counter = ? AND revoked_at IS NULL
              AND approver_id = ? AND EXISTS (SELECT 1 FROM staging_approvers WHERE id = ? AND revoked_at IS NULL)`)
              .bind(verified.newCounter, now, credential.id, credential.counter, credential.owner, credential.owner),
            db.prepare(`INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at, user_agent_label, passkey_id)
              SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1`).bind(keyHash(token), credential.owner, now, now + sessionSeconds * 1000, browserLabel(request), credential.id),
          ]);
          return changed(updated) ? sessionResponse({ credentialId: credential.id }, token) : denied();
        }
        case "/api/session/end": {
          if (!session) return json({ error: "unauthorized" }, 401);
          await db.prepare("UPDATE staging_sessions SET revoked_at = ? WHERE token_hash = ?").bind(Date.now(), session.token_hash).run();
          return sessionResponse({ signedIn: false }, "");
        }
        case "/api/approval/start": {
          // Deciding a proposal needs its owner's session. Only practice challenges work without one.
          const target = body.proposalId === undefined ? null : session ? await lookup(db, body.proposalId, undefined, session.id) : null;
          if (body.proposalId !== undefined && !ownedBy(target, session)) return missingProposal();
          const credential = await db.prepare(`SELECT p.id FROM approval_passkeys p LEFT JOIN staging_approvers a ON a.id = p.approver_id
            WHERE p.id = ? AND p.revoked_at IS NULL AND a.revoked_at IS NULL
            AND (p.approver_id = ? OR (? IS NULL AND p.user_handle = ?))`)
            .bind(field(body.credentialId), session?.id ?? null, session?.id ?? null, userHandle).first<{ id: string }>();
          if (!credential) return json({ error: "enroll_passkey_first" }, 409);
          const options = await generateAuthenticationOptions({
            rpID, allowCredentials: [{ id: credential.id }], userVerification: "required",
          });
          const id = crypto.randomUUID();
          const now = Date.now();
          if (target) {
            const p = target;
            if (p.status !== "pending") return unavailable();
            const presence = p.require_presence && session
              ? await acceptedPresence(db, p.id, p.action_hash, session.id, id) : undefined;
            if (presence === "expired") return json({ error: "presence_expired" }, 409);
            if (p.require_presence && !presence) return json({ error: "presence_required", ...await errorWaitingFor(db, p, session?.id) }, 409);
            const owner = session!.id;
            if (presence) options.challenge = presence.nonce;
            // A re-check can supersede the result bound to a pending passkey prompt.
            // Retire only that stale prompt before linking its replacement.
            const [, linked, inserted] = await db.batch([
              db.prepare(`UPDATE challenges SET expires_at = 0
                WHERE id = (SELECT challenge_id FROM staging_proposals WHERE id = ? AND require_presence = 1)
                  AND status = 'pending' AND presence_hash IS NOT NULL AND expires_at > ?
                  AND NOT EXISTS (SELECT 1 FROM current_presence r WHERE r.id = challenges.presence_id)`)
                .bind(p.id, now),
              db.prepare(`UPDATE staging_proposals SET challenge_id = ? WHERE id = ? AND status = 'pending'
                AND owner_approver_id = ? AND expires_at > ? AND (challenge_id IS NULL OR challenge_id IN
                  (SELECT id FROM challenges WHERE status = 'pending' AND expires_at <= ?))`)
                .bind(id, p.id, owner, now, now),
              db.prepare(`INSERT INTO challenges (id, action_hash, summary, nonce, prompt, created_at, expires_at,
                approval_credential_id, approval_audience, presence_id, presence_hash)
                SELECT challenge_id, action_hash, summary, ?, 'passkey', ?, min(expires_at, ?), ?, ?, ?, ?
                FROM staging_proposals WHERE id = ? AND challenge_id = ?`)
                .bind(options.challenge, now, presence?.expiresAt ?? now + lifetimeMs, credential.id, audience,
                  presence?.id ?? null, presence?.hash ?? null, p.id, id),
            ]);
            return changed(linked) && changed(inserted) ? json({ id, summary: p.summary, options, ...(presence && { expiresAt: presence.expiresAt }) }) : unavailable();
          }
          const digest = await actionHash(action.tool, action.args);
          await db.prepare(`INSERT INTO challenges (id, action_hash, summary, nonce, prompt, created_at, expires_at,
              approval_credential_id, approval_audience) VALUES (?, ?, ?, ?, 'passkey', ?, ?, ?, ?)`)
            .bind(id, digest, summary, options.challenge, now, now + lifetimeMs, credential.id, audience).run();
          return json({ id, summary, options });
        }
        case "/api/approval/abandon": {
          if (!session) return json({ error: "unauthorized" }, 401);
          const now = Date.now();
          const abandoned = await db.prepare(`UPDATE challenges SET expires_at = 0
            WHERE id = ? AND approval_audience = ? AND status = 'pending' AND expires_at > ?
            AND EXISTS (SELECT 1 FROM staging_proposals s WHERE s.id = ? AND s.challenge_id = challenges.id
              AND s.owner_approver_id = ?
              AND s.action_hash = challenges.action_hash AND s.status = 'pending' AND s.expires_at > ?)
            AND EXISTS (SELECT 1 FROM approval_passkeys p
              JOIN staging_approvers a ON a.id = p.approver_id
              JOIN staging_sessions session ON session.approver_id = a.id
              WHERE p.id = challenges.approval_credential_id AND p.revoked_at IS NULL AND a.revoked_at IS NULL
                AND session.token_hash = ? AND session.expires_at > ? AND session.revoked_at IS NULL)
            RETURNING id`).bind(field(body.id), audience, now, field(body.proposalId), session.id, now, session.token_hash, now)
            .first<{ id: string }>();
          return abandoned ? json({ abandoned: true }) : unavailable();
        }
        case "/api/approval/finish": {
          const id = field(body.id);
          // A proposal's challenge is finished only by its owner's session and passkey.
          const scoped = await db.prepare("SELECT owner_approver_id AS ownerApproverId FROM staging_proposals WHERE challenge_id = ?")
            .bind(id).first<{ ownerApproverId: string | null }>();
          if (scoped && (!session || scoped.ownerApproverId !== session.id)) return missingProposal();
          const snapshot = await db.prepare(`SELECT c.nonce, c.expires_at AS deadline, c.presence_id, s.require_presence, c.action_hash AS actionHash, s.id AS proposalId, p.id, p.user_handle AS userHandle, p.public_key AS publicKey, p.counter
              FROM challenges c JOIN approval_passkeys p ON p.id = c.approval_credential_id
              LEFT JOIN staging_proposals s ON s.challenge_id = c.id
              LEFT JOIN staging_approvers a ON a.id = p.approver_id
              WHERE c.id = ? AND c.status = 'pending' AND c.approval_audience = ?
                AND c.expires_at > 0 AND (s.id IS NULL OR (s.status = 'pending' AND s.expires_at > ?
                  AND s.owner_approver_id = p.approver_id))
                AND p.revoked_at IS NULL AND a.revoked_at IS NULL
                AND (p.approver_id = ? OR (? IS NULL AND p.user_handle = ?))`)
            .bind(id, audience, Date.now(), session?.id ?? null, session?.id ?? null, userHandle).first<Credential & { deadline: number; nonce: string; actionHash: string; proposalId: string | null; presence_id: string | null; require_presence: number }>();
          if (!snapshot || (snapshot.require_presence && !session)) return unavailable();
          const privateKey = await importJWK(JSON.parse(env.STAGING_SIGNING_JWK) as JWK, "Ed25519");
          if (privateKey instanceof Uint8Array || privateKey.type !== "private") return json({ error: "staging_unavailable" }, 503);
          const { nonce, deadline, actionHash: digest, proposalId, presence_id, require_presence, ...credential } = snapshot;
          const presence = proposalId && require_presence && session && presence_id
            ? await acceptedPresence(db, proposalId, digest, session.id, id, presence_id) : undefined;
          if (presence === "expired") return json({ error: "presence_expired" }, 409);
          if (require_presence && !presence) return json({ error: "presence_required" }, 409);
          if (deadline <= Date.now() || ((require_presence || presence_id) && presence?.nonce !== nonce)) return unavailable();
          const token = await approveWithPasskey(db, body.response as AuthenticationResponseJSON, {
            challenge: { id, nonce, actionHash: digest, audience, practice: !proposalId, presence: presence?.claim }, credential,
          }, { ...keyConfig, origin, rpID, privateKey });
          if (!token) return json({ error: "passkey_or_approval_refused" }, 403);
          if (!proposalId) return json({ token });
          const stored = await db.prepare(`UPDATE staging_proposals SET status = 'approved', token = ?, decided_by = 'passkey', decided_at = ?
            WHERE id = ? AND challenge_id = ? AND action_hash = ? AND status = 'pending' AND owner_approver_id = ? RETURNING id`)
            .bind(token, Date.now(), proposalId, id, digest, session?.id ?? null).first();
          if (!stored) return unavailable();
          await publish(env, "approved", proposalId);
          return json({ approved: true });
        }
        case "/api/approval/reject": {
          const { reason, note } = body;
          if (reason !== undefined && (typeof reason !== "string" || !Object.hasOwn(rejectReasons, reason))) {
            return json({ error: "invalid_reason" }, 400);
          }
          if (note !== undefined && typeof note !== "string") return json({ error: "invalid_note" }, 400);
          const cleanNote = note?.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() || null;
          if (cleanNote && cleanNote.length > 200) return json({ error: "invalid_note" }, 400);
          const decision = [session?.id ?? "rejected", reason ?? null, cleanNote, Date.now()];
          if (body.proposalId !== undefined) {
            const target = session ? await lookup(db, body.proposalId, undefined, session.id) : null;
            if (!ownedBy(target, session)) return missingProposal();
          }
          if (session && body.proposalId) {
            const rejected = await db.prepare(`UPDATE staging_proposals SET status = 'rejected', decided_by = ?, reject_reason = ?, reject_note = ?, decided_at = ?
              WHERE id = ? AND require_presence = 1 AND status = 'pending' AND expires_at > ?
                AND owner_approver_id = ?
                AND NOT EXISTS (SELECT 1 FROM approval_receipts WHERE challenge_id = staging_proposals.challenge_id)
              RETURNING id`).bind(...decision, field(body.proposalId), Date.now(), session.id).first<{ id: string }>();
            if (rejected) {
              await publish(env, "rejected", rejected.id);
              return json({ rejected: true });
            }
          }
          // Success is the returned row: D1 counts the proposal trigger's write in meta.changes.
          const rejected = await db.prepare(`UPDATE challenges SET status = 'rejected'
            WHERE id = ? AND approval_audience = ? AND status = 'pending' AND expires_at > ?
              AND (? IS NULL OR EXISTS (SELECT 1 FROM staging_proposals p
                WHERE p.id = ? AND p.challenge_id = challenges.id AND p.require_presence = 0))
              AND NOT EXISTS (SELECT 1 FROM staging_proposals p WHERE p.challenge_id = challenges.id
                AND (p.action_hash <> challenges.action_hash OR p.status <> 'pending'
                  OR p.owner_approver_id IS NULL OR p.owner_approver_id IS NOT ?))
            RETURNING id`)
            .bind(field(body.id), audience, Date.now(), body.proposalId ? field(body.proposalId) : null,
              field(body.proposalId), session?.id ?? null).first<{ id: string }>();
          if (rejected) {
            await db.prepare(`UPDATE staging_proposals SET decided_by = ?, reject_reason = ?, reject_note = ?, decided_at = ?
              WHERE challenge_id = ? AND status = 'rejected'`).bind(...decision, rejected.id).run();
            await publish(env, "rejected", rejected.id, true);
          }
          return rejected ? json({ rejected: true }) : json({ error: "approval_unavailable" }, 409);
        }
        case "/api/redeem":
          return redeem(env, field(body.token), await actionHash(action.tool, action.args), "practice");
        default:
          return json({ error: "not_found" }, 404);
      }
    } catch (error) {
      if (error instanceof SyntaxError) return json({ error: "invalid_request" }, 400);
      return json({ error: "staging_unavailable" }, 503);
    }
  },
};

// SDK 11 captures structured logs by default.
const traced = Sentry.withSentry((env: Env) => ({
  dsn: env.SENTRY_DSN,
  environment: "staging",
  tracesSampleRate: 1.0,
  dataCollection: {
    userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false,
    databaseQueryData: false, stackFrameVariables: false,
  },
}), { ...handler });

export default {
  async scheduled(_event: ScheduledController, env: Env) {
    const now = Date.now();
    // Existing objects still expire after new writes are switched off.
    await Promise.all([prunePresence(env.DB, now), pruneDemo(env.DB, now), env.CLIPS && expireClips(env.CLIPS, now)]);
  },
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return (env.SENTRY_DSN?.trim() ? traced : handler).fetch(request, env, ctx);
  },
};
