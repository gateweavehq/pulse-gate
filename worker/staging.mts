import { timingSafeEqual } from "node:crypto";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { base64url, importJWK, type JWK } from "jose";
import { approveWithPasskey, redeemSignedApproval } from "./approval.mjs";
import { isTopLevelPasskeyResponse } from "./passkeys.js";
import { actionHash } from "../shared/action.mjs";

interface Statement {
  bind(...values: (string | number)[]): Statement;
  first<T>(): Promise<T | null>;
  run(): Promise<WriteResult>;
}
interface WriteResult { success: boolean; meta: { changes: number } }
interface Env {
  DB: { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<WriteResult[]> };
  STAGING_ENABLED?: string;
  STAGING_ORIGIN: string;
  STAGING_ACCESS_KEY?: string;
  STAGING_SIGNING_JWK: string;
}

const userID = new TextEncoder().encode("pulsegate-staging-tester");
const userHandle = base64url.encode(userID);
const audience = "pulsegate-staging-executor";
const action = { tool: "payments.send", args: { currency: "EUR", amountMinor: 490000, recipient: "vendor@example.com" } };
const summary = "Send €4,900.00 to vendor@example.com (test only)";
const lifetimeMs = 120_000;

type Credential = { id: string; userHandle: string; publicKey: string; counter: number };

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function authorized(request: Request, env: Env): boolean {
  const key = env.STAGING_ACCESS_KEY;
  if (!key || key.length < 32 || request.headers.get("origin") !== env.STAGING_ORIGIN) return false;
  const offered = new TextEncoder().encode(request.headers.get("authorization") ?? "");
  const expected = new TextEncoder().encode(`Bearer ${key}`);
  return offered.length === expected.length && timingSafeEqual(offered, expected);
}

function field(value: unknown): string {
  return typeof value === "string" && value.length <= 2048 ? value : "";
}

function changed(result: WriteResult): boolean {
  return result.success && result.meta.changes === 1;
}

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  const reader = request.body?.getReader();
  if (!reader) return json({ error: "invalid_request" }, 400);
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > 16_384) {
        await reader.cancel();
        return json({ error: "request_too_large" }, 413);
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  const body = JSON.parse(text + decoder.decode()) as Record<string, unknown> | null;
  return body && !Array.isArray(body) && typeof body === "object"
    ? body : json({ error: "invalid_request" }, 400);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (env.STAGING_ENABLED !== "true" || !url.pathname.startsWith("/staging/api/")) {
      return json({ error: "not_found" }, 404);
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (url.origin !== env.STAGING_ORIGIN || !authorized(request, env)) {
      return json({ error: "unauthorized" }, 401);
    }

    try {
      const body = await readBody(request);
      if (body instanceof Response) return body;

      const rpID = url.hostname;
      const origin = env.STAGING_ORIGIN;
      const db = env.DB;
      const digest = await actionHash(action.tool, action.args);
      const keyConfig = { issuer: origin, keyId: "pulsegate-staging-1" };

      switch (url.pathname) {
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
          await db.prepare(`INSERT INTO challenges (id, action_hash, summary, nonce, prompt, created_at, expires_at,
              approval_credential_id, approval_audience) VALUES (?, ?, ?, ?, 'passkey', ?, ?, ?, ?)`)
            .bind(id, digest, summary, options.challenge, now, now + lifetimeMs, credential.id, audience).run();
          return json({ id, summary, options });
        }
        case "/staging/api/approval/finish": {
          const id = field(body.id);
          const snapshot = await db.prepare(`SELECT c.nonce, p.id, p.user_handle AS userHandle, p.public_key AS publicKey, p.counter
              FROM challenges c JOIN approval_passkeys p ON p.id = c.approval_credential_id
              WHERE c.id = ? AND c.status = 'pending' AND c.action_hash = ? AND c.approval_audience = ?
                AND c.expires_at > ? AND p.user_handle = ? AND p.revoked_at IS NULL`)
            .bind(id, digest, audience, Date.now(), userHandle).first<Credential & { nonce: string }>();
          if (!snapshot) return json({ error: "approval_unavailable" }, 409);
          const privateKey = await importJWK(JSON.parse(env.STAGING_SIGNING_JWK) as JWK, "Ed25519");
          if (privateKey instanceof Uint8Array || privateKey.type !== "private") return json({ error: "staging_unavailable" }, 503);
          const { nonce, ...credential } = snapshot;
          const token = await approveWithPasskey(db, body.response as AuthenticationResponseJSON, {
            challenge: { id, nonce, actionHash: digest, audience }, credential,
          }, { ...keyConfig, origin, rpID, privateKey });
          return token ? json({ token }) : json({ error: "passkey_or_approval_refused" }, 403);
        }
        case "/staging/api/approval/reject": {
          const result = await db.prepare(`UPDATE challenges SET status = 'rejected'
            WHERE id = ? AND action_hash = ? AND approval_audience = ? AND status = 'pending' AND expires_at > ?`)
            .bind(field(body.id), digest, audience, Date.now()).run();
          return changed(result) ? json({ rejected: true }) : json({ error: "approval_unavailable" }, 409);
        }
        case "/staging/api/redeem": {
          const { kty, crv, x } = JSON.parse(env.STAGING_SIGNING_JWK) as JWK;
          const publicKey = await importJWK({ kty, crv, x } as JWK, "Ed25519");
          if (publicKey instanceof Uint8Array || publicKey.type !== "public") return json({ error: "staging_unavailable" }, 503);
          const used = await redeemSignedApproval(db, field(body.token), { audience, actionHash: digest }, { ...keyConfig, publicKey });
          return used ? json({ simulated: true }) : json({ error: "receipt_refused" }, 409);
        }
        default:
          return json({ error: "not_found" }, 404);
      }
    } catch (error) {
      if (error instanceof SyntaxError) return json({ error: "invalid_request" }, 400);
      return json({ error: "staging_unavailable" }, 503);
    }
  },
};
