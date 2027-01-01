import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { base64url, importJWK, type JWK } from "jose";
import * as v from "valibot";
import { actionHash } from "../shared/action.mjs";
import { define } from "./actions.mjs";
import { approveWithPasskey, redeemSignedApproval } from "./approval.mjs";
import type { PolicyDatabase } from "./issuance.js";
import { isTopLevelPasskeyResponse } from "./passkeys.js";

// The demo door. One demo site asks for one simulated booking, one visitor approves it with a
// passkey on their own device, and the site gets a receipt for it. It shares the signing key, the
// passkey check and the single-use record with the staging workspace, and nothing else: no
// approver, no session, no push, and a receipt audience of its own.

export interface DemoEnv {
  DB: PolicyDatabase;
  /** Only "on" opens the door. Anything else closes it at once, also for requests already open. */
  DEMO_DOOR?: string;
  DEMO_DOOR_KEY?: string;
  DEMO_DOOR_AUDIENCE?: string;
  CEREMONY_LIMITER?: RateLimit;
}
interface Config { origin: string; keyId: string; signingJwk: string }
interface DemoRequest {
  id: string; args_json: string; action_hash: string; summary: string; status: string;
  enrolled: number; challenge_id: string | null; expires_at: number;
}

const tool = "book_stay";
export const demoLimits = { perNetworkHour: 12, perDay: 400 };
const lifetimeMs = 120_000;
const hour = 3_600_000;
const day = 24 * hour;
// Records are at most 12 hours old when they are last used, so nothing outlives 24 hours.
const keepMs = 12 * hour;

const dayMs = (value: string) => {
  const ms = Date.parse(value + "T00:00:00Z");
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value ? null : ms;
};
const date = v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/), v.check(value => dayMs(value) !== null), v.description("a date as YYYY-MM-DD"));
const whole = (max: number) => v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(max), v.description(`a whole number from 1 to ${max}`));
const nightsOf = (arrival: string, departure: string) => ((dayMs(departure) ?? 0) - (dayMs(arrival) ?? 0)) / day;
const readable = (value: string) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
  .format(dayMs(value)!);

const describeStay = define("Book a room", {
  room: v.pipe(v.string(), v.regex(/^[a-z][a-z-]{0,29}$/), v.description("1 to 30 lowercase letters or hyphens")),
  arrival: date, departure: date, guests: whole(20),
  guest_name: v.pipe(v.string(), v.check(value => value === value.trim() && [...value].length >= 1 && [...value].length <= 80 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)),
    v.description("1 to 80 ordinary characters")),
  total_eur: whole(100_000),
}, a => {
  const nights = nightsOf(a.arrival, a.departure);
  const room = a.room[0].toUpperCase() + a.room.slice(1).replaceAll("-", " ");
  const total = "€" + a.total_eur.toLocaleString("en-US");
  return {
    summary: `Book the ${room} room for ${total}`,
    facts: [["Room", room], ["Arrival", readable(a.arrival)], ["Departure", `${readable(a.departure)} (${nights} ${nights === 1 ? "night" : "nights"})`],
      ["Guests", String(a.guests)], ["Name", a.guest_name], ["Total", total]],
    consequence: "The booking is final. It cannot be changed, cancelled or refunded.",
    risk: "high",
  };
});

function readStay(args: unknown) {
  const result = describeStay(args);
  if (!result.view) return result;
  const { arrival, departure } = args as { arrival: string; departure: string };
  const nights = nightsOf(arrival, departure);
  return nights >= 1 && nights <= 14 ? result : { view: null, detail: "departure must be 1 to 14 nights after arrival" };
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const sha256 = (value: string) => createHash("sha256").update(value).digest();
const text = (value: unknown) => typeof value === "string" ? value : "";
const gone = () => json({ error: "request_closed" }, 409);

function isExecutor(request: Request, key: string) {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") && timingSafeEqual(sha256(header.slice(7)), sha256(key));
}

/** A WebAuthn user handle that says nothing about the visitor. */
const userID = (requestId: string) => new Uint8Array(sha256("demo-passkey:" + requestId).subarray(0, 16));
const columns = "id, args_json, action_hash, summary, status, enrolled, challenge_id, expires_at";

/** Answer a request under /api/demo/. `body` is already read and bounded by the caller. */
export async function serveDemo(request: Request, env: DemoEnv, route: string, body: Record<string, unknown>, config: Config): Promise<Response> {
  const { DB: db, DEMO_DOOR_KEY: key, DEMO_DOOR_AUDIENCE: audience } = env;
  if (env.DEMO_DOOR !== "on" || !key || key.length < 32 || !audience) return json({ error: "demo_closed" }, 404);
  const now = Date.now();

  if (route === "request" || route === "status" || route === "redeem") {
    if (!isExecutor(request, key)) return json({ error: "unauthorized" }, 401);
    if (route === "request") return openRequest(db, body, now, config.origin);
    if (route === "status") return collect(db, text(body.id), now);
    return redeem(db, body, audience, config);
  }

  if (request.headers.get("origin") !== config.origin) return json({ error: "unauthorized" }, 401);
  // Opening and declining cost little and need the secret link, so only passkey steps are counted.
  if (env.CEREMONY_LIMITER && /^(passkey|approve)\//.test(route)) {
    const { success } = await env.CEREMONY_LIMITER.limit({ key: "demo:" + (request.headers.get("CF-Connecting-IP") ?? "unknown") });
    if (!success) return json({ error: "busy" }, 429);
  }
  const link = sha256(text(body.code)).toString("hex");
  const target = await db.prepare(`SELECT ${columns} FROM demo_requests WHERE link_hash = ?`).bind(link).first<DemoRequest>();
  if (!target) return json({ error: "link_unknown" }, 404);
  const open = target.status === "pending" && target.expires_at > now;
  const rpID = new URL(config.origin).hostname;

  switch (route) {
    case "open": {
      if (!open) return json({ status: target.status === "pending" ? "expired" : target.status === "declined" ? "declined" : "approved" });
      const { view } = readStay(JSON.parse(target.args_json));
      return json({ status: "pending", view, expiresAt: target.expires_at, now });
    }
    case "passkey/start": {
      if (!open || target.enrolled) return gone();
      const options = await generateRegistrationOptions({
        rpName: "PulseGate demo", rpID, userID: userID(target.id), userName: "Demo approval", attestationType: "none",
        authenticatorSelection: { residentKey: "discouraged", userVerification: "required" },
      });
      const set = await db.prepare(`UPDATE demo_requests SET enroll_challenge = ? WHERE id = ? AND status = 'pending' AND enrolled = 0 AND expires_at > ? RETURNING id`)
        .bind(options.challenge, target.id, now).first();
      return set ? json({ options }) : gone();
    }
    case "passkey/finish": {
      // Taking the challenge first means one answer per challenge, whatever its outcome.
      const taken = open && await db.prepare(`UPDATE demo_requests SET enrolled = 1 WHERE id = ? AND status = 'pending' AND enrolled = 0
        AND enroll_challenge IS NOT NULL AND expires_at > ? RETURNING enroll_challenge AS challenge`).bind(target.id, now).first<{ challenge: string }>();
      if (!taken) return gone();
      const response = body.response as RegistrationResponseJSON | undefined;
      const result = isTopLevelPasskeyResponse(text(response?.response?.clientDataJSON)) && await verifyRegistrationResponse({
        response: response!, expectedChallenge: taken.challenge, expectedOrigin: config.origin, expectedRPID: rpID, requireUserVerification: true,
      }).catch(() => null);
      if (!result || !result.verified || !result.registrationInfo) {
        await db.prepare("UPDATE demo_requests SET enrolled = 0, enroll_challenge = NULL WHERE id = ?").bind(target.id).run();
        return json({ error: "passkey_refused" }, 403);
      }
      const { credential } = result.registrationInfo;
      const known = await db.prepare("SELECT 1 AS known FROM approval_passkeys WHERE id = ?").bind(credential.id).first();
      if (known) return json({ error: "passkey_refused" }, 403);
      await db.batch([
        db.prepare("INSERT INTO approval_passkeys (id, user_handle, public_key, counter) VALUES (?, ?, ?, ?)")
          .bind(credential.id, base64url.encode(userID(target.id)), base64url.encode(credential.publicKey), credential.counter),
        db.prepare("INSERT INTO demo_passkeys (id, created_at) VALUES (?, ?)").bind(credential.id, now),
      ]);
      return json({ credentialId: credential.id });
    }
    case "approve/start": {
      const credential = open && await db.prepare(`SELECT d.id FROM demo_passkeys d JOIN approval_passkeys p ON p.id = d.id
        WHERE d.id = ? AND d.created_at > ? AND p.revoked_at IS NULL`).bind(text(body.credentialId), now - keepMs).first<{ id: string }>();
      if (!open) return gone();
      if (!credential) return json({ error: "passkey_unknown" }, 404);
      const options = await generateAuthenticationOptions({ rpID, allowCredentials: [{ id: credential.id }], userVerification: "required" });
      const id = crypto.randomUUID();
      const [inserted] = await db.batch([
        db.prepare(`INSERT INTO challenges (id, action_hash, summary, nonce, prompt, created_at, expires_at, approval_credential_id, approval_audience)
          SELECT ?, action_hash, summary, ?, 'demo', ?, expires_at, ?, ? FROM demo_requests WHERE id = ? AND status = 'pending' AND expires_at > ?`)
          .bind(id, options.challenge, now, credential.id, audience, target.id, now),
        db.prepare("UPDATE demo_requests SET challenge_id = ? WHERE id = ? AND status = 'pending'").bind(id, target.id),
      ]);
      return inserted.meta.changes ? json({ options }) : gone();
    }
    case "approve/finish": {
      const snapshot = open && await db.prepare(`SELECT c.id AS challengeId, c.nonce, c.action_hash AS actionHash, p.id, p.user_handle AS userHandle,
          p.public_key AS publicKey, p.counter
        FROM demo_requests d JOIN challenges c ON c.id = d.challenge_id JOIN approval_passkeys p ON p.id = c.approval_credential_id
        WHERE d.id = ? AND d.status = 'pending' AND d.action_hash = c.action_hash AND c.status = 'pending' AND c.approval_audience = ? AND c.expires_at > ?`)
        .bind(target.id, audience, now)
        .first<{ challengeId: string; nonce: string; actionHash: string; id: string; userHandle: string; publicKey: string; counter: number }>();
      if (!snapshot) return gone();
      const { challengeId, nonce, actionHash: digest, userHandle, ...credential } = snapshot;
      const privateKey = await importJWK(JSON.parse(config.signingJwk) as JWK, "Ed25519") as CryptoKey;
      const receipt = await approveWithPasskey(db, body.response as AuthenticationResponseJSON, {
        challenge: { id: challengeId, nonce, actionHash: digest, audience, demo: true }, credential: { ...credential, userHandle },
      }, { issuer: config.origin, keyId: config.keyId, origin: config.origin, rpID, privateKey });
      if (!receipt) return json({ error: "passkey_refused" }, 403);
      // A decline that came first wins: the receipt is then never handed out.
      const stored = await db.prepare(`UPDATE demo_requests SET status = 'approved', receipt = ? WHERE id = ? AND challenge_id = ? AND status = 'pending' RETURNING id`)
        .bind(receipt, target.id, challengeId).first();
      return stored ? json({ status: "approved" }) : gone();
    }
    case "decline": {
      const declined = await db.prepare("UPDATE demo_requests SET status = 'declined' WHERE id = ? AND status = 'pending' AND expires_at > ? RETURNING id")
        .bind(target.id, now).first();
      return declined ? json({ status: "declined" }) : gone();
    }
  }
  return json({ error: "not_found" }, 404);
}

async function openRequest(db: PolicyDatabase, body: Record<string, unknown>, now: number, origin: string) {
  if (body.action !== tool) return json({ error: "invalid_action", detail: "action must be " + tool }, 400);
  const { view, detail } = readStay(body.args) as { view: { summary: string } | null; detail?: string };
  if (!view) return json({ error: "invalid_action", detail }, 400);
  const network = text(body.network);
  // A digest made by the site, so no visitor address ever reaches this service.
  if (!/^[0-9a-f]{64}$/.test(network)) return json({ error: "invalid_network", detail: "network must be 64 lowercase hex digits" }, 400);

  const code = base64url.encode(randomBytes(32));
  const id = crypto.randomUUID();
  const inserted = await db.prepare(`INSERT INTO demo_requests (id, link_hash, network, args_json, action_hash, summary, created_at, expires_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT count(*) FROM demo_requests WHERE network = ? AND created_at > ?) < ? RETURNING id`)
    .bind(id, sha256(code).toString("hex"), network, JSON.stringify(body.args), await actionHash(tool, body.args as Record<string, unknown>), view.summary,
      now, now + lifetimeMs, network, now - hour, demoLimits.perNetworkHour).first();
  if (!inserted) return json({ error: "network_limit", detail: "This network asked too often. Try again in an hour." }, 429);
  const counted = await db.prepare(`INSERT INTO demo_days (day, requests) VALUES (?, 1)
    ON CONFLICT (day) DO UPDATE SET requests = requests + 1 WHERE requests < ? RETURNING requests`)
    .bind(Math.floor(now / day), demoLimits.perDay).first();
  if (!counted) {
    await db.prepare("DELETE FROM demo_requests WHERE id = ?").bind(id).run();
    return json({ error: "daily_limit", detail: "The demo is full for today. Try again tomorrow." }, 429);
  }
  // The code stands in the fragment, so it reaches no server log.
  return json({ id, url: origin + "/demo#" + code, expiresAt: now + lifetimeMs });
}

/** The state of one request. The receipt is in exactly one answer. */
async function collect(db: PolicyDatabase, id: string, now: number) {
  const target = await db.prepare("SELECT status, receipt, expires_at FROM demo_requests WHERE id = ?")
    .bind(id).first<{ status: string; receipt: string | null; expires_at: number }>();
  if (!target) return json({ error: "request_unknown" }, 404);
  if (target.status !== "approved") return json({ status: target.status === "pending" && target.expires_at <= now ? "expired" : target.status });
  const taken = await db.prepare("UPDATE demo_requests SET status = 'collected', receipt = NULL WHERE id = ? AND status = 'approved' RETURNING id").bind(id).first();
  return json(taken ? { status: "approved", receipt: target.receipt } : { status: "collected" });
}

async function redeem(db: PolicyDatabase, body: Record<string, unknown>, audience: string, config: Config) {
  if (body.action !== tool || !readStay(body.args).view) return json({ error: "invalid_action" }, 400);
  const { kty, crv, x } = JSON.parse(config.signingJwk) as JWK;
  const publicKey = await importJWK({ kty, crv, x } as JWK, "Ed25519") as CryptoKey;
  let expired = false;
  const used = await redeemSignedApproval(db, text(body.receipt), { audience, actionHash: await actionHash(tool, body.args as Record<string, unknown>), demo: true },
    { issuer: config.origin, keyId: config.keyId, publicKey }, Date.now, () => { expired = true; });
  return used ? json({ redeemed: true }) : json({ error: expired ? "receipt_expired" : "receipt_refused" }, 409);
}

/** Runs every minute with the other cleaning, whether the door is open or not. */
export async function pruneDemo(db: PolicyDatabase, now: number) {
  const old = now - keepMs;
  const demoKeys = "SELECT id FROM demo_passkeys";
  await db.batch([
    db.prepare(`DELETE FROM approval_receipts WHERE credential_id IN (${demoKeys}) AND issued_at <= ?`).bind(old),
    db.prepare(`DELETE FROM challenges WHERE approval_credential_id IN (${demoKeys}) AND created_at <= ?
      AND NOT EXISTS (SELECT 1 FROM approval_receipts r WHERE r.challenge_id = challenges.id)`).bind(old),
    db.prepare("DELETE FROM demo_requests WHERE created_at <= ?").bind(old),
    db.prepare(`DELETE FROM approval_passkeys WHERE id IN (${demoKeys} WHERE created_at <= ?)
      AND NOT EXISTS (SELECT 1 FROM challenges c WHERE c.approval_credential_id = approval_passkeys.id)
      AND NOT EXISTS (SELECT 1 FROM approval_receipts r WHERE r.credential_id = approval_passkeys.id)`).bind(old),
    db.prepare("DELETE FROM demo_passkeys WHERE created_at <= ? AND NOT EXISTS (SELECT 1 FROM approval_passkeys p WHERE p.id = demo_passkeys.id)").bind(old),
    db.prepare("DELETE FROM demo_days WHERE day < ?").bind(Math.floor(now / day)),
  ]);
}
