import { getClient, logger } from "@sentry/cloudflare";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createDecipheriv, createECDH, createHash, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, importJWK, SignJWT } from "jose";
import { registerHooks } from "node:module";
import { actionHash, canonicalJSON } from "../shared/action.mjs";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "agents" ? { url: new URL("./fixtures/agent.mjs", import.meta.url).href, shortCircuit: true }
      : next(specifier, context);
  },
});
const { default: staging, ApprovalLive, Approver } = await import("../dist/worker/staging.mjs");
hooks.deregister();

const fixture = JSON.parse(readFileSync(new URL("./fixtures/passkey.json", import.meta.url)));
const { origin, rpID, credential } = fixture;
const userHandle = Buffer.from("pulsegate-staging-tester").toString("base64url");
const audience = "pulsegate-staging-executor";
const summary = "Send €4,900.00 to vendor@gateweave.com (test only)";
const digest = await actionHash("payments.send", {
  currency: "EUR", amountMinor: 490000, recipient: "vendor@gateweave.com",
});
const api = "/api/";
const tester = "tester";
const cookieName = "__Host-pg_session";
const routes = ["enroll/start", "enroll/finish", "approval/start", "approval/finish", "approval/reject", "redeem"];

const migrations = ["0001_init", "0002_approval_receipts", "0003_atomic_approval_issuance", "0004_staging_enrollments", "0005_staging_proposals", "0006_push_subscriptions", "0007_staging_agents", "0008_staging_approvers", "0009_proposal_reason", "0010_policy_history", "0011_push_encryption_keys", "0012_presence", "0013_turns_only", "0014_presence_cleanup", "0015_reject_reason", "0016_device_names", "0017_session_passkey", "0018_browser_presence", "0019_targeted_test_proposal", "0020_push_sw_version", "0021_connectivity_pings", "0022_proposal_owner", "0023_demo_door"];

async function setup(t, beforeApprovers) {
  const sql = new DatabaseSync(":memory:");
  let total;
  t.after(() => sql.close());
  for (const name of migrations) {
    if (name === "0008_staging_approvers") beforeApprovers?.(sql);
    sql.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
  }
  total = sql.prepare("SELECT total_changes() AS n");
  const DB = {
    prepare(query) {
      const statement = sql.prepare(query);
      return {
        all() { return this.bind().all(); },
        run() { return this.bind().run(); },
        bind(...values) {
          return {
            all: () => ({ results: statement.all(...values) }),
            first: () => statement.get(...values) ?? null,
            // Like D1, count every row the statement changed, trigger writes included.
            run: () => {
              const before = total.get().n;
              statement.run(...values);
              return { success: true, meta: { changes: total.get().n - before } };
            },
          };
        },
      };
    },
    batch(statements) {
      sql.exec("BEGIN");
      try {
        const results = statements.map(statement => statement.run());
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const { privateKey } = await generateKeyPair("Ed25519", { extractable: true });
  const publications = [];
  const binding = {
    idFromName: id => id,
    get: id => ({
      __unsafe_ensureInitialized() {},
      publish(state) { publications.push({ id, state }); },
      expireAt() {},
      fetch(req) {
        assert.equal(new URL(req.url).search, "");
        return new Response("connected");
      },
    }),
  };
  const background = [];
  const queueCalls = [];
  // Which approver's queue object each call reached.
  const queueOwners = [];
  const env = {
    Approver: { ...binding, get(name) {
      return { ...binding.get(name),
        upsert(item) { queueCalls.push(["upsert", item]); queueOwners.push(name); },
        remove(id) { queueCalls.push(["remove", id]); queueOwners.push(name); },
      };
    } },
    ApprovalLive: binding,
    DB, STAGING_ENABLED: "true", STAGING_ORIGIN: origin, STAGING_ACCESS_KEY: randomBytes(32).toString("hex"),
    STAGING_AGENT_KEY: "g".repeat(40), STAGING_SIGNING_JWK: JSON.stringify(await exportJWK(privateKey)),
  };
  async function request(route, { method = "POST", body = {}, raw, contentType = "application/json", key = env.STAGING_ACCESS_KEY,
    cookie, ip, userAgent, guide, guideErr, defaultZoom, clientFace, faceSize, framed, canvasLuma, recMime, keepClip, headerOrigin = origin, urlOrigin = origin } = {}) {
    const path = route.startsWith("/") ? route : api + route;
    const headers = { Origin: headerOrigin, "Content-Type": contentType };
    if (headerOrigin === null) delete headers.Origin;
    if (guideErr) headers["X-Guide-Error"] = guideErr;
    if (guide) headers["X-Guide"] = guide;
    if (defaultZoom) headers["X-Default-Zoom"] = defaultZoom;
    if (framed) headers["X-Framed"] = framed;
    if (canvasLuma) headers["X-Canvas-Luma"] = canvasLuma;
    if (keepClip) headers["X-Keep-Clip"] = keepClip;
    if (recMime) headers["X-Rec-Mime"] = recMime;
    if (faceSize) headers["X-Face-Size"] = faceSize;
    if (clientFace) headers["X-Client-Face"] = clientFace;
    if (userAgent) headers["User-Agent"] = userAgent;
    if (ip) headers["CF-Connecting-IP"] = ip;
    if (cookie) headers.Cookie = cookie;
    if (key != null) headers.Authorization = `Bearer ${key}`;
    return staging.fetch(new Request(urlOrigin + path, {
      method, headers, body: method === "GET" || method === "HEAD" ? undefined : raw ?? JSON.stringify(body),
    }), env, { waitUntil(task) { background.push(task); } });
  }
  // The default single owner: approver "tester", its browser session and one linked agent.
  // Each is created on first use so tests that build their own accounts are unaffected.
  let defaultAgent;
  function testerApprover() {
    sql.prepare("INSERT OR IGNORE INTO staging_approvers (id, name, created_at) VALUES (?, 'Tester', ?)").run(tester, Date.now());
    return tester;
  }
  function linkAgent(approverId = testerApprover(), target = undefined) {
    const linked = target ?? (defaultAgent ??= newAgent(sql, "tester"));
    sql.prepare(`INSERT INTO staging_companions (agent_id, approver_id) VALUES (?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET approver_id = excluded.approver_id`).run(linked.id, approverId);
    return linked;
  }
  let ownerCookie;
  function testerCookie() {
    if (ownerCookie) return ownerCookie;
    const now = Date.now();
    const token = "t".repeat(43);
    sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(hash(token), testerApprover(), now, now + 3_600_000);
    return ownerCookie = cookieName + "=" + token;
  }
  function seedPasskey(handle = userHandle, revoked = null) {
    const approver = handle === userHandle ? testerApprover() : null;
    sql.prepare("INSERT INTO approval_passkeys (id, user_handle, public_key, counter, revoked_at, approver_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(credential.id, handle, credential.publicKey, credential.counter, revoked, approver);
  }
  // A signed-in account becomes the default agent's owner, linked when the agent is first used.
  let signedInOwner;
  function ownSignedIn(approverId) {
    signedInOwner = approverId;
    if (defaultAgent) linkAgent(approverId);
  }
  const agentKey = () => (defaultAgent ?? linkAgent(signedInOwner)).key;
  const agentId = () => (defaultAgent ?? linkAgent(signedInOwner)).id;
  const agent = (route, body = {}) => request("agent/" + route, { body, key: agentKey(), headerOrigin: null });
  return { sql, env, request, seedPasskey, agent, agentKey, agentId, linkAgent, ownSignedIn, testerCookie, publications, background, queueCalls, queueOwners };
}

async function ok(response) {
  assert.equal(response.status, 200);
  return response.json();
}

async function refused(response, status, code) {
  assert.equal(response.status, status);
  // Exact public error shape also checks every denial for leaked details or stack traces.
  const body = await response.json();
  if (code === "invalid_rule" || code === "action_not_allowed") {
    assert.match(body.detail, /\S/);
    assert.deepEqual(body, { error: code, detail: body.detail });
  } else assert.deepEqual(body, { error: code });
}

test("disabled staging and non-API paths are hidden", async t => {
  const { env, request } = await setup(t);
  delete env.STAGING_ENABLED;
  for (const path of [...routes, "missing", "/staging", "/"]) {
    await refused(await request(path), 404, "not_found");
  }
  env.STAGING_ENABLED = "true";
  for (const path of ["/staging", "/api", "/", "missing"]) {
    await refused(await request(path), 404, "not_found");
  }
});

test("legacy API alias accepts an authenticated proposal and returns a companion-compatible link", async t => {
  const { request, agent, agentKey } = await setup(t);
  const result = await ok(await request("/staging/api/agent/propose", { key: agentKey(), body: payment }));
  assert.equal(result.approvalUrl, origin + "/staging/#approve=" + result.id);
  const [pending] = await ok(await agent("pending"));
  assert.equal(pending.approvalUrl, origin + "/#approve=" + result.id);
});

test("legacy page URLs redirect permanently to root without a query or fragment", async t => {
  const { request } = await setup(t);
  for (const path of ["/staging/", "/staging/index.html"]) {
    const response = await request(path + "?old=1#invite=example", { method: "GET" });
    assert.equal(response.status, 301);
    assert.equal(response.headers.get("Location"), "/");
  }
});

test("staging privacy paths redirect to the public privacy page", async t => {
  const { request } = await setup(t);
  for (const path of ["/privacy", "/privacy.html"]) {
    const response = await request(path, { method: "GET" });
    assert.equal(response.status, 301);
    assert.equal(response.headers.get("Location"), "https://pulse.gateweave.com/privacy");
  }
  assert.equal((await request("/privacy/other", { method: "GET" })).status, 404);
});

test("legacy socket alias forwards an authenticated upgrade", async t => {
  const { env, agentKey } = await setup(t);
  const response = await staging.fetch(new Request(origin + "/staging/agents/approver/staging", {
    headers: { Upgrade: "websocket", Authorization: "Bearer " + agentKey() },
  }), env);
  assert.equal(await response.text(), "connected");
});

test("legacy MCP alias serves authenticated JSON-RPC requests", async t => {
  const { env } = await setup(t);
  const { tools } = await mcp(env, env.STAGING_AGENT_KEY, "/staging/mcp").rpc("tools/list", {});
  assert.ok(tools.some(tool => tool.name === "request_payment_approval"));
});

test("API routes require POST", async t => {
  const { request } = await setup(t);
  await refused(await request("enroll/start", { method: "GET" }), 405, "method_not_allowed");
});

test("access requires the bearer key and both matching origins", async t => {
  const { env, request } = await setup(t);
  for (const options of [
    { key: null }, { key: "wrong" }, { key: "b".repeat(40) },
    { headerOrigin: "https://other.test" }, { urlOrigin: "https://other.test" },
  ]) {
    await refused(await request("proposal", options), 401, "unauthorized");
  }
  env.STAGING_ACCESS_KEY = "a".repeat(31);
  await refused(await request("proposal"), 401, "unauthorized");
});

test("ceremony limiter denies all four routes and the legacy alias before D1", async t => {
  const { env, request } = await setup(t);
  const limit = t.mock.fn(async () => ({ success: false }));
  env.CEREMONY_LIMITER = { limit };
  const prepare = t.mock.method(env.DB, "prepare");
  const batch = t.mock.method(env.DB, "batch");
  const cookie = "__Host-pg_session=" + "a".repeat(43);
  const paths = ["enroll/start", "enroll/finish", "session/start", "session/finish", "/staging/api/session/start"];
  for (const path of paths) {
    const response = await request(path, { cookie, key: null });
    await refused(response, 429, "busy");
    assert.equal(response.headers.get("Retry-After"), "60");
  }
  assert.deepEqual(limit.mock.calls.map(call => call.arguments), paths.map(() => [{ key: "ceremony:unknown" }]));
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(batch.mock.callCount(), 0);
});

test("ceremony limiter keys allowed requests by connecting IP", async t => {
  const { env, request } = await setup(t);
  const limit = t.mock.fn(async () => ({ success: true }));
  env.CEREMONY_LIMITER = { limit };
  await ok(await request("session/start", { ip: "192.0.2.7", key: null }));
  assert.deepEqual(limit.mock.calls.map(call => call.arguments), [[{ key: "ceremony:192.0.2.7" }]]);
});

test("agent requests and session status bypass the ceremony limiter", async t => {
  const { env, request, agent } = await setup(t);
  const limit = t.mock.fn(async () => ({ success: false }));
  env.CEREMONY_LIMITER = { limit };
  await ok(await agent("pending"));
  await ok(await request("session", { method: "GET", key: null }));
  assert.equal(limit.mock.callCount(), 0);
});

test("request bodies are capped at 16 KiB", async t => {
  const { request } = await setup(t);
  const raw = '{"x":""}'.padEnd(16_384);
  await ok(await request("session/start", { raw }));
  await refused(await request("session/start", { raw: raw + " " }), 413, "request_too_large");
});

test("requests require a JSON object", async t => {
  const { request } = await setup(t);
  for (const raw of ["{", "[]", "null"]) {
    await refused(await request("enroll/start", { raw }), 400, "invalid_request");
  }
});

function createInvite(sql) {
  const invite = randomBytes(32).toString("base64url");
  sql.prepare("INSERT INTO staging_invites(code_hash, approver_name, expires_at) VALUES (?, ?, ?)")
    .run(hash(invite), "Staging approver", Date.now() + 86400000);
  return invite;
}

function addApprover(sql, id, name = id) {
  sql.prepare("INSERT OR IGNORE INTO staging_approvers (id, name, created_at) VALUES (?, ?, ?)").run(id, name, Date.now());
  return id;
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

test("enrollment start requires user verification and replaces expired rows", async t => {
  const { sql, request } = await setup(t);
  const invite = createInvite(sql);
  const expired = await ok(await request("enroll/start", { key: null, body: { invite } }));
  sql.prepare("UPDATE staging_enrollments SET expires_at = 0 WHERE id = ?").run(expired.id);
  const { id, options } = await ok(await request("enroll/start", { key: null, body: { invite } }));
  assert.equal(options.authenticatorSelection.userVerification, "required");
  assert.notEqual(id, expired.id);
  assert.deepEqual(sql.prepare("SELECT id, challenge FROM staging_enrollments").all().map(row => ({ ...row })),
    [{ id, challenge: options.challenge }]);
});

test("unknown and expired enrollments cannot finish", async t => {
  const { sql, request } = await setup(t);
  const invite = createInvite(sql);
  const { id } = await ok(await request("enroll/start", { key: null, body: { invite } }));
  sql.prepare("UPDATE staging_enrollments SET expires_at = 0 WHERE id = ?").run(id);
  for (const enrollment of ["unknown", id]) {
    await refused(await request("enroll/finish", { body: { invite, id: enrollment } }), 409, "enrollment_expired");
  }
});

// A 'none' attestation, as requested by enroll/start, needs no attestation signature.
function registration(challenge, context, credentialId = credential.id) {
  const id = Buffer.from(credentialId, "base64url");
  const idLength = Buffer.alloc(2);
  idLength.writeUInt16BE(id.length);
  const authData = Buffer.concat([
    createHash("sha256").update(rpID).digest(),
    Buffer.from([0x45]), // User present, user verified, attested credential data included.
    Buffer.alloc(4), Buffer.alloc(16), // Counter and AAGUID.
    idLength, id, Buffer.from(credential.publicKey, "base64url"),
  ]);
  const attestation = isoCBOR.encode(new Map([
    ["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(authData)],
  ]));
  const clientData = { type: "webauthn.create", origin, challenge, ...context };
  return {
    type: "public-key", id: credentialId, rawId: credentialId, clientExtensionResults: {},
    response: {
      clientDataJSON: Buffer.from(JSON.stringify(clientData)).toString("base64url"),
      attestationObject: Buffer.from(attestation).toString("base64url"),
    },
  };
}

test("enrollment finish accepts only top-level registration", async t => {
  const { sql, request } = await setup(t);
  const invite = createInvite(sql);
  const { id, options } = await ok(await request("enroll/start", { key: null, body: { invite } }));
  const finish = context => request("enroll/finish", { body: { invite, id, response: registration(options.challenge, context) } });
  await refused(await finish({ crossOrigin: true }), 403, "passkey_refused");
  await refused(await finish({ topOrigin: origin }), 403, "passkey_refused");
  assert.deepEqual(await ok(await finish({ crossOrigin: false })), { credentialId: credential.id });
  assert.equal(sql.prepare("SELECT user_handle FROM approval_passkeys WHERE id = ?").get(credential.id).user_handle, options.user.id);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_enrollments").get().n, 0);
});

test("approval start requires an active staging credential and binds the pending challenge", async t => {
  const { request, sql, seedPasskey } = await setup(t);
  const start = () => request("approval/start", { body: { credentialId: credential.id } });
  await refused(await start(), 409, "enroll_passkey_first");
  seedPasskey(fixture.userHandle);
  await refused(await start(), 409, "enroll_passkey_first");
  sql.prepare("UPDATE approval_passkeys SET user_handle = ?, revoked_at = 1").run(userHandle);
  await refused(await start(), 409, "enroll_passkey_first");
  sql.exec("UPDATE approval_passkeys SET revoked_at = NULL");
  const { id, summary: displayed, options } = await ok(await start());
  assert.equal(displayed, summary);
  assert.equal(options.rpId, rpID);
  assert.deepEqual(options.allowCredentials.map(c => c.id), [credential.id]);
  const rows = sql.prepare(`SELECT id, status, summary, nonce, action_hash, approval_audience, approval_credential_id
    FROM challenges`).all();
  assert.deepEqual(rows.map(row => ({ ...row })), [{
    id, status: "pending", summary, nonce: options.challenge, action_hash: digest,
    approval_audience: audience, approval_credential_id: credential.id,
  }]);
});

test("a verified fixture approval issues one token and redeems once", async t => {
  const { sql, request, seedPasskey } = await setup(t);
  seedPasskey();
  const id = "fixture-approval";
  const { challenge, response } = fixture.withVerification;
  const now = Date.now();
  sql.prepare(`INSERT INTO challenges (id, nonce, action_hash, summary, prompt, created_at, expires_at,
    approval_credential_id, approval_audience) VALUES (?, ?, ?, ?, 'passkey', ?, ?, ?, ?)`)
    .run(id, challenge, digest, summary, now, now + 120_000, credential.id, audience);
  const finish = assertion => request("approval/finish", { body: { id, response: assertion } });
  await refused(await finish(response), 403, "passkey_or_approval_refused");
  // userHandle is returned alongside the signed data. Model the staging account with
  // its actual handle, preserving the fixture signature, authenticatorData and clientDataJSON.
  const assertion = structuredClone(response);
  assertion.response.userHandle = userHandle;
  const { token } = await ok(await finish(assertion));
  assert.equal(decodeJwt(token).practice, true);
  const dir = await mkdtemp(join(tmpdir(), "practice-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jwks = join(dir, "jwks.json"), receipt = join(dir, "receipt.jwt");
  await writeFile(jwks, JSON.stringify(await ok(await request(jwksPath, publicGet))));
  await writeFile(receipt, token, { mode: 0o600 });
  const cli = spawnSync(process.execPath, ["scripts/verify-receipt.mjs", receipt, "--jwks", jwks, "--issuer", origin],
    { encoding: "utf8" });
  assert.equal(cli.status, 0);
  assert.equal(JSON.parse(cli.stdout).practice, true);
  assert.equal(typeof token, "string");
  await refused(await finish(assertion), 409, "approval_unavailable");

  const redeem = token => request("redeem", { body: { token } });
  const [header, payload, signature] = token.split(".");
  const tampered = (signature.startsWith("A") ? "B" : "A") + signature.slice(1);
  await refused(await redeem([header, payload, tampered].join(".")), 409, "receipt_refused");
  const clock = t.mock.method(Date, "now", () => decodeJwt(token).exp * 1000);
  await refused(await redeem(token), 409, "receipt_expired");
  await refused(await redeem([header, payload, tampered].join(".")), 409, "receipt_refused");
  clock.mock.restore();
  assert.deepEqual(await ok(await redeem(token)), { simulated: true });
  await refused(await redeem(token), 409, "receipt_refused");
});

test("rejection is final and creates no receipt", async t => {
  const { request, sql, seedPasskey } = await setup(t);
  seedPasskey();
  const { id } = await ok(await request("approval/start", { body: { credentialId: credential.id } }));
  const reject = () => request("approval/reject", { body: { id } });
  assert.deepEqual(await ok(await reject()), { rejected: true });
  assert.equal(sql.prepare("SELECT status FROM challenges WHERE id = ?").get(id).status, "rejected");
  await refused(await reject(), 409, "approval_unavailable");
  await refused(await request("approval/finish", { body: { id } }), 409, "approval_unavailable");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM approval_receipts WHERE challenge_id = ?").get(id).n, 0);
});

test("internal errors keep secrets and stack traces out of the response", async t => {
  const { env, request } = await setup(t);
  env.DB.prepare = () => { throw new Error(env.STAGING_ACCESS_KEY + env.STAGING_SIGNING_JWK); };
  await refused(await request("approval/start"), 503, "staging_unavailable");
});

const payment = { tool: "payments.send", args: { amountMinor: 1234, recipient: "vendor@gateweave.com", currency: "EUR" } };

test("agent key is independent of tester key and Origin", async t => {
  const { env, request, agent } = await setup(t);
  for (const key of [null, "z".repeat(40), env.STAGING_ACCESS_KEY]) {
    await agentUnauthorized(await request("agent/pending", { key }));
  }
  assert.deepEqual(await ok(await agent("pending")), []);
  await refused(await request("proposal", { headerOrigin: null }), 401, "unauthorized");
  await refused(await request("proposal", { key: env.STAGING_AGENT_KEY }), 401, "unauthorized");
  const legacy = env.STAGING_AGENT_KEY;
  assert.deepEqual(await ok(await request("agent/pending", { key: legacy, headerOrigin: null })), []);
  for (const value of [undefined, "short"]) {
    env.STAGING_AGENT_KEY = value;
    await agentUnauthorized(await request("agent/pending", { key: legacy, headerOrigin: null }));
  }
});

const paymentView = {
  title: "Send a payment", risk: "high", facts: [["Amount", "€12.34"], ["Recipient", payment.args.recipient]],
  consequence: "€12.34 will be sent to vendor@gateweave.com. Test only. No money moves.", agentName: "tester", reason: null,
};
const paymentResult = { simulated: true, executed: "simulated", action: "payments.send" };

test("allowlist validates exact payment arguments and constructs the summary", async t => {
  const { request, agent, testerCookie } = await setup(t);
  for (const body of [{ ...payment, tool: "other" }, { args: {} }, ...[
    { extra: true }, { amountMinor: 0 }, { amountMinor: 1.2 }, { amountMinor: 1000001 },
    { amountMinor: "1234" }, { recipient: "invalid" }, { recipient: "a".repeat(250) + "@mail.test" }, { currency: "USD" },
  ].map(patch => ({ ...payment, args: { ...payment.args, ...patch } }))]) {
    await refused(await agent("propose", body), 400, "action_not_allowed");
  }
  const { delivery, ...result } = await ok(await agent("propose", { ...payment, summary: "wrong" }));
  assert.equal(delivery, "none");
  assert.equal(result.summary, "Send €12.34 to vendor@gateweave.com (test only)");
  assert.equal(result.approvalUrl, origin + "/#approve=" + result.id);
  const [pending] = await ok(await agent("pending"));
  assert.deepEqual(pending, { ...payment, ...result, ...paymentView, expiresAt: pending.expiresAt });
  const { agentId: proposer, ...view } = await ok(await request("proposal", { cookie: testerCookie(), key: null, body: { id: result.id } }));
  assert.match(proposer, /^[a-z2-7]{12}$/);
  assert.deepEqual(view, { ...payment, ...paymentView, maxPayment: 10000, firstPayment: true, summary: result.summary,
    expiresAt: pending.expiresAt, status: "pending" });
});

test("pending cap excludes expired proposals and lists newest first", async t => {
  const { sql, agent, queueCalls } = await setup(t);
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push((await ok(await agent("propose", payment))).id);
  await refused(await agent("propose", payment), 409, "too_many_pending");
  assert.deepEqual((await ok(await agent("pending"))).map(p => p.id), ids.reverse());
  sql.prepare("UPDATE staging_proposals SET expires_at = 0 WHERE id = ?").run(ids[0]);
  assert.deepEqual(await ok(await agent("status", { id: ids[0] })), { expiresAt: 0, status: "expired" });
  assert.deepEqual(queueCalls.at(-1), ["remove", ids[0]]);
  await ok(await agent("propose", payment));
});

test("an agent at its pending cap leaves room for another agent", async t => {
  const { sql, request, linkAgent } = await setup(t);
  const propose = key => request("agent/propose", { key, body: payment });
  const first = linkAgent(undefined, newAgent(sql, "first"));
  for (let i = 0; i < 10; i++) await ok(await propose(first.key));
  await refused(await propose(first.key), 409, "too_many_pending");
  await ok(await propose(linkAgent(undefined, newAgent(sql, "second")).key));
});

test("the global pending cap holds across agents and owners", async t => {
  const { sql, request, agent, linkAgent } = await setup(t);
  for (let owner = 0; owner < 5; owner++) {
    const { key } = linkAgent(addApprover(sql, "owner-" + owner), newAgent(sql, String(owner)));
    for (let i = 0; i < 10; i++) await ok(await request("agent/propose", { key, body: payment }));
  }
  const pending = sql.prepare("SELECT id FROM staging_proposals WHERE status = 'pending'").all();
  assert.equal(pending.length, 50);
  await refused(await agent("propose", payment), 409, "too_many_pending");
  sql.prepare("UPDATE staging_proposals SET expires_at = 0 WHERE id = ?").run(pending[0].id);
  await ok(await agent("propose", payment));
});

async function startProposal(t) {
  const context = await setup(t);
  const { seedPasskey, agent, request, testerCookie } = context;
  seedPasskey();
  const cookie = testerCookie();
  const { id } = await ok(await agent("propose", payment));
  const start = () => request("approval/start", { cookie, key: null, body: { proposalId: id, credentialId: credential.id } });
  const challenge = await ok(await start());
  return { ...context, id, challenge, start, cookie };
}

test("only an expired pending challenge can be replaced and rejection publishes no token", async t => {
  const { sql, agent, request, id, challenge, start, publications, queueCalls, queueOwners, cookie } = await startProposal(t);
  await refused(await start(), 409, "approval_unavailable");
  sql.prepare("UPDATE challenges SET expires_at = 0 WHERE id = ?").run(challenge.id);
  const replacement = await ok(await start());
  await refused(await request("approval/reject", { cookie, key: null, body: { id: challenge.id } }), 409, "approval_unavailable");
  // The bearer path without a session cannot decide a proposal's challenge.
  await refused(await request("approval/reject", { body: { id: replacement.id } }), 409, "approval_unavailable");
  await ok(await request("approval/reject", { cookie, key: null, body: { id: replacement.id, decidedBy: "spoof" } }));
  const status = await ok(await agent("status", { id }));
  const decision = sql.prepare("SELECT decided_by, decided_at FROM staging_proposals WHERE id = ?").get(id);
  assert.equal(decision.decided_by, tester);
  assert.ok(decision.decided_at > 0);
  assert.deepEqual(publications.map(p => [p.id, p.state.status]), [[id, "pending"], [id, "rejected"]]);
  assert.deepEqual(queueCalls, [["upsert", { id, ...payment, summary: publications[0].state.summary, expiresAt: status.expiresAt }], ["remove", id]]);
  assert.deepEqual(queueOwners, [tester, tester]);
  assert.deepEqual(status, { status: "rejected", expiresAt: status.expiresAt, rejectReason: null, rejectNote: null });
});

async function approveProposal(t, beforeFinish) {
  const context = await startProposal(t);
  const { challenge } = context;
  beforeFinish?.(context);
  await finishProposal(context, challenge);
  return context;
}

async function finishProposal({ sql, request, testerCookie }, challenge, cookie = testerCookie()) {
  const fixtureAssertion = fixture.withVerification;
  sql.prepare("UPDATE challenges SET nonce = ? WHERE id = ?").run(fixtureAssertion.challenge, challenge.id);
  const assertion = structuredClone(fixtureAssertion.response);
  assertion.response.userHandle = userHandle;
  assert.deepEqual(await ok(await request("approval/finish", { cookie, key: null, body: { id: challenge.id, response: assertion } })),
    { approved: true });
}

test("finish verifies the stored proposal digest", async t => {
  const { agent, id, sql } = await approveProposal(t);
  const decision = sql.prepare("SELECT decided_by, decided_at FROM staging_proposals WHERE id = ?").get(id);
  assert.equal(decision.decided_by, "passkey");
  assert.ok(decision.decided_at > 0);
  const { token } = await ok(await agent("status", { id }));
  assert.equal(JSON.parse(Buffer.from(token.split(".")[1], "base64url")).act, await actionHash(payment.tool, payment.args));
});

test("only one status reader claims the approved token", async t => {
  const { agent, id } = await approveProposal(t);
  const observed = await ok(await agent("status", { id, observeOnly: true }));
  assert.deepEqual(observed, { status: "approved", expiresAt: observed.expiresAt });
  const reads = await Promise.all([1, 2, 3].map(async () => ok(await agent("status", { id }))));
  assert.equal(reads.filter(read => typeof read.token === "string").length, 1);
});

test("redemption binds the executor's amount and consumes the receipt once", async t => {
  const { agent, id, publications, queueCalls } = await approveProposal(t);
  const { token } = await ok(await agent("status", { id }));
  const redeem = args => agent("redeem", { id, token, tool: payment.tool, args });
  await refused(await redeem({ ...payment.args, amountMinor: 1235 }), 409, "receipt_refused");
  assert.deepEqual(await ok(await redeem(payment.args)), paymentResult);
  await refused(await redeem(payment.args), 409, "receipt_refused");
  assert.equal((await ok(await agent("status", { id }))).status, "redeemed");
  assert.deepEqual(publications.map(p => [p.id, p.state.status]), [[id, "pending"], [id, "approved"], [id, "redeemed"]]);
  assert.deepEqual(queueCalls.slice(1), [["remove", id], ["remove", id]]);
  for (const { state } of publications) assert.deepEqual(Object.keys(state).sort(), ["expiresAt", "status", "summary", "updatedAt"]);
});

test("a failed live publish preserves successful linked finish and token claim", async t => {
  const { id, agent } = await approveProposal(t, ({ env }) => {
    const get = env.ApprovalLive.get;
    env.ApprovalLive.get = id => ({ ...get(id), publish() { throw Error("unavailable"); } });
  });
  assert.equal(typeof (await ok(await agent("status", { id }))).token, "string");
});

test("socket rejects query strings before forwarding", async t => {
  const { env, agent } = await setup(t);
  const { id } = await ok(await agent("propose", payment));
  const url = origin + "/agents/approval-live/" + id;
  for (const [query, headers] of [
    ["?key=" + env.STAGING_AGENT_KEY, {}],
    ["?unrelated=1", { Authorization: "Bearer " + env.STAGING_AGENT_KEY }],
    ["?", { Authorization: "Bearer " + env.STAGING_AGENT_KEY }],
  ]) {
    const response = await staging.fetch(new Request(url + query, { headers: { Upgrade: "websocket", ...headers } }), env);
    await refused(response, 400, "invalid_request");
  }
});

test("socket requires the agent key and an existing proposal", async t => {
  const { env, agent, agentKey } = await setup(t);
  const { id } = await ok(await agent("propose", payment));
  const connect = (name, key, upgrade = true) => staging.fetch(new Request(
    origin + "/agents/approval-live/" + name,
    { headers: { ...(upgrade && { Upgrade: "websocket" }), ...(key && { Authorization: "Bearer " + key }) } }), env);
  for (const key of [undefined, "x".repeat(40)]) await refused(await connect(id, key), 401, "unauthorized");
  await refused(await connect("missing", agentKey()), 404, "unavailable");
  await refused(await connect(id, agentKey(), false), 404, "not_found");
  await refused(await connect(id + "/extra", agentKey()), 404, "not_found");
  // The shared legacy key is neither the creator nor linked to the owner.
  await refused(await connect(id, env.STAGING_AGENT_KEY), 404, "unavailable");
  assert.equal(await (await connect(id, agentKey())).text(), "connected");
});

const initial = { status: "pending", summary: "test", expiresAt: 1234, updatedAt: 1000 };

test("public state contains only the status, summary and timestamps", () => {
  const live = new ApprovalLive();
  live.publish({ ...initial, token: "private", args: {}, digest: "private" });
  assert.deepEqual(live.state, initial);
});

test("live state accepts only forward proposal transitions", () => {
  const transitions = { pending: ["approved", "rejected", "expired"], approved: ["redeemed", "expired"],
    redeemed: [], expired: [], rejected: [] };
  for (const [from, allowed] of Object.entries(transitions)) {
    for (const status of Object.keys(transitions)) {
      const live = new ApprovalLive();
      live.state = { ...initial, status: from };
      const previous = live.state;
      const next = { ...initial, status, updatedAt: 1100 };
      live.publish(next);
      assert.deepEqual(live.state, allowed.includes(status) ? next : previous, from + " to " + status);
    }
  }
});

test("connections are readonly and only pending proposals expire at the alarm", async () => {
  const live = new ApprovalLive();
  assert.equal(live.shouldConnectionBeReadonly(), true);
  assert.throws(() => live.validateStateChange(initial, {}));
  live.publish(initial);
  await live.expireAt(initial.expiresAt);
  assert.ok(live.alarm.at.getTime() >= initial.expiresAt);
  live[live.alarm.method]();
  assert.equal(live.state.status, "expired");
  live.state = { ...initial, status: "approved" };
  live.expire();
  assert.equal(live.state.status, "approved");
});

test("approver state exposes only validated payment details and queue metadata", async () => {
  const queue = new Approver();
  queue.state = queue.initialState;
  const item = { ...payment, id: "a", summary: "Review", expiresAt: Date.now() + 30000 };
  await queue.upsert({ ...item, token: "private", digest: "private", receipt: {}, args_json: "raw",
    args: { ...payment.args, extra: "private" } });
  for (const patch of [{ tool: "other" }, { args: null }, ...[
    { amountMinor: 0 }, { amountMinor: 1.5 }, { amountMinor: 2 ** 53 }, { currency: "USD" },
    { recipient: null }, { recipient: "x".repeat(255) },
  ].map(args => ({ args: { ...payment.args, ...args } }))]) {
    await queue.upsert({ ...item, id: "invalid", ...patch });
  }
  assert.deepEqual(queue.state, { pending: [item], updatedAt: queue.state.updatedAt });
  assert.equal(queue.shouldConnectionBeReadonly(), true);
  assert.throws(() => queue.validateStateChange(queue.state, {}));
});

test("approver restores existing proposals, orders and caps updates, removes and prunes at expiry", async t => {
  const { env, agent, sql } = await setup(t);
  const { id } = await ok(await agent("propose", payment));
  // Another approver's queue object restores nothing of the tester's.
  const foreign = new Approver();
  foreign.env = env;
  foreign.name = addApprover(sql, "other");
  await foreign.onStart();
  assert.deepEqual(foreign.state.pending, []);
  const queue = new Approver();
  queue.env = env;
  queue.name = tester;
  await queue.onStart();
  assert.deepEqual(queue.state.pending, [{ id, ...payment, summary: "Send €12.34 to vendor@gateweave.com (test only)",
    expiresAt: queue.state.pending[0].expiresAt }]);
  await queue.remove(id);
  const now = Date.now() + 30000;
  for (let i = 50; i >= 0; i--) await queue.upsert({ ...payment, id: String(i), summary: "test", expiresAt: now + i });
  assert.equal(queue.state.pending.length, 50);
  assert.deepEqual(queue.state.pending.map(p => p.expiresAt), Array.from({ length: 50 }, (_, i) => now + i));
  await queue.upsert({ ...payment, id: "0", summary: "updated", expiresAt: now });
  assert.equal(queue.state.pending[0].summary, "updated");
  assert.equal(queue.alarm.method, "prune");
  assert.equal(+queue.alarm.at, Math.ceil(now / 1000) * 1000);
  await queue.remove("5");
  await queue.prune(now + 3);
  assert.deepEqual(queue.state.pending.slice(0, 2).map(p => p.id), ["4", "6"]);
});

test("approver socket requires a linked agent key and opens only that approver's queue", async t => {
  const { env, sql, agentKey, linkAgent } = await setup(t);
  const reached = [];
  const get = env.Approver.get;
  env.Approver.get = name => { reached.push(name); return get(name); };
  const connect = (path, key) => staging.fetch(new Request(origin + "/agents/approver/" + path,
    { headers: { Upgrade: "websocket", ...(key && { Authorization: "Bearer " + key }) } }), env);
  for (const key of [undefined, env.STAGING_ACCESS_KEY]) await refused(await connect("staging", key), 401, "unauthorized");
  for (const path of ["staging?", "staging?q=1"]) await refused(await connect(path, agentKey()), 400, "invalid_request");
  const other = linkAgent(addApprover(sql, "other"), newAgent(sql, "companion"));
  // Another approver's queue, an unlinked approver-role agent and the shared legacy key are all refused.
  await refused(await connect("other", agentKey()), 404, "not_found");
  await refused(await connect("staging", newAgent(sql, "companion").key), 404, "not_found");
  await refused(await connect("staging", env.STAGING_AGENT_KEY), 404, "not_found");
  assert.deepEqual(reached, []);
  assert.equal(await (await connect("staging", agentKey())).text(), "connected");
  assert.equal(await (await connect(tester, agentKey())).text(), "connected");
  assert.equal(await (await connect("staging", other.key)).text(), "connected");
  assert.deepEqual(reached, [tester, tester, "other"]);
});

test("a failed approver update preserves propose and live publication", async t => {
  const { env, agent, publications } = await setup(t);
  env.Approver.get = () => { throw Error("unavailable"); };
  const { id } = await ok(await agent("propose", payment));
  assert.equal(publications[0].id, id);
});

async function vapidKey() {
  const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return crypto.subtle.exportKey("jwk", privateKey);
}

test("push subscription requires a signed-in approver and an allowed push host", async t => {
  const { env, request, testerCookie, sql } = await setup(t);
  const endpoint = "https://fcm.googleapis.com/test";
  const subscribe = options => request("push/subscribe", { body: { endpoint }, ...options });
  await refused(await subscribe(), 503, "push_unavailable");
  await refused(await request("push/key", { method: "GET", key: null }), 503, "push_unavailable");
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  for (const opts of [{ key: null }, { headerOrigin: null }, { key: env.STAGING_AGENT_KEY }]) {
    await refused(await subscribe(opts), 401, "unauthorized");
    await refused(await request("push/unsubscribe", { body: { endpoint }, ...opts }), 401, "unauthorized");
  }
  // The bearer key alone cannot register a device: an ownerless endpoint would belong to no one.
  await refused(await subscribe(), 401, "unauthorized");
  const cookie = testerCookie();
  for (const url of ["http://fcm.googleapis.com/path", "https://unlisted.test/a", "https://notify.windows.com/a",
    "https://fcm.googleapis.com.unlisted.test/a", "https://fcm.googleapis.com@unlisted.test/a"]) {
    await refused(await subscribe({ cookie, key: null, body: { endpoint: url } }), 400, "invalid_endpoint");
  }
  for (const host of ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com", "a.notify.windows.com"]) {
    await ok(await subscribe({ cookie, key: null, body: { endpoint: "https://" + host + "/a" } }));
  }
  assert.deepEqual(sql.prepare("SELECT DISTINCT approver_id FROM staging_push_subscriptions").all().map(r => r.approver_id), [tester]);
});

test("pending/latest returns the owner's newest unexpired pending proposal and needs a session", async t => {
  const { request, agent, testerCookie } = await setup(t);
  const cookie = testerCookie();
  assert.deepEqual(await ok(await request("pending/latest", { cookie, key: null, body: {} })), { id: null });
  const older = await ok(await agent("propose", payment));
  const newer = await ok(await agent("propose", payment));
  assert.notEqual(older.id, newer.id);
  assert.deepEqual(await ok(await request("pending/latest", { cookie, key: null, body: {} })), { id: newer.id });
  // The bearer key alone names no approver, so it sees nothing.
  assert.deepEqual(await ok(await request("pending/latest", { body: {} })), { id: null });
  const refusedResponse = await request("pending/latest", { key: null, body: {} });
  assert.equal(refusedResponse.status, 401);
});

test("push subscriptions evict an approver's oldest at ten without touching another approver's", async t => {
  const { env, request, sql, testerCookie } = await setup(t);
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  addApprover(sql, "other");
  const others = Array.from({ length: 10 }, (_, i) => "https://fcm.googleapis.com/other-" + i);
  for (const endpoint of others) {
    sql.prepare("INSERT INTO staging_push_subscriptions (endpoint, created_at, approver_id) VALUES (?, 0, 'other')").run(endpoint);
  }
  const cookie = testerCookie();
  const endpoints = Array.from({ length: 11 }, (_, i) => "https://fcm.googleapis.com/" + i);
  for (const endpoint of endpoints) await ok(await request("push/subscribe", { cookie, key: null, body: { endpoint } }));
  const rows = approver => sql.prepare("SELECT endpoint FROM staging_push_subscriptions WHERE approver_id = ? ORDER BY rowid")
    .all(approver).map(r => r.endpoint);
  assert.deepEqual(rows(tester), endpoints.slice(1));
  assert.deepEqual(rows("other"), others);
  await ok(await request("push/unsubscribe", { cookie, key: null, body: { endpoint: endpoints[1] } }));
  assert.deepEqual(rows(tester), endpoints.slice(2));
});

test("re-subscribing another approver's endpoint moves it and drops that approver's keys", async t => {
  const { env, request, sql, testerCookie } = await setup(t);
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  addApprover(sql, "other");
  const endpoint = "https://web.push.apple.com/shared";
  sql.prepare("INSERT INTO staging_push_subscriptions (endpoint, created_at, approver_id, keys_json) VALUES (?, 0, 'other', '{}')").run(endpoint);
  await ok(await request("push/subscribe", { cookie: testerCookie(), key: null, body: { endpoint } }));
  assert.deepEqual({ ...sql.prepare("SELECT approver_id, keys_json FROM staging_push_subscriptions").get() },
    { approver_id: tester, keys_json: null });
});

test("subscribe removes revoked subscriptions before trimming ten active endpoints", async t => {
  const { env, request, sql, signin } = await account(t);
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  const { response } = await signin();
  await ok(response);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const { approver_id } = sql.prepare("SELECT approver_id FROM staging_sessions").get();
  const endpoints = Array.from({ length: 10 }, (_, i) => "https://fcm.googleapis.com/" + i);
  const insert = sql.prepare("INSERT INTO staging_push_subscriptions(endpoint, created_at, approver_id) VALUES (?, ?, ?)");
  for (const endpoint of endpoints.slice(0, 9)) insert.run(endpoint, 1, approver_id);
  sql.exec("INSERT INTO staging_approvers(id, name, created_at, revoked_at) VALUES ('revoked', 'Revoked', 1, 3)");
  for (const suffix of ["a", "b"]) insert.run("https://fcm.googleapis.com/" + suffix, 2, "revoked");

  await ok(await request("push/subscribe", { cookie, key: null, body: { endpoint: endpoints[9] } }));
  const rows = sql.prepare("SELECT endpoint, approver_id FROM staging_push_subscriptions ORDER BY endpoint").all();
  assert.deepEqual(rows.map(row => [row.endpoint, row.approver_id]), endpoints.map(endpoint => [endpoint, approver_id]));
});

test("VAPID signature verifies against the public key served without auth", async t => {
  const { request, env } = await setup(t);
  const jwk = await vapidKey();
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(jwk);
  const { publicKey } = await ok(await request("push/key", { method: "GET", key: null, headerOrigin: null }));
  const { vapidHeaders } = await import("../dist/worker/push.mjs");
  const now = Date.now();
  const subject = "https://pulse-staging.gateweave.com";
  const { Authorization } = await vapidHeaders("https://web.push.apple.com/abc", jwk, subject, now);
  const [, header, payload, signature, k] = Authorization.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(\S+)$/);
  assert.equal(k, publicKey);
  const raw = Buffer.from(k, "base64url");
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 4);
  const key = await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const sig = Buffer.from(signature, "base64url");
  assert.equal(sig.length, 64);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, Buffer.from(header + "." + payload)));
  const decode = value => JSON.parse(Buffer.from(value, "base64url"));
  assert.equal(decode(header).alg, "ES256");
  const claims = decode(payload);
  assert.equal(claims.aud, "https://web.push.apple.com");
  assert.equal(claims.sub, subject);
  assert.ok(claims.exp > now / 1000 && claims.exp <= now / 1000 + 86400);
});

test("propose sends empty pushes only to the owner's endpoints and removes legacy and gone endpoints", async t => {
  const { agent, env, sql, background, linkAgent } = await setup(t);
  linkAgent();
  const statuses = [201, 404, 410, 429, 500, 503];
  const endpoints = statuses.map(status => "https://web.push.apple.com/" + status);
  sql.exec(`INSERT INTO staging_approvers (id, name, created_at, revoked_at)
    VALUES ('active', 'Active', 1, NULL), ('revoked', 'Revoked', 1, 2)`);
  const subscribe = sql.prepare("INSERT INTO staging_push_subscriptions (endpoint, created_at, approver_id) VALUES (?, 1, ?)");
  for (const endpoint of endpoints) subscribe.run(endpoint, tester);
  // Another active approver's device never receives the tester's proposal.
  const other = "https://web.push.apple.com/other-profile";
  subscribe.run(other, "active");
  const revoked = "https://web.push.apple.com/revoked";
  subscribe.run(revoked, "revoked");
  subscribe.run("https://web.push.apple.com/legacy", null);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    calls.push({ endpoint, options });
    if (endpoint.endsWith("/503")) throw Error("push service unavailable");
    return new Response(null, { status: Number(new URL(endpoint).pathname.slice(1)) });
  });
  assert.equal((await ok(await agent("propose", payment))).delivery, "none");
  assert.deepEqual(calls, []);
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  assert.equal((await ok(await agent("propose", payment))).delivery, "push");
  assert.equal(background.length, 1);
  await Promise.all(background);
  // One attempt per endpoint: failures are not retried.
  assert.deepEqual(calls.map(c => c.endpoint).sort(), endpoints);
  for (const { options } of calls) {
    assert.equal(options.method, "POST");
    assert.equal(options.body, undefined);
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers.TTL, "300");
    assert.equal(options.headers["Content-Length"], "0");
    assert.match(options.headers.Authorization, /^vapid t=/);
  }
  assert.deepEqual(sql.prepare("SELECT endpoint FROM staging_push_subscriptions ORDER BY endpoint").all().map(r => r.endpoint),
    [endpoints[0], endpoints[3], endpoints[4], endpoints[5], other, revoked]);
});

test("two simultaneous approvals send encrypted, distinct request IDs to a registered device", async t => {
  const { signin, request, agent, env, background } = await account(t);
  const { response } = await signin();
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const endpoint = "https://web.push.apple.com/encrypted";
  const device = createECDH("prime256v1");
  const devicePublic = device.generateKeys();
  const auth = randomBytes(16);
  const keys = { p256dh: devicePublic.toString("base64url"), auth: auth.toString("base64url") };
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  await refused(await request("push/subscribe", { cookie, body: { endpoint, keys: { ...keys, auth: "invalid" } } }), 400, "invalid_push_keys");
  await ok(await request("push/subscribe", { cookie, body: { endpoint, keys } }));
  await ok(await request("push/subscribe", { cookie, body: { endpoint } }));
  const sent = [];
  t.mock.method(globalThis, "fetch", async (destination, options) => {
    assert.equal(destination, endpoint);
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers["Content-Encoding"], "aes128gcm");
    sent.push(Buffer.from(options.body));
    return new Response(null, { status: 201 });
  });
  const first = await ok(await agent("propose", payment));
  const second = await ok(await agent("propose", payment));
  await Promise.all(background);
  assert.equal(sent.length, 2);
  const decoded = sent.reverse().map(record => {
    assert.equal(record.includes(Buffer.from(first.id)), false);
    assert.equal(record.includes(Buffer.from(second.id)), false);
    const salt = record.subarray(0, 16);
    const serverPublic = record.subarray(21, 21 + record[20]);
    const info = Buffer.concat([Buffer.from("WebPush: info\0"), devicePublic, serverPublic]);
    const material = hkdfSync("sha256", device.computeSecret(serverPublic), auth, info, 32);
    const key = Buffer.from(hkdfSync("sha256", material, salt, "Content-Encoding: aes128gcm\0", 16));
    const nonce = Buffer.from(hkdfSync("sha256", material, salt, "Content-Encoding: nonce\0", 12));
    const decipher = createDecipheriv("aes-128-gcm", key, nonce);
    decipher.setAuthTag(record.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(record.subarray(21 + record[20], -16)), decipher.final()]);
    const end = plaintext.lastIndexOf(2);
    assert.ok(end > 0);
    return JSON.parse(plaintext.subarray(0, end).toString("utf8"));
  });
  assert.deepEqual(decoded.map(value => value.id).sort(), [first.id, second.id].sort());
  for (const value of decoded) assert.deepEqual(value, { type: "approval-waiting", id: value.id });
});

test("Worker fetches never ask for redirect: error, which the Workers runtime rejects", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const dir = new URL("../worker/", import.meta.url);
  const files = (await readdir(dir)).filter(name => /\.m?ts$/.test(name));
  assert.ok(files.includes("push.mts"));
  for (const name of files) {
    const source = await readFile(new URL(name, dir), "utf8");
    assert.doesNotMatch(source, /["']?redirect["']?\s*:\s*["'`]error["'`]/, name);
  }
});

test("push failure preserves the propose response", async t => {
  const { agent, env, sql, background } = await setup(t);
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  sql.exec("DROP TABLE staging_push_subscriptions");
  const proposal = await ok(await agent("propose", payment));
  assert.ok(proposal.id);
  await Promise.all(background);
});

function newAgent(sql, name) {
  const id = Array.from(randomBytes(12), b => "abcdefghijklmnopqrstuvwxyz234567"[b & 31]).join("");
  const key = `pgk_${id}_${randomBytes(32).toString("base64url")}`;
  sql.prepare("INSERT INTO staging_agents (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)")
    .run(id, name, createHash("sha256").update(key).digest("hex"), Date.now());
  return { key, id };
}

test("revoked agent keys return 401", async t => {
  const { sql, request } = await setup(t);
  const { key, id } = newAgent(sql, "executor");
  await ok(await request("agent/pending", { key }));
  const wrong = key.slice(0, -2) + (key.at(-2) === "a" ? "b" : "a") + key.at(-1);
  await agentUnauthorized(await request("agent/pending", { key: wrong }));
  sql.prepare("UPDATE staging_agents SET revoked_at = 0 WHERE id = ?").run(id);
  await agentUnauthorized(await request("agent/pending", { key }));
});

for (const [Room, path] of [[ApprovalLive, "approval-live"], [Approver, "approver"]]) {
  test(path + " closes revoked sockets before sending the next state", async t => {
    const { sql, env, agent, linkAgent } = await setup(t);
    const { id } = await ok(await agent("propose", payment));
    // The shared legacy key can watch only a proposal it created before owners existed. It has no queue.
    const legacy = Room === ApprovalLive;
    if (legacy) sql.prepare("UPDATE staging_proposals SET agent_id = NULL WHERE id = ?").run(id);
    const name = Room === ApprovalLive ? id : "staging";
    const room = new Room();
    room.env = env;
    room.state = room.initialState;
    const tasks = [];
    room.ctx = { blockConcurrencyWhile: fn => fn(), waitUntil: task => tasks.push(task) };
    const sockets = [];
    room.getConnections = () => sockets;
    env[Room.name].get = () => ({
      fetch(request) {
        const socket = { id: String(sockets.length), messages: [], readyState: WebSocket.OPEN,
          send(message) { this.messages.push(JSON.parse(message)); },
          close(code) { this.closed = code; this.readyState = WebSocket.CLOSED; } };
        socket.tags = [socket.id, ...room.getConnectionTags(socket, { request })];
        sockets.push(socket);
        return new Response();
      },
    });
    const revoked = linkAgent(undefined, newAgent(sql, "companion"));
    const third = legacy ? { key: env.STAGING_AGENT_KEY } : linkAgent(undefined, newAgent(sql, "companion"));
    for (const { key } of [revoked, linkAgent(undefined, newAgent(sql, "companion")), third]) {
      const response = await staging.fetch(new Request(origin + "/agents/" + path + "/" + name, {
        headers: { Upgrade: "websocket", Authorization: "Bearer " + key, "x-pulsegate-agent-id": "legacy" },
      }), env);
      assert.equal(response.status, 200);
    }
    sql.prepare("UPDATE staging_agents SET revoked_at = ? WHERE id = ?").run(Date.now(), revoked.id);
    if (legacy) env.STAGING_AGENT_KEY = randomBytes(32).toString("hex");
    else sql.prepare("UPDATE staging_agents SET revoked_at = ? WHERE id = ?").run(Date.now(), third.id);
    // A socket restored from before identity tagging must also reconnect.
    sockets.push({ ...sockets[0], id: "old", tags: ["old"], messages: [] });
    if (Room === ApprovalLive) room.publish(initial);
    else await room.upsert({ ...payment, id, summary: "Review payment", expiresAt: Date.now() + 60000 });
    await Promise.all(tasks);
    assert.deepEqual(sockets.map(s => s.messages.length), [0, 1, 0, 0]);
    assert.deepEqual(sockets.map(s => s.closed), [1008, undefined, 1008, 1008]);
  });

  test(path + " closes sockets instead of sending when the key check fails", async t => {
    const { sql, env, agent, linkAgent } = await setup(t);
    const { id } = await ok(await agent("propose", payment));
    const name = Room === ApprovalLive ? id : "staging";
    const room = new Room();
    room.env = env;
    room.state = room.initialState;
    const tasks = [];
    room.ctx = { blockConcurrencyWhile: fn => fn(), waitUntil: task => tasks.push(task) };
    const sockets = [];
    room.getConnections = () => sockets;
    env[Room.name].get = () => ({
      fetch(request) {
        const socket = { id: String(sockets.length), messages: [], readyState: WebSocket.OPEN,
          send(message) { this.messages.push(JSON.parse(message)); },
          close(code) { this.closed = code; this.readyState = WebSocket.CLOSED; } };
        socket.tags = [socket.id, ...room.getConnectionTags(socket, { request })];
        sockets.push(socket);
        return new Response();
      },
    });
    const response = await staging.fetch(new Request(origin + "/agents/" + path + "/" + name, {
      headers: { Upgrade: "websocket", Authorization: "Bearer " + linkAgent(undefined, newAgent(sql, "companion")).key },
    }), env);
    assert.equal(response.status, 200);
    room.env = { ...env, DB: { prepare: () => ({ bind: () => ({ all: async () => { throw new Error("D1 unavailable"); } }) }) } };
    if (Room === ApprovalLive) room.publish(initial);
    else await room.upsert({ ...payment, id, summary: "Review payment", expiresAt: Date.now() + 60000 });
    await Promise.all(tasks);
    assert.deepEqual(sockets.map(s => s.messages.length), [0]);
    assert.deepEqual(sockets.map(s => s.closed), [1011]);
  });

  test(path + " closes sockets when the key check hangs", async t => {
    const { sql, env, agent, linkAgent } = await setup(t);
    const { id } = await ok(await agent("propose", payment));
    const name = Room === ApprovalLive ? id : "staging";
    const room = new Room();
    room.env = env;
    room.state = room.initialState;
    room.keyCheckTimeoutMs = 20;
    const tasks = [];
    room.ctx = { blockConcurrencyWhile: fn => fn(), waitUntil: task => tasks.push(task) };
    const sockets = [];
    room.getConnections = () => sockets;
    env[Room.name].get = () => ({
      fetch(request) {
        const socket = { id: String(sockets.length), messages: [], readyState: WebSocket.OPEN,
          send(message) { this.messages.push(JSON.parse(message)); },
          close(code) { this.closed = code; this.readyState = WebSocket.CLOSED; } };
        socket.tags = [socket.id, ...room.getConnectionTags(socket, { request })];
        sockets.push(socket);
        return new Response();
      },
    });
    const response = await staging.fetch(new Request(origin + "/agents/" + path + "/" + name, {
      headers: { Upgrade: "websocket", Authorization: "Bearer " + linkAgent(undefined, newAgent(sql, "companion")).key },
    }), env);
    assert.equal(response.status, 200);
    room.env = { ...env, DB: { prepare: () => ({ bind: () => ({ all: () => new Promise(() => {}) }) }) } };
    if (Room === ApprovalLive) room.publish(initial);
    else await room.upsert({ ...payment, id, summary: "Review payment", expiresAt: Date.now() + 60000 });
    await Promise.all(tasks);
    assert.deepEqual(sockets.map(s => s.messages.length), [0]);
    assert.deepEqual(sockets.map(s => s.closed), [1011]);
  });
}

test("only agents linked to the owner observe a proposal, and only its creator claims or redeems", async t => {
  const context = await setup(t);
  const { sql, env, request, seedPasskey, linkAgent } = context;
  const owner = linkAgent(undefined, newAgent(sql, "executor"));
  const other = newAgent(sql, "Companion");
  const companion = linkAgent(undefined, newAgent(sql, "companion"));
  // An approver-role agent linked to another approver, and one linked to no one, see nothing.
  const foreign = linkAgent(addApprover(sql, "other"), newAgent(sql, "companion"));
  const unlinked = newAgent(sql, "companion");
  const post = (key, route, body) => request("agent/" + route, { key, body });
  const connect = (key, route) => staging.fetch(new Request(origin + "/agents/" + route,
    { headers: { Upgrade: "websocket", Authorization: "Bearer " + key } }), env);
  const { delivery, ...proposal } = await ok(await post(owner.key, "propose", payment));
  assert.equal(delivery, "none");
  const { id, expiresAt } = proposal;
  assert.equal((await ok(await post(owner.key, "pending")))[0].id, id);
  const strangers = [other.key, foreign.key, unlinked.key, env.STAGING_AGENT_KEY];
  for (const key of strangers) {
    assert.deepEqual(await ok(await post(key, "pending")), []);
    await refused(await connect(key, "approval-live/" + id), 404, "unavailable");
    await refused(await post(key, "status", { id, observeOnly: true }), 404, "unavailable");
  }
  for (const key of [other.key, unlinked.key, env.STAGING_AGENT_KEY]) {
    await refused(await connect(key, "approver/staging"), 404, "not_found");
  }
  const approvers = [companion.key];
  for (const key of approvers) {
    assert.equal(await (await connect(key, "approver/staging")).text(), "connected");
    assert.equal(await (await connect(key, "approval-live/" + id)).text(), "connected");
    await refused(await connect(key, "approval-live/missing"), 404, "unavailable");
    assert.deepEqual(await ok(await post(key, "pending")), [{ ...proposal, ...payment, ...paymentView, agentName: "executor", approverName: "Tester" }]);
    assert.deepEqual(await ok(await post(key, "status", { id, observeOnly: true })), { status: "pending", expiresAt, approverName: "Tester" });
  }
  assert.equal(await (await connect(owner.key, "approval-live/" + id)).text(), "connected");
  seedPasskey();
  await finishProposal(context, await ok(await request("approval/start",
    { cookie: context.testerCookie(), key: null, body: { proposalId: id, credentialId: credential.id } })));
  for (const target of [id, "missing"]) {
    for (const observeOnly of [true, false]) {
      for (const key of strangers) await refused(await post(key, "status", { id: target, observeOnly }), 404, "unavailable");
    }
  }
  for (const key of approvers) {
    assert.deepEqual(await ok(await post(key, "status", { id, observeOnly: true })), { status: "approved", expiresAt, approverName: "Tester" });
    for (const target of [id, "missing"]) {
      await refused(await post(key, "status", { id: target }), 404, "unavailable");
    }
  }
  const { token } = await ok(await post(owner.key, "status", { id }));
  for (const target of [id, "missing"]) {
    for (const key of [...strangers, ...approvers]) {
      await refused(await post(key, "redeem", { ...payment, id: target, token, observeOnly: true }), 404, "unavailable");
    }
  }
  assert.deepEqual(await ok(await post(owner.key, "redeem", { ...payment, id, token })), paymentResult);
});

test("NULL proposal creators belong to legacy", async t => {
  const { sql, request, env, id } = await approveProposal(t);
  sql.prepare("UPDATE staging_proposals SET agent_id = NULL WHERE id = ?").run(id);
  await refused(await request("agent/status", { body: { id }, key: newAgent(sql, "other").key }), 404, "unavailable");
  const legacy = (route, body) => request("agent/" + route, { body, key: env.STAGING_AGENT_KEY, headerOrigin: null });
  const { token } = await ok(await legacy("status", { id }));
  assert.deepEqual(await ok(await legacy("redeem", { ...payment, token, id })), paymentResult);
});

function mcp(env, key, path = "/mcp") {
  let sequence = 0;
  async function post(method, params) {
    return staging.fetch(new Request(origin + path, {
      method: "POST", headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-11-25", ...(key && { Authorization: "Bearer " + key }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params }),
    }), env, {});
  }
  async function rpc(method, params) {
    const response = await post(method, params);
    assert.equal(response.status, 200);
    const text = await response.text();
    const message = JSON.parse(text.startsWith("{") ? text : text.match(/^data: (.+)$/m)[1]);
    assert.equal(message.error, undefined);
    return message.result;
  }
  return { post, rpc, tool: (name, args) => rpc("tools/call", { name, arguments: args }) };
}

test("the MCP server is an exact direct dependency in both manifests", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  // bun.lock is JSON with trailing commas.
  const lockText = readFileSync(new URL("../bun.lock", import.meta.url), "utf8");
  const lock = JSON.parse(lockText.replace(/,(\s*[}\]])/g, "$1"));
  const name = "@modelcontextprotocol/server";
  const version = lock.packages[name][0].slice(name.length + 1);
  assert.equal(manifest.dependencies[name], version);
  assert.equal(lock.workspaces[""].dependencies[name], version);
});

test("MCP caps streamed bodies at 16 KiB regardless of Content-Length", async t => {
  const { env } = await setup(t);
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }).padEnd(16384);
  for (const [extra, length] of [["", null], [" ", null], [" ", "1"]]) {
    const response = await staging.fetch(new Request(origin + "/mcp", {
      method: "POST", duplex: "half",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json",
        Authorization: "Bearer " + env.STAGING_AGENT_KEY, ...(length && { "Content-Length": length }) },
      body: new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        if (extra) controller.enqueue(new TextEncoder().encode(extra));
        controller.close();
      } }),
    }), env, {});
    if (extra) await refused(response, 413, "request_too_large");
    else assert.equal(response.status, 200);
  }
});

async function agentUnauthorized(response) {
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("WWW-Authenticate"), "Bearer");
  assert.deepEqual(await response.json(), {
    error: "unauthorized",
    detail: "Send Authorization: Bearer <agent key>. Keys are issued per agent by the operator.",
  });
}

test("agent authentication guidance is limited to agent API and MCP requests", async t => {
  const { request } = await setup(t);
  for (const route of ["agent/propose", "agent/status", "agent/redeem", "/mcp"]) {
    for (const key of [null, "invalid"]) await agentUnauthorized(await request(route, { key }));
  }
  for (const route of ["approval/start", "session/end"]) {
    const response = await request(route, { key: null });
    assert.equal(response.headers.has("WWW-Authenticate"), false);
    await refused(response, 401, "unauthorized");
  }
});

test("proposal errors explain catalog rules without reflecting input over HTTP and MCP", async t => {
  const { agent, env } = await setup(t);
  const client = mcp(env, env.STAGING_AGENT_KEY);
  const invalid = patch => ({ ...payment, args: { ...payment.args, ...patch } });
  for (const [body, detail] of [
    [{ ...payment, tool: "secret" }, "unknown action"],
    [invalid({ recipient: "secret" }), "recipient must be an email address"],
    [invalid({ amountMinor: 1000001 }), "amountMinor must be an integer from 1 to 1000000"],
    [invalid({ currency: "secret" }), "currency must be EUR"],
    [invalid({ secret: "extra" }), "unexpected action arguments"],
    [{ ...payment, reason: "secret\n" }, "reason must be 1 to 200 characters without control characters"],
  ]) {
    const expected = { error: "action_not_allowed", detail };
    const response = await agent("propose", body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), expected);
    const result = await client.tool("request_human_approval", { action: body.tool, args: body.args, reason: body.reason });
    assert.deepEqual(result.structuredContent, expected);
    assert.equal(result.content[0].text, "action_not_allowed: " + detail);
    assert.equal(result.isError, true);
  }
  const result = await client.tool("request_payment_approval", { amountMinor: 1234, recipient: "secret" });
  assert.equal(result.content[0].text, "action_not_allowed: recipient must be an email address");
});

test("MCP status peeks leave approved receipts unclaimed and respect ownership", async t => {
  const context = await setup(t);
  const { sql, env, request, seedPasskey, linkAgent, testerCookie } = context;
  const owner = mcp(env, linkAgent(undefined, newAgent(sql, "owner")).key);
  const other = mcp(env, newAgent(sql, "other").key);
  const { id, expiresAt } = (await owner.tool("request_human_approval", { action: payment.tool, args: payment.args })).structuredContent;
  const peek = client => client.tool("get_approval_status", { id, claim: false });
  assert.deepEqual((await peek(owner)).structuredContent, { status: "pending", expiresAt });
  seedPasskey();
  await finishProposal(context, await ok(await request("approval/start",
    { cookie: testerCookie(), key: null, body: { proposalId: id, credentialId: credential.id } })));
  assert.deepEqual(await peek(other), { isError: true, content: [{ type: "text", text: "unavailable" }] });
  assert.deepEqual((await peek(owner)).structuredContent, { status: "approved", expiresAt });
  assert.equal(sql.prepare("SELECT token_taken_at FROM staging_proposals WHERE id = ?").get(id).token_taken_at, null);
  assert.equal(typeof (await owner.tool("get_approval_status", { id })).structuredContent.receipt, "string");
  assert.deepEqual((await owner.tool("get_approval_status", { id, claim: true })).structuredContent, { status: "approved" });
});

test("requireHuman bypasses a matching rule on HTTP and both MCP proposal tools", async t => {
  const { policy, agent, propose, env, agentKey } = await policyAccount(t);
  await ok(await policy(limits));
  const client = mcp(env, agentKey());
  const { amountMinor, recipient } = payment.args;
  const forced = [
    await propose({ ...payment, requireHuman: true }),
    (await client.tool("request_payment_approval", { amountMinor, recipient, requireHuman: true })).structuredContent,
    (await client.tool("request_human_approval", { action: payment.tool, args: payment.args, requireHuman: true })).structuredContent,
  ];
  for (const { id, digest } of forced) {
    assert.equal((await ok(await agent("status", { id }))).status, "pending");
    assert.equal(digest, await actionHash(payment.tool, payment.args));
  }
  assert.equal((await ok(await policy()))[0].usedMinor, 0);
  const invalid = await agent("propose", { ...payment, requireHuman: "true" });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, "action_not_allowed");
  assert.equal((await propose()).autoApproved, true);
});

test("MCP advertises five tools and no resources", async t => {
  const { env } = await setup(t);
  await agentUnauthorized(await mcp(env).post("tools/list", {}));
  const client = mcp(env, env.STAGING_AGENT_KEY);
  const init = await client.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.ok(init.capabilities.tools);
  assert.equal(init.capabilities.resources, undefined);
  const { tools } = await client.rpc("tools/list", {});
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["get_approval_status", "redeem_approved_action", "redeem_simulated_payment", "request_human_approval", "request_payment_approval"]);
  env.STAGING_ENABLED = "false";
  await refused(await client.post("tools/list", {}), 404, "not_found");
});

test("MCP payment tools isolate callers, claim once and redeem once", async t => {
  const context = await setup(t);
  const { env, sql, request, seedPasskey, linkAgent, testerCookie } = context;
  const a = linkAgent(undefined, newAgent(sql, "executor"));
  const owner = mcp(env, a.key);
  const other = mcp(env, newAgent(sql, "other").key);
  const companion = mcp(env, newAgent(sql, "companion").key);
  const { amountMinor, recipient } = payment.args;
  for (const args of [{ amountMinor: 0, recipient }, { amountMinor, recipient: "invalid" }]) {
    assert.equal((await owner.tool("request_payment_approval", args)).isError, true);
  }
  const proposal = await owner.tool("request_payment_approval", { amountMinor, recipient });
  assert.equal(proposal.content[0].type, "text");
  const { id } = proposal.structuredContent;
  assert.deepEqual(Object.keys(proposal.structuredContent).sort(), ["approvalUrl", "digest", "expiresAt", "id", "summary"]);
  assert.equal(sql.prepare("SELECT agent_id FROM staging_proposals WHERE id = ?").get(id).agent_id, a.id);
  seedPasskey();
  await finishProposal(context, await ok(await request("approval/start",
    { cookie: testerCookie(), key: null, body: { proposalId: id, credentialId: credential.id } })));
  for (const [tool, args] of [["get_approval_status", {}], ["redeem_simulated_payment", { receipt: "unused" }]]) {
    for (const client of [other, companion]) {
      const denied = await client.tool(tool, { ...args, id });
      assert.deepEqual(denied, { isError: true, content: [{ type: "text", text: "unavailable" }] });
      assert.deepEqual(denied, await client.tool(tool, { ...args, id: "missing" }));
    }
  }
  const claim = () => owner.tool("get_approval_status", { id });
  const { receipt, status } = (await claim()).structuredContent;
  assert.equal(status, "approved");
  assert.equal(typeof receipt, "string");
  assert.deepEqual((await claim()).structuredContent, { status: "approved" });
  const redeem = () => owner.tool("redeem_simulated_payment", { id, receipt });
  // Changing stored arguments must invalidate the signed digest at the executor.
  sql.prepare("UPDATE staging_proposals SET args_json = ? WHERE id = ?").run(JSON.stringify({ ...payment.args, amountMinor: 1 }), id);
  assert.equal((await redeem()).isError, true);
  sql.prepare("UPDATE staging_proposals SET args_json = ? WHERE id = ?").run(JSON.stringify(payment.args), id);
  assert.deepEqual((await redeem()).structuredContent, { simulated: true });
  assert.equal((await redeem()).isError, true);
});

test("a single-use invite admits exactly one racing enrollment", async t => {
  const { sql, request } = await setup(t);
  const invite = createInvite(sql);
  const post = (route, body) => request(route, { key: null, body });
  const attempts = await Promise.all([0, 1].map(async () => {
    const { id, options } = await ok(await post("enroll/start", { invite }));
    return { invite, id, response: registration(options.challenge, {}, randomBytes(32).toString("base64url")) };
  }));
  // Model a stale changes() value between statements in the batch.
  sql.function("changes", () => 1);
  const results = await Promise.all(attempts.map(body => post("enroll/finish", body)));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
  await refused(results.find(r => !r.ok), 403, "invite_refused");
  await refused(await post("enroll/start", { invite }), 403, "invite_refused");
  await refused(await post("enroll/finish", attempts[0]), 403, "invite_refused");
  const loser = attempts[results.findIndex(r => !r.ok)];
  assert.equal(sql.prepare("SELECT id FROM staging_approvers WHERE id = ?").get(loser.id), undefined);
  assert.equal(sql.prepare("SELECT id FROM approval_passkeys WHERE approver_id = ? OR id = ?").get(loser.id, loser.response.id), undefined);
  assert.equal(sql.prepare("SELECT token_hash FROM staging_sessions WHERE approver_id = ?").get(loser.id), undefined);
  const success = results.find(r => r.ok);
  const { credentialId } = await ok(success);
  const cookie = success.headers.get("set-cookie").split(";")[0];
  assert.deepEqual(await ok(await request("session", { method: "GET", cookie })), {
    signedIn: true, name: "Staging approver", keyPathEnabled: true,
  });
  const rows = sql.prepare(`SELECT p.id, p.created_at, s.passkey_id FROM approval_passkeys p JOIN staging_approvers a ON a.id = p.approver_id
    JOIN staging_sessions s ON s.approver_id = a.id`).all();
  assert.deepEqual(rows.map(r => r.id), [credentialId]);
  assert.equal(rows[0].passkey_id, credentialId);
  assert.ok(rows[0].created_at > 0);
});

test("expired and unknown invites receive the same refusal", async t => {
  const { sql, request } = await setup(t);
  const invite = createInvite(sql);
  const { id, options } = await ok(await request("enroll/start", { body: { invite } }));
  sql.exec("UPDATE staging_invites SET expires_at = 0");
  for (const code of [invite, randomBytes(32).toString("hex")]) {
    for (const route of ["enroll/start", "enroll/finish"]) {
      await refused(await request(route, { body: { invite: code, id, response: registration(options.challenge) } }), 403, "invite_refused");
    }
  }
});

async function account(t) {
  const ctx = await setup(t, sql => {
    sql.prepare("INSERT INTO approval_passkeys (id, user_handle, public_key, counter) VALUES (?, ?, ?, ?)")
      .run(credential.id, fixture.userHandle, credential.publicKey, credential.counter);
  });
  const { request, sql } = ctx;
  async function signin(userAgent) {
    const { id, options } = await ok(await request("session/start", { key: null }));
    assert.equal(options.allowCredentials?.length ?? 0, 0);
    assert.equal(options.userVerification, "required");
    sql.prepare("UPDATE staging_signins SET challenge = ? WHERE id = ?").run(fixture.withVerification.challenge, id);
    const finish = () => request("session/finish", { key: null, userAgent, body: { id, response: fixture.withVerification.response } });
    const response = await finish();
    // The default agent proposes to whoever signed in, so single-owner flows stay single-owner.
    const signedIn = sql.prepare("SELECT approver_id FROM staging_sessions ORDER BY rowid DESC LIMIT 1").get();
    if (response.status === 200 && signedIn) ctx.ownSignedIn(signedIn.approver_id);
    return { response, finish };
  }
  return { ...ctx, signin };
}

test("backfill links existing passkeys and sign-in issues a hashed 12-hour session", async t => {
  const { sql, request, signin, env } = await account(t);
  const { response, finish } = await signin();
  assert.deepEqual(await ok(response), { credentialId: credential.id });
  const cookieHeader = response.headers.get("set-cookie");
  assert.match(cookieHeader, /^__Host-pg_session=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=43200$/);
  const cookie = cookieHeader.split(";")[0];
  const row = sql.prepare("SELECT * FROM staging_sessions").get();
  assert.equal(row.token_hash, hash(cookie.split("=")[1]));
  assert.equal(row.expires_at - row.created_at, 43200000);
  const passkey = sql.prepare("SELECT * FROM approval_passkeys").get();
  assert.equal(passkey.approver_id, row.approver_id);
  assert.ok(passkey.counter > credential.counter);
  sql.prepare("UPDATE approval_passkeys SET counter = ?").run(credential.counter);
  await refused(await finish(), 403, "passkey_refused");
  delete env.STAGING_ACCESS_KEY;
  assert.deepEqual(await ok(await request("session", { method: "GET", cookie })), {
    signedIn: true, name: "existing approver", keyPathEnabled: false,
  });
  const body = { credentialId: credential.id };
  await ok(await request("approval/start", { cookie, body }));
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  await ok(await request("push/subscribe", { cookie, body: { endpoint: "https://web.push.apple.com/account" } }));
  assert.equal(sql.prepare("SELECT approver_id FROM staging_push_subscriptions").get().approver_id, row.approver_id);
  sql.exec("UPDATE staging_approvers SET revoked_at = 1");
  await refused(await request("approval/start", { cookie, body }), 401, "unauthorized");
});

for (const table of ["approval_passkeys", "staging_approvers"]) {
  test("sign-in refuses revoked rows in " + table, async t => {
    const { sql, signin } = await account(t);
    sql.exec(`UPDATE ${table} SET revoked_at = 1`);
    await refused((await signin()).response, 403, "passkey_refused");
  });
}

test("a revoked session loses tester access on the next request", async t => {
  const { request, signin } = await account(t);
  const { response } = await signin();
  const cookie = response.headers.get("set-cookie").split(";")[0];
  await ok(await request("session/end", { cookie, key: null }));
  await refused(await request("proposal", { cookie, key: null }), 401, "unauthorized");
});

test("an expired session loses tester access", async t => {
  const { request, signin, sql } = await account(t);
  const cookie = (await signin()).response.headers.get("set-cookie").split(";")[0];
  sql.exec("UPDATE staging_sessions SET expires_at = 0");
  await refused(await request("proposal", { cookie, key: null }), 401, "unauthorized");
});

test("a cookie-authenticated POST requires the exact Origin", async t => {
  const { request, signin } = await account(t);
  const cookie = (await signin()).response.headers.get("set-cookie").split(";")[0];
  for (const headerOrigin of ["https://other.test", null]) {
    await refused(await request("session/end", { headerOrigin, cookie, key: null }), 401, "unauthorized");
  }
});

test("removing the tester key closes the bearer path", async t => {
  const { env, request } = await setup(t);
  const key = env.STAGING_ACCESS_KEY;
  await refused(await request("proposal", { key }), 404, "unavailable");
  delete env.STAGING_ACCESS_KEY;
  await refused(await request("proposal", { key }), 401, "unauthorized");
  await refused(await request("proposal"), 401, "unauthorized");
});

test("only the signed-in passkey owner can finish an approval", async t => {
  const { sql, request, signin } = await account(t);
  const cookie = (await signin()).response.headers.get("set-cookie").split(";")[0];
  // Restore the fixture counter so its signed assertion can be used for an action.
  sql.prepare("UPDATE approval_passkeys SET counter = ?").run(credential.counter);
  const { id } = await ok(await request("approval/start", { cookie, body: { credentialId: credential.id } }));
  sql.prepare("UPDATE challenges SET nonce = ? WHERE id = ?").run(fixture.withVerification.challenge, id);
  const owner = sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id;
  sql.exec("INSERT INTO staging_approvers (id, name, created_at) VALUES ('other', 'Other', 1)");
  sql.exec("UPDATE staging_sessions SET approver_id = 'other'");
  const finish = () => request("approval/finish", { key: null, cookie, body: { id, response: fixture.withVerification.response } });
  await refused(await finish(), 409, "approval_unavailable");
  sql.prepare("UPDATE staging_sessions SET approver_id = ?").run(owner);
  await ok(await finish());
  assert.equal(sql.prepare("SELECT approver_id FROM approval_receipts").get().approver_id, owner);
});

test("registration challenges stay bound to the invite that started them", async t => {
  const { sql, request } = await setup(t);
  const first = createInvite(sql);
  const second = createInvite(sql);
  const { id, options } = await ok(await request("enroll/start", { body: { invite: first } }));
  const response = registration(options.challenge);
  await refused(await request("enroll/finish", { body: { id, invite: second, response } }), 409, "enrollment_expired");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_invites WHERE used_at IS NULL").get().n, 2);
  await ok(await request("enroll/finish", { body: { id, invite: first, response } }));
});

test("session start caps live sign-in challenges at 200 and prunes expired rows", async t => {
  const { sql, request } = await setup(t);
  const insert = sql.prepare("INSERT INTO staging_signins (id, challenge, expires_at) VALUES (?, ?, ?)");
  const expiry = Date.now() + 120000;
  for (let i = 0; i < 199; i++) insert.run(String(i), String(i), expiry);
  const start = () => request("session/start", { key: null });
  await ok(await start());
  await refused(await start(), 429, "busy");
  const count = () => sql.prepare("SELECT count(*) AS n FROM staging_signins").get().n;
  assert.equal(count(), 200);
  sql.exec("UPDATE staging_signins SET expires_at = 0");
  const { id } = await ok(await start());
  assert.equal(count(), 1);
  assert.equal(sql.prepare("SELECT id FROM staging_signins").get().id, id);
});

test("a sign-in assertion cannot finish after its challenge expires", async t => {
  const { request, sql } = await account(t);
  const { id } = await ok(await request("session/start", { key: null }));
  const pending = sql.prepare("SELECT expires_at FROM staging_signins WHERE id = ?").get(id);
  assert.ok(pending.expires_at > Date.now() && pending.expires_at <= Date.now() + 120000);
  sql.prepare("UPDATE staging_signins SET challenge = ?, expires_at = 0 WHERE id = ?").run(fixture.withVerification.challenge, id);
  await refused(await request("session/finish", { key: null, body: { id, response: fixture.withVerification.response } }),
    403, "passkey_refused");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_sessions").get().n, 0);
});

const jwksPath = "/.well-known/jwks.json";
const publicGet = { method: "GET", key: null, headerOrigin: "https://reader.test" };

test("staging JWKS publishes only public signing key members", async t => {
  const { env, request } = await setup(t);
  const jwk = JSON.parse(env.STAGING_SIGNING_JWK);
  env.STAGING_SIGNING_JWK = JSON.stringify({ ...jwk, extra: "private metadata" });
  const response = await request(jwksPath, publicGet);
  assert.equal(response.headers.get("content-type"), "application/jwk-set+json");
  assert.equal(response.headers.get("cache-control"), "public, max-age=300");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  const body = await ok(response);
  assert.equal("d" in body.keys[0], false);
  assert.deepEqual(body, { keys: [{
    kty: "OKP", crv: "Ed25519", x: jwk.x, kid: "pulsegate-staging-1", alg: "Ed25519", use: "sig",
  }] });
  assert.equal((await request("session", publicGet)).headers.get("access-control-allow-origin"), null);
});

test("staging JWKS reports unavailable for missing or invalid signing secrets", async t => {
  const { env, request } = await setup(t);
  const jwk = JSON.parse(env.STAGING_SIGNING_JWK);
  for (const secret of [undefined, "{", "{}", { ...jwk, crv: "X25519" }, { ...jwk, x: "bad" },
    { ...jwk, d: "bad" }, { ...jwk, d: undefined }]) {
    env.STAGING_SIGNING_JWK = typeof secret === "string" ? secret : JSON.stringify(secret);
    await refused(await request(jwksPath, publicGet), 503, "staging_unavailable");
  }
});

test("offline verification of Worker-issued receipts", async t => {
  const dir = await mkdtemp(join(tmpdir(), "receipt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jwks = join(dir, "jwks.json");
  const receipt = join(dir, "receipt.jwt");
  async function issue(context) {
    const { id, request, agent, env } = await approveProposal(context);
    const keys = await ok(await request(jwksPath, publicGet));
    await writeFile(jwks, JSON.stringify(keys));
    const { token } = await ok(await agent("status", { id }));
    return { token, env };
  }
  async function verify(token, ...args) {
    await writeFile(receipt, token + "\n", { mode: 0o600 });
    const result = spawnSync(process.execPath, ["scripts/verify-receipt.mjs", receipt, "--jwks", jwks, ...args],
      { encoding: "utf8" });
    assert.equal((result.stdout + result.stderr).includes(token), false, "CLI exposed a receipt");
    const body = JSON.parse(result.stdout);
    assert.equal(result.status, body.valid ? 0 : 1);
    return body;
  }
  const { token, env } = await issue(t);
  const { aud, jti, iat, exp, act } = decodeJwt(token);
  const expected = { valid: true, kid: "pulsegate-staging-1", iss: origin, aud, jti, iat, exp };
  assert.deepEqual(await verify(token, "--issuer", origin), { ...expected, actionHashMatched: null });
  assert.deepEqual(await verify(token, "--issuer", origin, "--require-presence"), { valid: false, reason: "presence_required" });
  assert.deepEqual(await verify(token, "--issuer", origin, "--action-hash", act), { ...expected, actionHashMatched: true });

  await t.test("rejects a signed token with another type", async () => {
    const key = await importJWK(JSON.parse(env.STAGING_SIGNING_JWK), "Ed25519");
    const otherToken = await new SignJWT(decodeJwt(token))
      .setProtectedHeader({ ...decodeProtectedHeader(token), typ: "other+jwt" })
      .sign(key);
    assert.deepEqual(await verify(otherToken, "--issuer", origin), { valid: false, reason: "type" });
  });
  await t.test("refuses an HTTP JWKS URL", async () => {
    assert.deepEqual(await verify(token, "--issuer", origin, "--jwks", "http://localhost/keys.json"),
      { valid: false, reason: "insecure_jwks" });
  });
  await t.test("rejects a tampered payload", async () => {
    const [header, , signature] = token.split(".");
    const changed = Buffer.from(JSON.stringify({ ...decodeJwt(token), jti: "changed" })).toString("base64url");
    assert.deepEqual(await verify([header, changed, signature].join("."), "--issuer", origin),
      { valid: false, reason: "signature" });
  });
  await t.test("rejects an unexpected receipt issuer", async () => {
    assert.deepEqual(await verify(token), { valid: false, reason: "issuer" });
  });
  await t.test("rejects a different action hash", async () => {
    assert.deepEqual(await verify(token, "--issuer", origin, "--action-hash", "0".repeat(64)),
      { valid: false, reason: "action_hash" });
  });
  await t.test("rejects a malformed receipt", async () => {
    assert.deepEqual(await verify("unparseable-token", "--issuer", origin), { valid: false, reason: "malformed" });
  });
  await t.test("rejects an expired receipt", async context => {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() - 180_000 });
    assert.deepEqual(await verify((await issue(context)).token, "--issuer", origin), { valid: false, reason: "expired" });
  });
});

test("only the challenge owner can abandon, and another browser can approve the same proposal", async t => {
  const { sql, request, agent, signin, publications } = await account(t);
  const { response } = await signin();
  await ok(response);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const owner = sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id;
  const now = Date.now();
  sql.prepare("INSERT INTO staging_approvers (id, name, created_at) VALUES ('other-owner','Other approver',?)").run(now);
  const addSession = (accountId, marker) => {
    const value = marker.repeat(43);
    sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(hash(value), accountId, now, now + 60_000);
    return "__Host-pg_session=" + value;
  };
  const otherCookie = addSession("other-owner", "o");
  const secondBrowser = addSession(owner, "b");
  const { id } = await ok(await agent("propose", payment));
  const start = cookie => request("approval/start", { cookie, key: null, body: { proposalId: id, credentialId: credential.id } });
  const old = await ok(await start(cookie));
  const body = { id: old.id, proposalId: id };
  await refused(await start(secondBrowser), 409, "approval_unavailable");
  await refused(await request("approval/abandon", { body }), 401, "unauthorized");
  await refused(await request("approval/abandon", { cookie: otherCookie, key: null, body }), 409, "approval_unavailable");
  await refused(await request("approval/abandon", { cookie, key: null, body: { ...body, proposalId: "unrelated" } }), 409, "approval_unavailable");
  assert.deepEqual(await ok(await request("approval/abandon", { cookie, key: null, body })), { abandoned: true });
  assert.equal((await ok(await agent("status", { id }))).status, "pending");
  assert.deepEqual(publications.map(p => p.state.status), ["pending"]);
  await refused(await request("approval/finish", { cookie, key: null, body: { id: old.id, response: fixture.withVerification.response } }), 409, "approval_unavailable");
  const replacement = await ok(await start(secondBrowser));
  assert.notEqual(replacement.id, old.id);
  await refused(await request("approval/abandon", { cookie, key: null, body }), 409, "approval_unavailable");
  sql.prepare("UPDATE challenges SET nonce = ? WHERE id = ?").run(fixture.withVerification.challenge, replacement.id);
  sql.prepare("UPDATE approval_passkeys SET counter = ?").run(credential.counter);
  assert.deepEqual(await ok(await request("approval/finish", { cookie: secondBrowser, key: null,
    body: { id: replacement.id, response: fixture.withVerification.response } })), { approved: true });
  assert.deepEqual(publications.map(p => p.state.status), ["pending", "approved"]);
});

test("traced MCP tool continues the incoming trace and excludes payment arguments and results", async t => {
  const { env, background, agentKey } = await setup(t);
  const key = agentKey();
  const dsn = new URL("/1", "https://telemetry.invalid");
  dsn.username = "fixture";
  env.SENTRY_DSN = dsn.href;
  const envelopes = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).origin, dsn.origin);
    envelopes.push(await new Response(init.body).text());
    return new Response("{}");
  });
  const trace = "1".repeat(32);
  const parent = "2".repeat(16);
  const args = { amountMinor: 1234, recipient: "private@example.com" };
  const response = await staging.fetch(new Request(origin + "/mcp", {
    method: "POST", headers: {
      Accept: "application/json, text/event-stream", "Content-Type": "application/json",
      Authorization: "Bearer " + key, "sentry-trace": trace + "-" + parent + "-1",
      baggage: "sentry-trace_id=" + trace, "MCP-Protocol-Version": "2025-11-25",
      "X-PulseGate-Conversation-Id": "untrusted-mailbox@example.invalid",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "request_payment_approval", arguments: args } }),
  }), env, { waitUntil(promise) { background.push(promise); } });
  assert.equal(response.status, 200);
  const body = await response.text();
  const message = JSON.parse(body.startsWith("{") ? body : body.match(/^data: (.+)$/m)[1]);
  assert.ok(message.result.structuredContent?.id);
  await Promise.all(background);
  const spans = envelopes.flatMap(envelope => envelope.trim().split("\n").flatMap(line => JSON.parse(line).items ?? []));
  const tool = spans.find(span => span.attributes["mcp.method.name"]?.value === "tools/call");
  assert.ok(tool, "missing MCP tools/call span");
  assert.equal(tool.trace_id, trace);
  assert.equal(tool.attributes["gen_ai.conversation.id"], undefined);
  assert.ok(spans.some(span => span.parent_span_id === parent && span.trace_id === trace));
  for (const key of Object.keys(tool.attributes)) assert.doesNotMatch(key, /arguments|call\.result/);
  const sent = envelopes.join("");
  for (const value of [args.recipient, key, message.result.structuredContent.id, "untrusted-mailbox@example.invalid"]) {
    assert.ok(!sent.includes(value));
  }
});

for (const [scenario, demoSecondRedeem, expected, allowReplayMarker] of [
  ["default", false, ["redeemed"]],
  ["replay header without Worker opt-in", true, ["redeemed", "refused"]],
  ["staging proof", true, ["redeemed", "refused"], "1"],
  ["invalid replay signature", true, ["redeemed", "refused"], "1"],
  ["late replay", true, ["redeemed", "refused"], "1"],
  ["expired first receipt", true, ["expired"], "1"],
  ["unexpected refusal", false, ["refused"], "1"],
]) {
  test("one sampled approval trace with " + scenario, async t => {
    const { connectMcp, initTracing, modelClient, runAgent } = await import("../llm-agent.mjs");
    const sdk = await import("@sentry/node");
    const context = await setup(t);
    const { sql, env, background, request } = context;
    if (allowReplayMarker) env.STAGING_ALLOW_DEMO_SECOND_REDEEM = allowReplayMarker;
    context.seedPasskey();
    const dsn = "https://fixture@telemetry.invalid/1";
    const url = new URL("/mcp", origin);
    const events = [], envelopes = [], statuses = [], logs = [], modelInputs = [];
    const rates = new Set();
    const DB = { ...env.DB, prepare(query) {
      rates.add(getClient()?.getOptions().tracesSampleRate);
      return env.DB.prepare(query);
    } };
    initTracing(dsn, url, { ...sdk, init(options) {
      assert.equal(options.tracesSampleRate, 1);
      sdk.init({ ...options, transport: () => ({ async send([, items]) {
        for (const [header, payload] of items) if (header.type === "span") events.push(...payload.items);
        return {};
      }, flush: async () => true }) });
    } });
    t.after(() => sdk.close(5000));
    t.mock.method(globalThis, "fetch", async (input, init) => {
      assert.equal(new URL(input).origin, "https://telemetry.invalid");
      envelopes.push(await new Response(init.body).text());
      return new Response("{}");
    });
    let token;
    const mcp = await connectMcp(url, context.agentKey(), true, async (input, init) => {
      const params = init.body && JSON.parse(init.body).params;
      const redeem = params?.name === "redeem_approved_action";
      if (redeem) {
        const receipt = params.arguments.receipt;
        if (token) {
          assert.ok(receipt === token);
          assert.equal(init.headers.get("X-PulseGate-Demo-Second-Redeem"), "1");
        }
        token = receipt;
        if (expected[0] === "refused" || (scenario === "invalid replay signature" && statuses.length === 1)) {
          // Neither a marker nor a consumed proposal alone should silence an unexpected refusal.
          const body = JSON.parse(init.body);
          body.params.arguments.receipt = statuses.length ? token.replace(/\.([^.]+)$/, (_, signature) =>
            "." + (signature[0] === "A" ? "B" : "A") + signature.slice(1)) : "invalid";
          init = { ...init, body: JSON.stringify(body) };
          init.headers.set("X-PulseGate-Demo-Second-Redeem", "1");
        }
      }
      const late = expected[0] === "expired" || (scenario === "late replay" && statuses.length === 1);
      const clock = redeem && late && t.mock.method(Date, "now", () => decodeJwt(token).exp * 1000);
      try {
        const response = await staging.fetch(new Request(input, init), { ...env, DB, SENTRY_DSN: dsn },
          { waitUntil(task) { background.push(task); } });
        if (redeem) {
          // MCP can start the response stream before the actual handler runs.
          const text = await response.clone().text();
          const { result } = JSON.parse(text.startsWith("{") ? text : text.match(/^data: (.+)$/m)[1]);
          statuses.push(result.isError ? result.content[0].text : result.structuredContent.simulated);
        }
        return response;
      } finally { if (clock) clock.mock.restore(); }
    });
    t.after(() => mcp.close());
    let id, turn = 0;
    const client = await modelClient("model-key-fixture", true, async (_, init) => {
      const { messages } = JSON.parse(init.body);
      modelInputs.push(messages);
      if (turn === 1) id = JSON.parse(messages.at(-1).content).id;
      const step = [
        ["request_human_approval", { action: payment.tool, args: payment.args }],
        ["get_approval_status", { id }], ["redeem_approved_action", { id, receipt: "placeholder" }],
      ][turn++];
      const message = step ? { role: "assistant", content: null, tool_calls: [{ type: "function", id: "call" + turn,
        function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { role: "assistant", content: "Done" };
      return Response.json({ model: "test/model", choices: [{ message, finish_reason: step ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 15 } });
    });
    let waited = false;
    const code = await runAgent({ model: "test/model", client, mcp, instruction: "private instruction", demoSecondRedeem,
      now: () => 0, log: line => logs.push(line), wait: async () => {
        assert.equal(waited, false);
        waited = true;
        await finishProposal(context, await ok(await request("approval/start",
          { cookie: context.testerCookie(), key: null, body: { proposalId: id, credentialId: credential.id } })));
        // A non-round delay distinguishes the database decision from a fixed polling interval.
        sql.prepare("UPDATE staging_proposals SET created_at = decided_at - 4321 WHERE id = ?").run(id);
      } });
    assert.equal(code, expected[0] === "redeemed" ? 0 : 1);
    assert.ok(waited);
    assert.deepEqual(statuses, expected.map(status => status === "redeemed" ? true : "receipt_" + status));
    assert.deepEqual([...rates], [1]);
    await Promise.all(background);
    await sdk.flush(5000);
    const worker = envelopes.flatMap(e => e.trim().split("\n").flatMap(line => JSON.parse(line).items ?? []));
    const attr = (s, key) => s.attributes[key]?.value;
    const roots = events.filter(s => attr(s, "sentry.op") === "gen_ai.invoke_agent");
    assert.equal(roots.length, 1);
    const root = roots[0], conversation = attr(root, "gen_ai.conversation.id");
    assert.ok(conversation);
    const calls = worker.filter(s => attr(s, "mcp.method.name") === "tools/call");
    const tools = events.filter(s => attr(s, "sentry.op") === "gen_ai.execute_tool");
    assert.equal(calls.length, 3 + statuses.length);
    assert.equal(tools.length, 2 + statuses.length);
    const waits = calls.filter(s => attr(s, "approval.wait_ms") !== undefined);
    assert.equal(waits.length, 1);
    assert.equal(attr(waits[0], "approval.wait_ms"), 4321);
    assert.equal(attr(waits[0], "approval.method"), "passkey");
    assert.deepEqual(calls.filter(s => attr(s, "redeem.outcome")).map(s => s.status),
      expected.map(status => status === "redeemed" ? "ok" : "error"));
    const marked = [...events, ...worker].filter(s => attr(s, "pulsegate.demo_second_redeem") !== undefined);
    assert.deepEqual(marked.map(s => [s.name, attr(s, "pulsegate.demo_second_redeem"), attr(s, "redeem.outcome")]),
      scenario === "staging proof" ? [["tools/call redeem_approved_action", true, "refused"]] : []);
    for (const spans of [tools, calls]) {
      assert.deepEqual(spans.map(s => attr(s, "redeem.outcome")).filter(Boolean), expected);
      for (const span of spans) {
        assert.equal(span.trace_id, root.trace_id);
        assert.equal(attr(span, "gen_ai.conversation.id"), conversation);
      }
    }
    const ids = new Map([...events, ...worker].map(span => [span.span_id, span]));
    for (const call of calls) {
      let parent = call;
      for (let depth = 0; parent && parent !== root && depth < 10; depth++) parent = ids.get(parent.parent_span_id);
      assert.equal(parent?.span_id, root.span_id);
    }
    const sent = JSON.stringify([events, envelopes, logs]);
    assert.ok(token);
    for (const value of [id, token, credential.id, payment.args.recipient, context.agentKey(), "model-key-fixture", "private instruction"]) {
      assert.ok(value && !sent.includes(value));
    }
    assert.ok(!JSON.stringify(modelInputs).includes(token));
  });
}

const catalogCases = [
  [payment.tool, payment.args, "high", [{ amountMinor: "1" }, { amountMinor: 0 }, { currency: "USD" }]],
  ["payments.refund", { chargeId: "ch_AB1234", amountMinor: 1, currency: "EUR" }, "medium",
    [{ chargeId: 123 }, { amountMinor: 1000001 }, { currency: "usd" }, { chargeId: "ch_short" }]],
  ["email.send", { to: "list@example.test", subject: "December newsletter", recipientsCount: 12480 }, "high",
    [{ recipientsCount: "1" }, { recipientsCount: 100001 }, { to: "bad" }, { subject: "x".repeat(121) }]],
  ["data.delete", { resource: "orders", count: 1999, environment: "production" }, "critical",
    [{ count: "1" }, { count: 10000001 }, { environment: "dev" }, { resource: "agents" }]],
  ["deploy.production", { service: "checkout-api", version: "v1.2" }, "high",
    [{ service: 1 }, { version: "v".repeat(41) }, { service: "Web" }, { version: "a/b" }]],
  ["access.grant", { user: "ops@example.test", role: "admin" }, "critical",
    [{ user: 1 }, { user: "x".repeat(250) + "@example.test" }, { role: "owner" }]],
];

for (const [tool, args, risk, invalid] of catalogCases) {
  test(tool + " validates exact arguments and calculates risk", async () => {
    const { describeAction } = await import("../dist/worker/actions.mjs");
    assert.equal(describeAction(tool, args).risk, risk);
    for (const patch of [{ extra: true }, ...invalid]) assert.equal(describeAction(tool, { ...args, ...patch }), null);
    if (tool === "email.send") assert.equal(describeAction(tool, { ...args, recipientsCount: 1 }).risk, "medium");
    if (tool === "email.send") {
      // A subject must not hide text from the approver.
      for (const subject of ["Invoice\u202Efdp.exe", "Line one\nLine two", "Tab\there", "Zero\u200Bwidth"]) {
        assert.equal(describeAction(tool, { ...args, subject }), null, JSON.stringify(subject));
      }
      assert.equal(describeAction(tool, { ...args, subject: "Rechnung für Dezember — 50 % Rabatt" }).risk, "high");
    }
    if (tool === "data.delete") assert.equal(describeAction(tool, { ...args, environment: "staging" }).risk, "high");
    if (tool === "access.grant") assert.equal(describeAction(tool, { ...args, role: "viewer" }).risk, "medium");
  });
}

test("generic MCP proposals expose review details and bind only action arguments", async t => {
  const context = await setup(t);
  const { sql, env, request, seedPasskey, agent, linkAgent, testerCookie } = context;
  const owner = linkAgent(undefined, newAgent(sql, "Operations"));
  const client = mcp(env, owner.key);
  const cookie = testerCookie();
  seedPasskey();
  for (const [action, args, risk] of catalogCases) {
    const propose = reason => client.tool("request_human_approval", { action, args, reason });
    const { id, digest, title } = (await propose("  Scheduled work  ")).structuredContent;
    assert.equal(digest, await actionHash(action, args));
    const detail = await ok(await request("proposal", { cookie, key: null, body: { id } }));
    assert.ok(title && detail.title === title);
    assert.equal(detail.risk, risk);
    assert.ok(detail.facts.length >= 2 && detail.consequence);
    assert.equal(detail.reason, "Scheduled work");
    assert.equal(detail.agentName, "Operations");
    assert.match(detail.summary, /\(test only\)$/);
    if (action === "email.send") assert.match(detail.summary, /12,480 recipients/);
    if (risk === "critical") {
      assert.equal(detail.requirePresence, true);
      await refused(await request("approval/start", { cookie, key: null, body: { proposalId: id, credentialId: credential.id } }), 409, "presence_required");
    }
    if (action !== "deploy.production") continue;
    assert.equal((await propose("Different reason")).structuredContent.digest, digest);
    await finishProposal(context, await ok(await request("approval/start", { cookie, key: null, body: { proposalId: id, credentialId: credential.id } })));
    const { receipt } = (await client.tool("get_approval_status", { id })).structuredContent;
    const redeem = () => client.tool("redeem_approved_action", { id, receipt });
    assert.deepEqual((await redeem()).structuredContent, { action, simulated: true, executed: "simulated" });
    assert.equal((await redeem()).content[0].text, "receipt_refused");
    await refused(await request("agent/redeem", { key: owner.key, body: { tool: action, args, id, token: receipt } }), 409, "receipt_refused");
  }
  for (const reason of ["x".repeat(201), "end\n", "bad\u0000reason", " ", 1, null]) {
    await refused(await agent("propose", { ...payment, reason }), 400, "action_not_allowed");
  }
});

test("session inbox limits newest unexpired pending requests to twenty", async t => {
  const { request, signin, sql } = await account(t);
  await refused(await request("pending", { key: null }), 401, "unauthorized");
  await refused(await request("pending"), 401, "unauthorized");
  const cookie = (await signin()).response.headers.get("set-cookie").split(";")[0];
  const owner = sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id;
  const add = sql.prepare(`INSERT INTO staging_proposals (id, tool, args_json, action_hash, summary, created_at, expires_at, status, owner_approver_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const future = Date.now() + 300000;
  for (let n = 0; n < 24; n++) add.run(String(n), payment.tool, JSON.stringify(payment.args), digest, summary, n,
    n === 23 ? 0 : future, n === 22 ? "approved" : "pending", owner);
  // Newer requests owned by another approver never reach this inbox.
  addApprover(sql, "other");
  for (let n = 24; n < 30; n++) add.run(String(n), payment.tool, JSON.stringify(payment.args), digest, summary, n, future, "pending", "other");
  const list = await ok(await request("pending", { cookie, key: null }));
  assert.deepEqual(list.map(p => p.id), Array.from({ length: 20 }, (_, i) => String(21 - i)));
  assert.deepEqual(list[0], { id: "21", title: "Send a payment", risk: "high", agentName: null, agentId: null, expiresAt: future, summary });
  sql.prepare("UPDATE staging_proposals SET agent_id = ? WHERE id = ?").run("agent-test-01", "21");
  assert.equal((await ok(await request("pending", { cookie, key: null })))[0].agentId, "agent-test-01");
  // The signed-in owner sees which agent asked; a caller without a session cannot read the request at all.
  assert.equal((await ok(await request("proposal", { cookie, key: null, body: { id: "21" } }))).agentId, "agent-test-01");
  await refused(await request("proposal", { body: { id: "21" } }), 404, "unavailable");
  await refused(await request("proposal", { cookie, key: null, body: { id: "29" } }), 404, "unavailable");
});

for (const mode of ["success", "live key", "402", "exception"]) {
  test("Stripe sandbox " + mode + " consumes once and uses at most one request", async t => {
    const { agent, env, id, sql } = await approveProposal(t);
    const proposer = sql.prepare("SELECT agent_id FROM staging_proposals WHERE id = ?").get(id).agent_id;
    const key = mode === "live key" ? "rk_live_x" : "sk_test_x";
    env.STRIPE_SANDBOX_KEY = key;
    const calls = [];
    const warn = t.mock.method(console, "warn", () => {});
    t.mock.method(globalThis, "fetch", async (url, init) => {
      calls.push({ url, init });
      if (mode === "exception") throw new Error(key);
      return mode === "402" ? new Response(key, { status: 402 }) : Response.json({ id: "pi_123", status: "succeeded" });
    });
    const { token } = await ok(await agent("status", { id }));
    const redeem = () => agent("redeem", { ...payment, token, id });
    const stripe = mode === "success" ? { stripePaymentIntent: "pi_123", stripeStatus: "succeeded" }
      : mode === "live key" ? {} : { stripeError: mode === "402" ? "402" : "request_failed" };
    const body = await ok(await redeem());
    assert.ok(!JSON.stringify(body).includes(key));
    assert.deepEqual(body, { ...paymentResult, ...stripe });
    await refused(await redeem(), 409, "receipt_refused");
    assert.equal(calls.length, mode === "live key" ? 0 : 1);
    if (mode === "live key") {
      assert.deepEqual(warn.mock.calls.map(c => c.arguments), [["stripe live key refused"]]);
      return;
    }
    const [{ url, init }] = calls;
    assert.equal(url, "https://api.stripe.com/v1/payment_intents");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), "Bearer " + key);
    assert.equal(headers.get("Idempotency-Key"), "pulsegate-" + id);
    assert.equal(headers.get("Content-Type"), "application/x-www-form-urlencoded");
    assert.deepEqual(Object.fromEntries(init.body), {
      amount: "1234", currency: "eur", payment_method: "pm_card_visa", confirm: "true",
      "automatic_payment_methods[enabled]": "true", "automatic_payment_methods[allow_redirects]": "never",
      description: "PulseGate approved payment to vendor@gateweave.com", "metadata[proposal_id]": id, "metadata[agent_id]": proposer,
    });
  });
}

const limits = { action: payment.tool, maxAmountMinor: 1234, dailyLimitMinor: 2000 };
const shell = { tool: "shell.command", args: { command: "rm -rf /tmp/x", cwd: "/tmp", agent: "claude-code" } };

async function policyAccount(t) {
  const ctx = await account(t);
  const cookie = (await ctx.signin()).response.headers.get("set-cookie").split(";")[0];
  const policy = body => ctx.request("policy", { cookie, key: null, method: body ? "POST" : "GET", body });
  const history = () => ctx.request("history", { cookie, key: null, method: "GET" });
  const propose = async (action = payment) => ok(await ctx.agent("propose", action));
  const pending = async action => {
    const { id } = await propose(action);
    assert.equal((await ok(await ctx.agent("status", { id }))).status, "pending");
  };
  const overview = () => ctx.request("policy?overview=1", { cookie, key: null, method: "GET" });
  // Give the owner one device so a pending proposal schedules exactly one delivery.
  const device = () => ctx.sql.prepare(`INSERT INTO staging_push_subscriptions (endpoint, created_at, approver_id)
    SELECT 'https://web.push.apple.com/policy-owner', 1, approver_id FROM staging_sessions LIMIT 1`).run();
  return { ...ctx, policy, overview, history, propose, pending, cookie, device };
}

test("policy issues a distinguishable receipt without push, redeemable once and counted for 24 hours", async t => {
  const { policy, agent, propose, pending, sql, env, background, device } = await policyAccount(t);
  env.STAGING_VAPID_PRIVATE_JWK = "{}";
  device();
  const { id: rule } = await ok(await policy(limits));
  const result = await propose();
  assert.equal(result.status, "approved");
  assert.equal(result.autoApproved, true);
  assert.deepEqual(result.rule, { id: rule, maxAmountMinor: 1234 });
  assert.equal(background.length, 0);
  const { id } = result;
  const { token } = await ok(await agent("status", { id }));
  assert.equal(decodeJwt(token).policy, rule);
  assert.equal((await ok(await agent("status", { id }))).token, undefined);
  const redeem = () => agent("redeem", { ...payment, id, token });
  assert.deepEqual(await ok(await redeem()), paymentResult);
  await refused(await redeem(), 409, "receipt_refused");
  assert.equal((await ok(await policy()))[0].usedMinor, 1234);
  await pending(payment);
  assert.equal(background.length, 1);
  sql.exec("UPDATE staging_proposals SET decided_at = 1 WHERE status = 'redeemed'");
  assert.equal((await propose()).autoApproved, true);
});

test("policy over maximum pushes, agent restriction and revocation leave requests pending", async t => {
  const { env, background, policy, pending, device } = await policyAccount(t);
  env.STAGING_VAPID_PRIVATE_JWK = "{}";
  device();
  const { id } = await ok(await policy(limits));
  await pending({ ...payment, args: { ...payment.args, amountMinor: 1235 } });
  assert.equal(background.length, 1);
  await ok(await policy({ revoke: id }));
  await pending(payment);
  await ok(await policy({ ...limits, agentId: "another" }));
  await pending(payment);
});

test("concurrent policy proposals cannot exceed the rolling daily limit", async t => {
  const { policy, propose, sql } = await policyAccount(t);
  await ok(await policy(limits));
  const results = await Promise.all([propose(), propose()]);
  assert.equal(results.filter(p => p.autoApproved).length, 1);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM approval_receipts").get().n, 1);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM challenges").get().n, 1);
  assert.equal((await ok(await policy()))[0].usedMinor, 1234);
});

// The owner is read before the policy batch; the link can change in between. Both approvers hold a matching rule.
for (const [name, change] of [
  ["unlinked", "DELETE FROM staging_companions"],
  ["relinked", "UPDATE staging_companions SET approver_id = 'other'"],
]) {
  test("policy auto-approval rechecks the agent link inside the write: " + name, async t => {
    const { policy, agent, sql, env } = await policyAccount(t);
    await ok(await policy(limits));
    sql.prepare("INSERT INTO staging_approvers (id, name, created_at) VALUES ('other', 'Other', 1)").run();
    sql.prepare(`INSERT INTO staging_policy_rules (id, approver_id, action, max_amount_minor, daily_limit_minor, created_at)
      VALUES ('rule-other', 'other', ?, ?, ?, 1)`).run(limits.action, limits.maxAmountMinor, limits.dailyLimitMinor);
    const batch = env.DB.batch;
    env.DB.batch = statements => {
      env.DB.batch = batch;
      sql.exec(change);
      return batch(statements);
    };
    const response = await agent("propose", payment);
    assert.notEqual(response.status, 200);
    assert.equal(env.DB.batch, batch, "the policy batch ran");
    for (const table of ["staging_proposals", "approval_receipts", "challenges"]) {
      assert.equal(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
    }
  });
}

test("saving replaces one scope atomically and retains past decisions", async t => {
  const { policy, propose, sql } = await policyAccount(t);
  const first = await ok(await policy(limits));
  const approved = await propose();
  const second = await ok(await policy({ ...limits, dailyLimitMinor: 3000 }));
  assert.notEqual(second.id, first.id);
  const active = () => sql.prepare("SELECT id FROM staging_policy_rules WHERE revoked_at IS NULL").all().map(r => r.id);
  assert.deepEqual(active(), [second.id]);
  assert.equal(sql.prepare("SELECT decided_by FROM staging_proposals WHERE id = ?").get(approved.id).decided_by, "policy:" + first.id);
  assert.ok(sql.prepare("SELECT revoked_at FROM staging_policy_rules WHERE id = ?").get(first.id).revoked_at);
  const saves = await Promise.all([policy(limits), policy(limits)].map(async r => ok(await r)));
  assert.equal(active().length, 1);
  assert.ok(saves.some(r => r.id === active()[0]));
  await refused(await policy({ revoke: second.id }), 404, "not_found");
  const globalId = active()[0];
  const scoped = await ok(await policy({ ...limits, agentId: "specific" }));
  const edited = await ok(await policy({ ...limits, agentId: "specific" }));
  assert.deepEqual(active(), [globalId, edited.id]);
  assert.ok(!active().includes(scoped.id));
});

const emailRule = { action: "email.send", dailyLimitMinor: 2 };
const singleEmail = { tool: emailRule.action, args: { ...catalogCases[2][1], recipientsCount: 1 } };

test("invalid rule limits return a plain explanation", async t => {
  const { policy } = await policyAccount(t);
  for (const rule of [
    { ...limits, dailyLimitMinor: 1233 }, { ...limits, maxAmountMinor: 0 },
    { ...emailRule, maxAmountMinor: 1 },
    ...[null, 0, 51, 1.5].map(dailyLimitMinor => ({ ...emailRule, dailyLimitMinor })),
  ]) {
    const response = await policy(rule);
    assert.equal(response.status, 400);
    const { error, detail } = await response.json();
    assert.equal(error, "invalid_rule");
    assert.ok(detail);
  }
});

test("legacy inconsistent refunds and uncapped emails are listed but inactive", async t => {
  const { policy, sql, pending } = await policyAccount(t);
  const [tool, args] = catalogCases[1];
  const insert = sql.prepare("INSERT INTO staging_policy_rules VALUES (?, ?, ?, ?, ?, NULL, 1, NULL)");
  insert.run("refund", fixture.userHandle, tool, 3000, 1000);
  insert.run("email", fixture.userHandle, singleEmail.tool, null, null);
  await pending({ tool, args });
  await pending(singleEmail);
  const [email, refund] = await ok(await policy());
  assert.equal(refund.valid, false);
  assert.equal(refund.label, "Refunds");
  assert.equal(refund.problem, "Daily limit is lower than the per-request limit");
  assert.equal(email.valid, false);
  assert.match(email.problem, /50 emails/);
});

test("single-recipient email cap holds across concurrent proposals and rolls over after 24 hours", async t => {
  const { policy, propose, pending, sql } = await policyAccount(t);
  const { id } = await ok(await policy(emailRule));
  await pending({ tool: singleEmail.tool, args: catalogCases[2][1] });
  const first = await propose(singleEmail);
  assert.ok(first.autoApproved);
  const race = await Promise.all([propose(singleEmail), propose(singleEmail)]);
  assert.equal(race.filter(r => r.autoApproved).length, 1);
  await pending(singleEmail);
  assert.deepEqual(await ok(await policy()), [{ ...emailRule, id, label: "Single-recipient emails",
    agentId: null, usedCount: 2, maxAmountMinor: null, valid: true }]);
  sql.prepare("UPDATE staging_proposals SET decided_at = ? WHERE id = ?").run(Date.now() - 86400001, first.id);
  assert.ok((await propose(singleEmail)).autoApproved);
});

test("only newest duplicate is visible and eligible, and saving or turning off retires both", async t => {
  const { policy, sql, pending } = await policyAccount(t);
  const insert = sql.prepare("INSERT INTO staging_policy_rules VALUES (?, ?, 'email.send', NULL, ?, NULL, ?, NULL)");
  insert.run("new", fixture.userHandle, null, 2);
  insert.run("old", fixture.userHandle, 10, 1);
  assert.deepEqual((await ok(await policy())).map(r => r.id), ["new"]);
  await pending(singleEmail);
  const { id } = await ok(await policy(emailRule));
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_policy_rules WHERE revoked_at IS NOT NULL").get().n, 2);
  insert.run("older", fixture.userHandle, 10, 1);
  await ok(await policy({ revoke: id }));
  assert.deepEqual(await ok(await policy()), []);
});

test("policy step-up for creation only, rule cap and ownership", async t => {
  const { sql, policy, request } = await policyAccount(t);
  await refused(await request("policy", { body: limits }), 401, "unauthorized");
  await refused(await request("policy", { method: "GET" }), 401, "unauthorized");
  sql.exec("UPDATE staging_sessions SET created_at = created_at - 601000");
  await refused(await policy(limits), 403, "step_up_required");
  sql.prepare("UPDATE staging_sessions SET created_at = ?").run(Date.now());
  for (let i = 0; i < 10; i++) await ok(await policy({ ...limits, agentId: String(i) }));
  await ok(await policy({ ...limits, agentId: "0" }));
  await refused(await policy(limits), 409, "too_many_rules");
  const rules = await ok(await policy());
  assert.equal(rules.length, 10);
  const revoke = rules[0].id;
  sql.exec("INSERT INTO staging_approvers VALUES ('other','Other',1,NULL); UPDATE staging_sessions SET approver_id = 'other'");
  assert.deepEqual(await ok(await policy()), []);
  await refused(await policy({ revoke }), 404, "not_found");
  sql.prepare("UPDATE staging_sessions SET approver_id = ?, created_at = 1").run(fixture.userHandle);
  await ok(await policy({ revoke }));
  assert.equal((await ok(await policy())).length, 9);
});

test("policy ceilings apply both on creation and to stored rules", async t => {
  const { policy, sql, pending } = await policyAccount(t);
  for (const patch of [{ maxAmountMinor: 10001 }, { dailyLimitMinor: 50001 }]) {
    const rule = { ...limits, ...patch };
    await refused(await policy(rule), 400, "invalid_rule");
    sql.prepare("INSERT INTO staging_policy_rules VALUES (?, ?, ?, ?, ?, NULL, 1, NULL)")
      .run(crypto.randomUUID(), fixture.userHandle, rule.action, rule.maxAmountMinor, rule.dailyLimitMinor);
    await pending(payment);
  }
  await ok(await policy({ ...limits, maxAmountMinor: 10000, dailyLimitMinor: 50000 }));
});

test("critical and excluded actions stay pending even with injected rules", async t => {
  const { policy, sql, pending, propose, agentId } = await policyAccount(t);
  for (const [tool, args] of [...catalogCases.slice(3), [shell.tool, shell.args]]) {
    await refused(await policy({ ...limits, action: tool }), 400, "invalid_rule");
    sql.prepare("INSERT INTO staging_policy_rules VALUES (?, ?, ?, 10000, 50000, NULL, 1, NULL)")
      .run(crypto.randomUUID(), fixture.userHandle, tool);
    await pending({ tool, args });
  }
  await ok(await policy(emailRule));
  const [, [refund, refundArgs], [tool, args]] = catalogCases;
  await pending({ tool, args });
  assert.equal((await propose({ tool, args: { ...args, recipientsCount: 1 } })).autoApproved, true);
  await ok(await policy({ ...limits, action: refund, agentId: agentId() }));
  assert.equal((await propose({ tool: refund, args: refundArgs })).autoApproved, true);
});

test("autoApprovable refuses a payment if its catalog risk becomes critical", async () => {
  // All currently critical tools are independently excluded. Exercise the risk
  // guard in isolation with a private copy of the catalog upgraded to critical.
  const url = new URL("../dist/worker/actions.mjs?critical", import.meta.url);
  const hook = registerHooks({
    load(specifier, context, next) {
      if (specifier !== url.href) return next(specifier, context);
      return { format: "module", shortCircuit: true,
        source: readFileSync(url, "utf8").replaceAll('risk: "high"', 'risk: "critical"') };
    },
  });
  try {
    const { autoApprovable, describeAction } = await import(url.href);
    assert.equal(describeAction(payment.tool, payment.args).risk, "critical");
    assert.equal(autoApprovable(payment.tool, payment.args), false);
  } finally { hook.deregister(); }
});

test("shell.command validates visible command and folder text and never qualifies for policy", async () => {
  const { autoApprovable, describeAction } = await import("../dist/worker/actions.mjs");
  const view = patch => describeAction(shell.tool, { ...shell.args, ...patch });
  assert.equal(view({}).risk, "critical");
  assert.equal(view({ command: "ls" }).risk, "high");
  assert.equal(view({ command: "a\n\tb" }).facts[0][1], "a\n\tb");
  assert.equal(view({}).summary, 'Run "rm -rf /tmp/x" in /tmp');
  for (const char of ["\u202e", "\u200b", "\x1b", "\ud800", "\r"]) {
    assert.equal(view({ command: "ls" + char }), null);
    assert.equal(view({ cwd: "/" + char }), null);
  }
  for (const patch of [{ command: "\ud800\n\udc00" }, { command: "" }, { command: "x".repeat(2001) }, { cwd: "x".repeat(301) },
    { cwd: "/\n" }, { agent: "other" }, { extra: true }]) assert.equal(view(patch), null);
  assert.equal(autoApprovable(shell.tool, { ...shell.args, command: "ls" }), false);
});

test("history requires a session, orders decisions and survives invalid stored actions", async t => {
  const { request, sql, history, policy, propose, pending, agentId } = await policyAccount(t);
  await refused(await request("history", { method: "GET" }), 401, "unauthorized");
  await pending(payment);
  await ok(await policy(limits));
  const { id } = await propose();
  const owner = sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id;
  const insert = sql.prepare(`INSERT INTO staging_proposals
    (id, tool, args_json, action_hash, summary, status, created_at, expires_at, decided_by, decided_at, owner_approver_id)
    VALUES (?, 'payments.send', ?, 'hash', 'summary', ?, 1, 2, ?, ?, '${owner}')`);
  // Another approver's decisions never appear in this History.
  addApprover(sql, "other");
  sql.prepare(`INSERT INTO staging_proposals (id, tool, args_json, action_hash, summary, status, created_at, expires_at, decided_at, owner_approver_id)
    VALUES ('foreign', 'payments.send', ?, 'hash', 'summary', 'rejected', 1, 2, 99, 'other')`).run(JSON.stringify(payment.args));
  insert.run("broken", "{", "expired", null, 4);
  insert.run("no", JSON.stringify(payment.args), "rejected", "rejected", 3);
  insert.run("yes", JSON.stringify(payment.args), "redeemed", "passkey", 2);
  const rows = await ok(await history());
  assert.deepEqual(rows.map(r => [r.id, r.decidedBy]), [[id, "Automatic: Payments rule"], ["broken", "expired"], ["no", "rejected"], ["yes", "another approver"]]);
  assert.equal(rows[1].title, "Unknown action");
  assert.equal(rows[0].agentId, agentId());
  assert.equal(rows[0].title, "Send a payment");
  for (let i = 0; i < 31; i++) insert.run(String(i), "{}", "expired", null, 10 + i);
  assert.equal((await ok(await history())).length, 30);
});

async function presenceAccount(t, turnsOnly = false, elapsed = 12000) {
  const ctx = await policyAccount(t);
  const { sql, request, propose } = ctx;
  const owner = sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id;
  const device = newAgent(sql, "companion");
  sql.prepare("INSERT INTO staging_companions VALUES (?, ?)").run(device.id, owner);
  const session = randomBytes(32).toString("base64url");
  sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)").run(hash(session), owner, Date.now(), Date.now() + 300000);
  const browser = (route, body) => request("approval/" + route, { key: null, cookie: "__Host-pg_session=" + session, body });
  const proposal = await propose({ ...payment, requirePresence: true });
  const { id } = proposal;
  const start = () => browser("start", { proposalId: id, credentialId: credential.id });
  const { nonce, expiresAt, approverName, plan } = await ok(await request("agent/presence/start", { key: device.key, body: turnsOnly ? { id, turnsOnly } : { id } }));
  sql.prepare("UPDATE staging_presence SET created_at = created_at - ? WHERE id = ?").run(elapsed, nonce);
  assert.equal(approverName, sql.prepare("SELECT name FROM staging_approvers WHERE id = ?").get(owner).name);
  const result = { method: "smartspectra", liveSignal: true, attention: "ok", completedAt: Date.now(),
    challenge: plan.map(action => ({ action, side: action === "close-eyes" ? null : action.slice(5),
      cueDelayMs: 1000, reactionMs: 450 })) };
  const submit = (patch = {}, key = device.key) => request("agent/presence/finish", { key, body: { id, nonce, result, ...patch } });
  const receipts = () => sql.prepare("SELECT count(*) AS n FROM approval_receipts").get().n;
  return { ...ctx, session, device, browser, proposal, start, submit, id, nonce, result, expiresAt, receipts };
}

test("finish rejects plan mismatch, wrong side and out-of-window timing", async t => {
  // Force an eye step and both turn directions for deterministic boundary coverage.
  const uuid = crypto.randomUUID.bind(crypto);
  t.mock.method(crypto, "randomUUID", () => "00000000" + uuid().slice(8));
  const { submit, result } = await presenceAccount(t);
  assert.deepEqual(result.challenge.map(step => step.action), ["close-eyes", "turn-left", "turn-right"]);
  const attempt = async challenge => refused(await submit({ result: { ...result, challenge } }), 409, "presence_refused");
  const [a, b, c] = result.challenge;
  await attempt([b, a, c]);
  await attempt([a, b]);
  for (const step of result.challenge) {
    const eye = step.action === "close-eyes";
    const change = fields => attempt(result.challenge.map(s => s === step ? { ...s, ...fields } : s));
    await change({ side: step.side === "left" ? "right" : "left" });
    for (const reactionMs of eye ? [229, 1321] : [179, 2021]) await change({ reactionMs });
    for (const cueDelayMs of eye ? [999, 4001] : [999, 5001]) await change({ cueDelayMs });
  }
  a.reactionMs = 230;
  b.reactionMs = 180;
  c.reactionMs = 2020;
  await ok(await submit());
});

test("instant submission fails even at minimum turn timings", async t => {
  const { submit, result } = await presenceAccount(t, true, 0);
  for (const step of result.challenge) step.reactionMs = 200;
  await refused(await submit(), 409, "presence_refused");
});

test("elapsed time covers countdown, reported timings and minimum returns within two seconds", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { submit, result } = await presenceAccount(t, true, 0);
  for (const step of result.challenge) step.cueDelayMs = 3000;
  // 3000 + 3 * (3000 + 450 + 500 + 150) = 15300.
  t.mock.timers.tick(13299);
  await refused(await submit(), 409, "presence_refused");
  t.mock.timers.tick(1);
  await ok(await submit());
});

test("legacy bearer without a session cannot finish a presence challenge", async t => {
  const { request, submit, start, sql } = await presenceAccount(t);
  await ok(await submit());
  const { id } = await ok(await start());
  sql.prepare("UPDATE approval_passkeys SET user_handle = ?").run(userHandle);
  await refused(await request("approval/finish", { body: { id } }), 404, "unavailable");
});

for (const end of ["reject", "expire"]) {
  test(`${end} clears presence timings immediately`, async t => {
    const { sql, submit, browser, agent, id } = await presenceAccount(t);
    await ok(await submit());
    if (end === "reject") await ok(await browser("reject", { proposalId: id }));
    else {
      sql.exec("UPDATE staging_proposals SET expires_at = 0");
      assert.equal((await ok(await agent("status", { id }))).status, "expired");
    }
    assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_presence").get().n, 0);
  });
}

test("scheduled cleanup removes at most 100 expired proposal attempts per run", async t => {
  const { sql, submit, env } = await presenceAccount(t);
  await ok(await submit());
  sql.exec(`UPDATE staging_proposals SET expires_at = 0;
    WITH RECURSIVE copies(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM copies WHERE i < 100)
    INSERT INTO staging_presence(id, proposal_id, action_hash, agent_id, approver_id, created_at, expires_at)
    SELECT i, proposal_id, action_hash, agent_id, approver_id, created_at, 0 FROM staging_presence, copies`);
  for (const remaining of [1, 0]) {
    await staging.scheduled({}, env);
    assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_presence").get().n, remaining);
  }
});

test("presence required without a record refuses approval and writes no receipt", async t => {
  const { start, receipts } = await presenceAccount(t);
  await refused(await start(), 409, "presence_required");
  assert.equal(receipts(), 0);
});

test("presence nonce is single use even under concurrent resubmission", async t => {
  const { submit } = await presenceAccount(t);
  assert.deepEqual((await Promise.all([submit(), submit()])).map(r => r.status).sort(), [200, 409]);
});

test("presence nonce expires after 120 seconds", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { submit, expiresAt, result } = await presenceAccount(t);
  assert.equal(expiresAt - Date.now(), 120000);
  t.mock.timers.tick(120001);
  await refused(await submit({ result: { ...result, completedAt: Date.now() } }), 409, "presence_refused");
});

test("presence nonce refuses another proposal with identical digest and another approver", async t => {
  const { sql, propose, submit, result } = await presenceAccount(t);
  const other = await propose({ ...payment, requirePresence: true });
  await refused(await submit({ id: other.id }), 409, "presence_refused");
  const device = newAgent(sql, "companion");
  sql.exec("INSERT INTO staging_approvers VALUES ('other', 'Other', 1, NULL)");
  sql.prepare("INSERT INTO staging_companions VALUES (?, 'other')").run(device.id);
  await refused(await submit({}, device.key), 409, "presence_refused");
  await refused(await submit({ result: { ...result, liveSignal: false } }), 409, "presence_refused");
  await refused(await submit({ result: { ...result, pulseBpm: 73 } }), 409, "presence_refused");
  await ok(await submit());
});

test("low attention spends the nonce and leaves the proposal pending", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { start, submit, id, agent, receipts, result } = await presenceAccount(t, false, 0);
  await refused(await submit({ result: { ...result, attention: "low" } }), 409, "presence_refused");
  t.mock.timers.tick(12000);
  await refused(await submit(), 409, "presence_refused");
  await refused(await start(), 409, "presence_required");
  assert.equal((await ok(await agent("status", { id }))).status, "pending");
  assert.equal(receipts(), 0);
});

test("presence overrides matching policy on REST and both MCP tools, including the €100 boundary", async t => {
  const { policy, propose, env, sql, linkAgent } = await policyAccount(t);
  await ok(await policy({ ...limits, maxAmountMinor: 10000, dailyLimitMinor: 50000 }));
  assert.equal((await propose({ ...payment, requirePresence: true })).requirePresence, true);
  const owner = sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id;
  const client = mcp(env, linkAgent(owner, newAgent(sql, "payments")).key);
  for (const [name, args] of [["request_payment_approval", { amountMinor: 1234, recipient: payment.args.recipient }],
    ["request_human_approval", { action: payment.tool, args: payment.args }]]) {
    const response = await client.tool(name, { ...args, requirePresence: true });
    assert.equal(response.structuredContent.requirePresence, true);
    assert.equal(response.structuredContent.autoApproved, undefined);
  }
  const at = amountMinor => propose({ ...payment, requirePresence: false, args: { ...payment.args, amountMinor } });
  assert.equal((await at(10000)).requirePresence, true);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_proposals WHERE status = 'pending'").get().n, 4);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM approval_receipts").get().n, 0);
  assert.equal((await at(9999)).autoApproved, true);
});

function authenticator(sql, id = credential.id) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, "base64url")], [-3, Buffer.from(y, "base64url")]]));
  sql.prepare("UPDATE approval_passkeys SET public_key = ?, counter = 0 WHERE id = ?").run(Buffer.from(cose).toString("base64url"), id);
  return challenge => {
    const data = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin }));
    const auth = Buffer.concat([createHash("sha256").update(rpID).digest(), Buffer.from([5, 0, 0, 0, 1])]);
    const signature = sign("sha256", Buffer.concat([auth, createHash("sha256").update(data).digest()]), privateKey);
    return { type: "public-key", id, rawId: id, clientExtensionResults: {},
      response: { clientDataJSON: data.toString("base64url"), authenticatorData: auth.toString("base64url"), signature: signature.toString("base64url") } };
  };
}

test("passkey binds digest, presence id and result hash and issues exact signed steps", async t => {
  const { start, submit, id, nonce, sql, browser, agent, proposal, receipts, result, request } = await presenceAccount(t);
  const assertion = authenticator(sql);
  await ok(await submit());
  const challenge = await ok(await start());
  const sha = value => createHash("sha256").update(canonicalJSON(value)).digest("base64url");
  const base = ["pulsegate-presence-v1", challenge.id, proposal.digest];
  const expected = sha([...base, nonce, sha(result)]);
  assert.equal(challenge.options.challenge, expected);
  const finish = value => browser("finish", { id: challenge.id, response: assertion(value) });
  await refused(await finish(sha(base)), 403, "passkey_or_approval_refused");
  assert.equal(receipts(), 0);
  sql.exec("CREATE TEMP TABLE legacy_attempt AS SELECT * FROM staging_presence");
  const verifiedAt = sql.prepare("SELECT used_at FROM staging_presence").get().used_at;
  await ok(await finish(expected));
  assert.equal(receipts(), 1);
  const { token } = await ok(await agent("status", { id }));
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_presence").get().n, 0);
  const claim = { method: "smartspectra", challenge: result.challenge.map(step => step.action), verifiedAt };
  assert.deepEqual(decodeJwt(token).presence, claim);
  const dir = await mkdtemp(join(tmpdir(), "presence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jwks = join(dir, "jwks.json"), receipt = join(dir, "receipt.jwt");
  await writeFile(jwks, JSON.stringify(await ok(await request(jwksPath, publicGet))));
  await writeFile(receipt, token, { mode: 0o600 });
  const cli = spawnSync(process.execPath, ["scripts/verify-receipt.mjs", receipt, "--jwks", jwks, "--issuer", origin, "--require-presence"],
    { encoding: "utf8" });
  assert.equal(cli.status, 0);
  assert.deepEqual(JSON.parse(cli.stdout).presence, claim);
  // Simulate approval before the cleanup migration, redemption after it.
  sql.exec("INSERT INTO staging_presence SELECT * FROM legacy_attempt");
  await ok(await agent("redeem", { ...payment, id, token }));
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_presence").get().n, 0);
});

test("accepted presence allows a 180 second phone handoff from acceptance", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { sql, start, submit, result, browser, receipts } = await presenceAccount(t);
  const assertion = authenticator(sql);
  t.mock.timers.tick(90000);
  const saved = await ok(await submit({ result: { ...result, completedAt: Date.now() } }));
  assert.equal(saved.expiresAt, Date.now() + 180000);
  t.mock.timers.tick(179999);
  const { id, options } = await ok(await start());
  await ok(await browser("finish", { id, response: assertion(options.challenge) }));
  assert.equal(receipts(), 1);
  await refused(await start(), 409, "approval_unavailable");
});

test("proposal expiry caps acceptance and takes priority over presence errors", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { sql, start, submit } = await presenceAccount(t);
  sql.prepare("UPDATE staging_proposals SET expires_at = ?").run(Date.now() + 90000);
  assert.equal((await ok(await submit())).expiresAt, Date.now() + 90000);
  t.mock.timers.tick(90000);
  await refused(await start(), 409, "approval_unavailable");
});

test("an expired check is distinct from a missing check even after another proposal starts", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { submit, start, propose, device, request } = await presenceAccount(t);
  await ok(await submit());
  t.mock.timers.tick(180000);
  const other = await propose({ ...payment, requirePresence: true });
  await ok(await request("agent/presence/start", { key: device.key, body: { id: other.id } }));
  await refused(await start(), 409, "presence_expired");
});

for (const prefix of ["00000000", "80000000"]) {
  test("turns only binds the alternating plan and audits it for " + prefix, async t => {
    const uuid = crypto.randomUUID.bind(crypto);
    t.mock.method(crypto, "randomUUID", () => prefix + uuid().slice(8));
    const { submit, start, sql, result } = await presenceAccount(t, true);
    const [a, b, c] = result.challenge;
    assert.deepEqual([a.action, b.action, c.action], prefix === "00000000"
      ? ["turn-left", "turn-right", "turn-left"] : ["turn-right", "turn-left", "turn-right"]);
    await refused(await submit({ result: { ...result, challenge: [b, a, b] } }), 409, "presence_refused");
    await ok(await submit());
    assert.deepEqual(JSON.parse(sql.prepare("SELECT result_json FROM staging_presence").get().result_json), { ...result, plan: "turns" });
    await ok(await start());
  });
}

test("a superseded check at passkey finish requires a fresh check and permits a new prompt", async t => {
  const { sql, browser, start, submit, result, device, request, id, receipts } = await presenceAccount(t);
  const assertion = authenticator(sql);
  await ok(await submit());
  const first = await ok(await start());
  const { nonce, plan } = await ok(await request("agent/presence/start", { key: device.key, body: { id, turnsOnly: true } }));
  await refused(await browser("finish", { id: first.id, response: assertion(first.options.challenge) }), 409, "presence_required");
  assert.equal(receipts(), 0);
  sql.prepare("UPDATE staging_presence SET created_at = created_at - 12000 WHERE id = ?").run(nonce);
  const challenge = plan.map(action => ({ action, side: action.slice(5), cueDelayMs: 1000, reactionMs: 450 }));
  await ok(await submit({ nonce, result: { ...result, challenge } }));
  const next = await ok(await start());
  await ok(await browser("finish", { id: next.id, response: assertion(next.options.challenge) }));
  assert.equal(receipts(), 1);
});

test("accepted presence expires during the ceremony without a receipt", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { sql, start, submit, browser, receipts } = await presenceAccount(t);
  const assertion = authenticator(sql);
  await ok(await submit());
  const { id, options } = await ok(await start());
  t.mock.timers.tick(180000);
  await refused(await browser("finish", { id, response: assertion(options.challenge) }), 409, "presence_expired");
  assert.equal(receipts(), 0);
});

test("a second account cannot sign the first account's accepted presence", async t => {
  const { sql, request, submit, id, start, session, device } = await presenceAccount(t);
  const name = sql.prepare("SELECT name FROM staging_approvers").get().name;
  const view = value => request("proposal", { key: null, cookie: "__Host-pg_session=" + value, body: { id } }).then(ok);
  const pending = await ok(await request("agent/pending", { key: device.key, body: {} }));
  assert.equal(pending[0].approverName, name);
  const status = await ok(await request("agent/status", { key: device.key, body: { id, observeOnly: true } }));
  assert.equal(status.approverName, name);
  await ok(await submit());
  sql.exec("INSERT INTO staging_approvers VALUES ('second', 'Second', 1, NULL)");
  const value = randomBytes(32).toString("base64url");
  sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at, revoked_at) VALUES (?, 'second', ?, ?, NULL)").run(hash(value), Date.now(), Date.now() + 60000);
  const second = randomBytes(32).toString("base64url");
  sql.prepare("INSERT INTO approval_passkeys (id, user_handle, public_key, counter, revoked_at, approver_id) VALUES (?, ?, ?, 0, NULL, 'second')").run(second, second, credential.publicKey);
  const mine = await view(session);
  assert.equal(mine.waitingFor, undefined);
  assert.equal(mine.presenceReady, true);
  // The second account cannot read or start the first account's proposal at all.
  const mismatch = await request("proposal", { key: null, cookie: "__Host-pg_session=" + value, body: { id } });
  await refused(mismatch, 404, "unavailable");
  const denied = await request("approval/start", { cookie: "__Host-pg_session=" + value, key: null,
    body: { proposalId: id, credentialId: second } });
  await refused(denied, 404, "unavailable");
  await ok(await start());
});

test("an expired own presence reads as presenceExpired, never as ready", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { request, submit, id, session } = await presenceAccount(t);
  const view = () => request("proposal", { key: null, cookie: "__Host-pg_session=" + session, body: { id } }).then(ok);
  assert.equal((await view()).presenceReady, undefined);
  await ok(await submit());
  assert.equal((await view()).presenceReady, true);
  t.mock.timers.tick(180001);
  const expired = await view();
  assert.equal(expired.presenceReady, undefined);
  assert.equal(expired.presenceExpired, true);
});

test("presence expiry between verification and receipt insert leaves counter and challenge untouched", async t => {
  const { sql, env, start, submit, browser, receipts } = await presenceAccount(t);
  const assertion = authenticator(sql);
  await ok(await submit());
  const { id, options } = await ok(await start());
  const prepare = env.DB.prepare;
  env.DB.prepare = query => {
    if (query.includes("INSERT INTO approval_receipts")) sql.exec("UPDATE staging_presence SET expires_at = 0");
    return prepare(query);
  };
  await refused(await browser("finish", { id, response: assertion(options.challenge) }), 403, "passkey_or_approval_refused");
  assert.equal(receipts(), 0);
  assert.equal(sql.prepare("SELECT counter FROM approval_passkeys").get().counter, 0);
  assert.equal(sql.prepare("SELECT status FROM challenges").get().status, "pending");
});

test("reject validates reason and note before deciding", async t => {
  const { id, browser, sql } = await presenceAccount(t);
  const reject = fields => browser("reject", { proposalId: id, ...fields });
  await refused(await reject({ reason: "unknown" }), 400, "invalid_reason");
  await refused(await reject({ note: "x".repeat(201) }), 400, "invalid_note");
  sql.prepare("UPDATE staging_proposals SET expires_at = 0 WHERE id = ?").run(id);
  await refused(await reject({ reason: "other" }), 409, "approval_unavailable");
});

test("rejection notes strip bidi overrides and zero-width spaces", async t => {
  const { id, browser, agent } = await presenceAccount(t);
  await ok(await browser("reject", { proposalId: id, note: "Check \u202Ethe\u200B amount" }));
  assert.equal((await ok(await agent("status", { id }))).rejectNote, "Check the amount");
});

test("signed-in rejection records the approver and explains the decision to history and the agent", async t => {
  const { id, browser, agent, receipts, request, cookie, sql, env, history, agentKey } = await presenceAccount(t);
  const owner = sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id;
  const rejectReason = "wrong_amount", rejectNote = "x".repeat(200);
  await ok(await browser("reject", { proposalId: id, reason: rejectReason, note: " \u0000" + rejectNote + "\n ", decidedBy: "spoof" }));
  await refused(await browser("reject", { proposalId: id, reason: "other" }), 409, "approval_unavailable");
  const row = sql.prepare("SELECT decided_by, reject_reason, reject_note FROM staging_proposals WHERE id = ?").get(id);
  assert.deepEqual({ ...row }, { decided_by: owner, reject_reason: rejectReason, reject_note: rejectNote });
  assert.equal(receipts(), 0);
  const status = await ok(await agent("status", { id }));
  const decision = { status: "rejected", rejectReason, rejectNote };
  assert.deepEqual(status, { ...decision, expiresAt: status.expiresAt });
  const result = await mcp(env, agentKey()).tool("get_approval_status", { id });
  assert.deepEqual(result.structuredContent, decision);
  const detail = () => request("history/" + id, { cookie, method: "GET" });
  const record = await ok(await detail());
  assert.equal(record.decidedBy, "you");
  assert.equal(record.rejectReason, rejectReason);
  assert.equal(record.rejectNote, rejectNote);
  const [summary] = await ok(await history());
  assert.equal(summary.decidedBy, "rejected");
  assert.ok(!("rejectNote" in summary) && !("rejectReason" in summary));
  sql.prepare("UPDATE staging_proposals SET decided_by = 'rejected' WHERE id = ?").run(id);
  assert.equal((await ok(await detail())).decidedBy, "rejected");
  sql.prepare("UPDATE staging_proposals SET decided_by = 'someone_else' WHERE id = ?").run(id);
  assert.equal((await ok(await detail())).decidedBy, "another approver");
});

test("default required tiers reach the companion queue without exposing non-payment arguments", async t => {
  const { agent, queueCalls } = await setup(t);
  for (const [tool, args] of [["payments.refund", { amountMinor: 10000, currency: "EUR", chargeId: "ch_123456" }],
    ["data.delete", { resource: "orders", count: 200, environment: "production" }],
    ["access.grant", { role: "admin", user: "ops@example.test" }], [shell.tool, shell.args]]) {
    const p = await ok(await agent("propose", { tool, args, requirePresence: false }));
    assert.equal(p.requirePresence, true);
    assert.deepEqual(queueCalls.at(-1), ["upsert", { id: p.id, tool, summary: p.summary, expiresAt: p.expiresAt, requirePresence: true }]);
  }
});

test("newer low result invalidates an older pass", async t => {
  const { sql, request, device, id, start, submit, result, receipts } = await presenceAccount(t);
  await ok(await submit());
  const { nonce } = await ok(await request("agent/presence/start", { key: device.key, body: { id } }));
  await refused(await submit({ nonce, result: { ...result, attention: "low", liveSignal: false, challenge: [] } }),
    409, "presence_refused");
  const low = sql.prepare("SELECT used_at, result_hash FROM staging_presence WHERE id = ?").get(nonce);
  assert.ok(low.used_at);
  assert.equal(low.result_hash, null);
  await refused(await start(), 409, "presence_required");
  assert.equal(receipts(), 0);
});

test("a revoked device cannot authorize approval with its earlier pass", async t => {
  const { sql, device, start, submit, receipts } = await presenceAccount(t);
  await ok(await submit());
  sql.prepare("UPDATE staging_agents SET revoked_at = ? WHERE id = ?").run(Date.now(), device.id);
  await refused(await start(), 409, "presence_required");
  assert.equal(receipts(), 0);
});

for (const change of ["DELETE FROM staging_companions", "UPDATE staging_agents SET revoked_at = 1"]) {
  test("receipt insert rechecks device link after passkey verification: " + change, async t => {
    const { sql, env, start, submit, browser, receipts } = await presenceAccount(t);
    const assertion = authenticator(sql);
    await ok(await submit());
    const { id, options } = await ok(await start());
    const prepare = env.DB.prepare;
    env.DB.prepare = query => {
      if (query.includes("INSERT INTO approval_receipts")) sql.exec(change);
      return prepare(query);
    };
    await refused(await browser("finish", { id, response: assertion(options.challenge) }), 403, "passkey_or_approval_refused");
    assert.equal(receipts(), 0);
  });
}

test("three starts per device and proposal per rolling two minutes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { sql, request, id, device, propose, submit, start } = await presenceAccount(t);
  await ok(await submit());
  await ok(await start()); // pruning must also work with a challenge reference
  const mint = () => request("agent/presence/start", { key: device.key, body: { id } });
  const count = () => sql.prepare("SELECT count(*) AS n FROM staging_presence WHERE proposal_id = ?").get(id).n;
  for (let i = 1; i < 3; i++) await ok(await mint());
  await refused(await mint(), 429, "nonce_limit");
  assert.equal(count(), 3);
  const other = await propose({ ...payment, requirePresence: true });
  await ok(await request("agent/presence/start", { key: device.key, body: { id: other.id } }));
  t.mock.timers.tick(120000);
  for (let i = 0; i < 3; i++) await ok(await mint());
  await refused(await mint(), 429, "nonce_limit");
  t.mock.timers.tick(180000);
  await refused(await mint(), 409, "presence_refused");
  assert.equal(count(), 0);
});

test("session reject falls through to the linked passkey-only challenge", async t => {
  const { browser, propose, agent, sql } = await presenceAccount(t);
  const { id: proposalId } = await propose();
  const { id } = await ok(await browser("start", { proposalId, credentialId: credential.id }));
  await ok(await browser("reject", { proposalId, id, reason: "not_now", note: "Later" }));
  const row = sql.prepare("SELECT decided_by, reject_reason, reject_note FROM staging_proposals WHERE id = ?").get(proposalId);
  assert.equal(row.decided_by, sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id);
  assert.equal(row.reject_reason, "not_now");
  assert.equal(row.reject_note, "Later");
  assert.equal((await ok(await agent("status", { id: proposalId }))).status, "rejected");
});

test("staging refuses redemption without a required presence claim", async t => {
  const { sql, agent, id } = await approveProposal(t);
  const { token } = await ok(await agent("status", { id }));
  sql.prepare("UPDATE staging_proposals SET require_presence = 1 WHERE id = ?").run(id);
  await refused(await agent("redeem", { id, token, ...payment }), 409, "receipt_refused");
});

test("presence rejects extra step fields", async t => {
  const { submit, result } = await presenceAccount(t);
  result.challenge[0].duration = 12001;
  assert.equal((await submit()).status, 409);
  delete result.challenge[0].duration;
  await ok(await submit());
});

test("policy overview matches the enforced payment and refund boundary", async t => {
  const { overview, policy, propose, request } = await policyAccount(t);
  await refused(await request("policy?overview=1", { method: "GET" }), 401, "unauthorized");
  const { guide, rules } = await ok(await overview());
  assert.deepEqual(rules, await ok(await policy()));
  assert.deepEqual(guide.rows.map(row => row.live), [false, true, false, true, true, false, false]);
  assert.equal(guide.requested.live, true);
  for (const { tool, args } of [payment, { tool: "payments.refund", args: { currency: "EUR", chargeId: "ch_123456" } }]) {
    for (const delta of [-1, 0, 1]) {
      const result = await propose({ tool, args: { ...args, amountMinor: guide.maxPayment + delta } });
      assert.equal(Boolean(result.requirePresence), delta >= 0);
    }
  }
});

test("a repeated action cannot complete a live check", async t => {
  const { submit, result } = await presenceAccount(t);
  result.challenge[0] = result.challenge[1];
  await refused(await submit(), 409, "presence_refused");
});

test("browser misses return an HTML 404 while API misses stay JSON", async t => {
  const { env } = await setup(t);
  const get = path => staging.fetch(new Request(origin + path, { headers: { Accept: "text/html" } }), env, {});
  const page = await get("/missing");
  assert.equal(page.status, 404);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(await page.text(), /Page not found/);
  assert.match((await get("/api/missing")).headers.get("content-type"), /json/);
});

test("first payment is scoped to the receipt owner and case-insensitive recipient", async t => {
  const { policy, propose, request, cookie, sql, linkAgent } = await policyAccount(t);
  const view = async (action, session = cookie) => {
    const { id } = await propose({ ...action, requireHuman: true });
    return ok(await request("proposal", { cookie: session, key: null, body: { id } }));
  };
  assert.equal((await view(payment)).firstPayment, true);
  await ok(await policy(limits));
  assert.equal((await propose()).status, "approved");
  const repeat = await view(payment);
  assert.equal(repeat.firstPayment, false);
  assert.equal(repeat.automaticLimit, limits.maxAmountMinor);
  assert.equal((await view({ ...payment, args: { ...payment.args, recipient: payment.args.recipient.toUpperCase() } })).firstPayment, false);
  sql.exec("INSERT INTO staging_approvers VALUES ('other', 'Other', 1, NULL)");
  const other = randomBytes(32).toString("base64url");
  sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at, revoked_at) VALUES (?, 'other', ?, ?, NULL)").run(hash(other), Date.now(), Date.now() + 60000);
  assert.equal((await view({ ...payment, args: { ...payment.args, recipient: "new@example.org" } })).firstPayment, true);
  // The same recipient is a first payment for another approver, once the agent proposes to them.
  linkAgent("other");
  assert.equal((await view(payment, "__Host-pg_session=" + other)).firstPayment, true);
});

test("local seed refuses remote flags and non-local origins", async () => {
  const { checkLocal } = await import("../scripts/seed-local.mjs");
  assert.throws(() => checkLocal(["--remote"], "http://localhost:8787"), /Local only/);
  for (const origin of [undefined, "https://example.org", "http://localhost:8787@example.org"])
    assert.throws(() => checkLocal([], origin), /Local only/);
});

test("History details identify the deciding approver, limit fields, paginate seeded decisions and stay with the owner", async (t) => {
  const { sample, seedSql } = await import("../scripts/seed-local.mjs");
  const { sql, request, cookie } = await policyAccount(t);
  const now = Date.now();
  const data = await sample(now);
  const script = seedSql(data, now);
  sql.exec(script);
  sql.exec(script);
  assert.equal(sql.prepare("SELECT passkey_id FROM staging_sessions WHERE token_hash = ?")
    .get(hash(data.sessions[1].id)).passkey_id, data.passkeys[1].id);
  const devices = await ok(await request("devices", { method: "GET", cookie }));
  assert.equal(devices.sessions.length, 2);
  assert.equal(devices.passkeys.length, 2);
  assert.deepEqual(devices.companions, data.companions);
  const get = (path, session = cookie) => request("history" + path, { method: "GET", cookie: session, key: null });
  const path = "/" + data.history[0].id;
  await refused(await get(path, null), 401, "unauthorized");
  await refused(await get("/missing"), 404, "not_found");
  await refused(await get("/" + data.pending[0].id), 404, "not_found");
  await refused(await get("?before=1"), 400, "invalid_request");
  await refused(await get("?beforeId=abc"), 400, "invalid_request");
  const first = await get("");
  assert.equal(first.headers.get("X-Has-More"), "true");
  const list = await ok(first);
  assert.equal(list.length, 30);
  const last = list.at(-1);
  const more = await ok(await get("?before=" + last.decidedAt + "&beforeId=" + last.id));
  assert.equal(new Set([...list, ...more].map((r) => r.id)).size, 45);
  assert.equal(list[0].decidedBy, "you");
  const p = data.history[0];
  sql.prepare("UPDATE staging_proposals SET token='secret-approval',token_taken_at=1 WHERE id=?").run(p.id);
  const response = await get(path);
  const body = await response.text();
  for (const secret of [
    "token",
    "jti",
    "challenge_id",
    "secret-approval",
    p.record.id + "-sample",
    "seed-check-" + p.id,
    p.hash,
    "args",
    "passkey",
    "presence_id",
    "result_json",
  ])
    assert.ok(!body.includes(secret), secret);
  const detail = JSON.parse(body);
  for (const key of [
    "title",
    "summary",
    "risk",
    "facts",
    "status",
    "agentId",
    "agentName",
    "createdAt",
    "decidedAt",
    "expiresAt",
    "usedAt",
    "requirePresence",
    "presenceCompleted",
    "record",
    "actionFingerprint",
    "decidedBy",
  ])
    assert.deepEqual(detail[key], p[key], key);
  const rule = await ok(await get("/" + data.history[3].id));
  assert.deepEqual(rule.rule, {
    label: "Payments rule",
    currentLabelOnly: false,
    maxAmountMinor: 5000,
    dailyLimitMinor: 10000,
  });
  assert.equal(rule.record.used, false);
  for (const index of [1, 2]) {
    const row = await ok(await get("/" + data.history[index].id));
    assert.equal(row.decidedBy, row.status);
    assert.equal(row.presenceCompleted, false);
    assert.equal(row.record, null);
  }
  sql.exec(
    "INSERT INTO staging_approvers VALUES ('other','Second reviewer',1,NULL); UPDATE approval_receipts SET approver_id='other'",
  );
  assert.equal((await ok(await get("")))[0].decidedBy, "Second reviewer");
  assert.equal((await ok(await get(path))).decidedBy, "Second reviewer");
  const second = randomBytes(32).toString("base64url");
  sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at, revoked_at) VALUES (?, 'other', ?, ?, NULL)").run(hash(second), now, now + 60000);
  const other = "__Host-pg_session=" + second;
  // History is the owner's: the other approver's session sees none of these requests.
  await refused(await get(path, other), 404, "not_found");
  assert.deepEqual(await ok(await get("", other)), []);
  sql.exec("UPDATE staging_proposals SET decided_at=1 WHERE status<>'pending'");
  const tied = await ok(await get(""));
  const older = await ok(await get("?before=1&beforeId=" + tied.at(-1).id));
  assert.equal(new Set([...tied, ...older].map((row) => row.id)).size, 45);
  sql.exec("DELETE FROM staging_policy_rules");
  const legacy = await ok(await get("/" + data.history[3].id));
  assert.equal(legacy.rule.currentLabelOnly, true);
  assert.equal(legacy.rule.dailyLimitMinor, null);
  sql.exec("UPDATE approval_receipts SET approver_id=NULL");
  assert.equal((await ok(await get(path))).decidedBy, "another approver");
});

const deviceWrites = ["session/revoke", "sessions/revoke-others", "passkey/rename", "passkey/remove", "companion/unlink"];

test("devices require a browser session even with a migration key", async t => {
  const { request } = await setup(t);
  await refused(await request("devices", { method: "GET" }), 401, "unauthorized");
  for (const path of deviceWrites) await refused(await request("devices/" + path), 401, "unauthorized");
});

test("device metadata stores only a coarse browser label and throttles last seen writes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { sql, request, signin } = await account(t);
  const { response } = await signin("Mozilla/5.0 (iPhone) Version/18.0 Safari/604.1 private-marker");
  const cookie = response.headers.get("set-cookie").split(";")[0];
  assert.equal(sql.prepare("SELECT user_agent_label FROM staging_sessions").get().user_agent_label, "Safari on iPhone");
  assert.equal(sql.prepare("SELECT last_used_at FROM approval_passkeys").get().last_used_at, Date.now());
  const changes = () => sql.prepare("SELECT total_changes() AS n").get().n;
  const use = () => request("session", { method: "GET", cookie }).then(ok);
  const before = changes();
  await use();
  t.mock.timers.tick(299999);
  await use();
  assert.equal(changes(), before + 1);
  t.mock.timers.tick(1);
  await Promise.all([use(), use()]);
  assert.equal(changes(), before + 2);
  assert.equal(sql.prepare("SELECT last_seen_at FROM staging_sessions").get().last_seen_at, Date.now());
});

async function deviceAccount(t) {
  const ctx = await policyAccount(t);
  const { sql, request, cookie } = ctx;
  const other = newAgent(sql, "companion");
  const own = newAgent(sql, "companion");
  sql.exec("INSERT INTO staging_approvers VALUES ('other','Other',1,NULL)");
  const owner = fixture.userHandle;
  for (const [id, agent, key] of [[owner, own, "spare"], ["other", other, "foreign"]]) {
    sql.prepare("INSERT INTO staging_companions VALUES (?, ?)").run(agent.id, id);
    sql.prepare("INSERT INTO approval_passkeys (id,user_handle,public_key,counter,approver_id) VALUES (?,?,'secret',0,?)")
      .run(key, id, id);
    sql.prepare("INSERT INTO staging_sessions (token_hash,approver_id,created_at,expires_at) VALUES (?,?,?,?)")
      .run(hash(key.repeat(10).slice(0, 43)), id, Date.now(), Date.now() + 600000);
  }
  const devices = async (path, body, session = cookie) => {
    const response = await request(path ? "devices/" + path : "devices", {
      method: path ? "POST" : "GET", body, cookie: session, key: null,
    });
    const text = await response.clone().text();
    assert.doesNotMatch(text, /token_hash|public_key|counter/);
    for (const row of sql.prepare("SELECT token_hash FROM staging_sessions").all()) assert.ok(!text.includes(row.token_hash));
    assert.ok(!text.includes(credential.publicKey));
    return response;
  };
  return { ...ctx, devices, own, other };
}

test("devices list only active owned rows and omit session and passkey secrets", async t => {
  const { devices, sql, own } = await deviceAccount(t);
  const list = await ok(await devices());
  assert.deepEqual(list.sessions.map(s => s.current), [true, false]);
  assert.deepEqual(Object.keys(list.sessions[0]).sort(), ["createdAt", "current", "expiresAt", "id", "label", "lastSeenAt"]);
  assert.deepEqual(list.passkeys.map(p => p.id).sort(), [credential.id, "spare"].sort());
  assert.deepEqual(Object.keys(list.passkeys[0]).sort(), ["createdAt", "id", "label", "lastUsedAt"]);
  assert.deepEqual(list.companions, [{ agentId: own.id, name: "companion" }]);
  sql.exec("UPDATE staging_agents SET revoked_at = 1; UPDATE staging_sessions SET expires_at = 1 WHERE last_seen_at IS NULL");
  const active = await ok(await devices());
  assert.equal(active.sessions.length, 1);
  assert.deepEqual(active.companions, []);
});

test("device writes cannot revoke, rename, remove or unlink another approver's devices", async t => {
  const { devices, other } = await deviceAccount(t);
  const foreign = () => devices(undefined, undefined, "__Host-pg_session=" + "foreign".repeat(10).slice(0, 43)).then(ok);
  const before = await foreign();
  await refused(await devices("session/revoke", { id: before.sessions[0].id }), 404, "device_unavailable");
  await refused(await devices("passkey/rename", { id: "foreign", label: "Mine" }), 404, "device_unavailable");
  await refused(await devices("passkey/remove", { id: "foreign" }), 404, "device_unavailable");
  await refused(await devices("companion/unlink", { agentId: other.id }), 404, "device_unavailable");
  await ok(await devices("sessions/revoke-others", {}));
  assert.deepEqual(await foreign(), before);
});

test("device passkey rename, remove and companion unlink require step-up", async t => {
  const { devices, own, sql } = await deviceAccount(t);
  sql.exec("UPDATE staging_sessions SET created_at = created_at - 601000");
  for (const path of deviceWrites.slice(2)) {
    await refused(await devices(path, { id: "spare", label: "Mine", agentId: own.id }), 403, "step_up_required");
  }
  await ok(await devices("sessions/revoke-others", {}));
  const { sessions } = await ok(await devices());
  assert.deepEqual(sessions.map(s => s.current), [true]);
  const response = await devices("session/revoke", { id: sessions[0].id });
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
  await ok(response);
  await refused(await devices(), 401, "unauthorized");
});

test("a revoked browser is signed out and cannot approve", async t => {
  const { devices, request } = await deviceAccount(t);
  const { sessions } = await ok(await devices());
  const cookie = "__Host-pg_session=" + "spare".repeat(10).slice(0, 43);
  const status = () => request("session", { method: "GET", cookie, key: null }).then(ok);
  assert.equal((await status()).signedIn, true);
  await ok(await devices("session/revoke", { id: sessions[1].id }));
  assert.equal((await status()).signedIn, false);
  for (const path of ["approval/start", "approval/finish"]) {
    await refused(await request(path, { key: null, cookie, body: { credentialId: credential.id } }), 401, "unauthorized");
  }
});

test("device labels strip controls and formatting and enforce length", async t => {
  const { devices } = await deviceAccount(t);
  const rename = label => devices("passkey/rename", { id: "spare", label });
  for (const label of [null, " \u200b\n", "a".repeat(41)]) await refused(await rename(label), 400, "invalid_label");
  await ok(await rename("  My\u202e\t phone  "));
  assert.equal((await ok(await devices())).passkeys.find(p => p.id === "spare").label, "My phone");
});

test("removing A from B revokes both A sessions and preserves B and legacy sessions", async t => {
  const { sql, request, devices } = await deviceAccount(t);
  async function login(key) {
    const assertion = authenticator(sql, key);
    const { id, options } = await ok(await request("session/start", { key: null }));
    const response = await request("session/finish", { key: null, body: { id, response: assertion(options.challenge) } });
    assert.deepEqual(await ok(response), { credentialId: key });
    return response.headers.get("set-cookie").split(";")[0];
  }
  const secondA = await login(credential.id);
  const b = await login("spare");
  const legacy = "__Host-pg_session=" + "spare".repeat(10).slice(0, 43);
  const list = cookie => devices(undefined, undefined, cookie);
  await ok(await list(secondA));
  await ok(await list(legacy));
  const result = await devices("passkey/remove", { id: credential.id }, b);
  assert.deepEqual(await ok(result), { ok: true });
  assert.equal(result.headers.get("set-cookie"), null);
  const removed = sql.prepare("SELECT revoked_at FROM approval_passkeys WHERE id = ?").get(credential.id);
  const rows = sql.prepare("SELECT revoked_at FROM staging_sessions WHERE passkey_id = ?").all(credential.id);
  assert.deepEqual(rows.map(row => row.revoked_at), [removed.revoked_at, removed.revoked_at]);
  await refused(await list(), 401, "unauthorized");
  await refused(await list(secondA), 401, "unauthorized");
  await ok(await list(b));
  await ok(await list(legacy));
});

test("removal skips other approvers and preserves earlier session revocations", async t => {
  const { devices, sql } = await deviceAccount(t);
  sql.prepare("UPDATE staging_sessions SET passkey_id = ?, revoked_at = CASE WHEN approver_id = 'other' THEN NULL ELSE 1 END WHERE passkey_id IS NULL")
    .run(credential.id);
  await ok(await devices("passkey/remove", { id: credential.id }));
  assert.equal(sql.prepare("SELECT revoked_at FROM staging_sessions WHERE approver_id = 'other'").get().revoked_at, null);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_sessions WHERE revoked_at = 1").get().n, 1);
});

test("session update failure rolls back passkey removal", async t => {
  const { devices, sql } = await deviceAccount(t);
  sql.exec(`CREATE TRIGGER fail_revocation BEFORE UPDATE OF revoked_at ON staging_sessions
    BEGIN SELECT RAISE(ABORT, 'session update failed'); END`);
  await refused(await devices("passkey/remove", { id: credential.id }), 503, "staging_unavailable");
  await ok(await devices());
});

test("removing the current passkey signs out and clears the session cookie", async t => {
  const { devices } = await deviceAccount(t);
  const result = await devices("passkey/remove", { id: credential.id });
  assert.deepEqual(await ok(result), { ok: true, signedOut: true });
  assert.match(result.headers.get("set-cookie"), /^__Host-pg_session=; .*Max-Age=0$/);
  await refused(await devices(), 401, "unauthorized");
});

test("refusing the last passkey leaves sessions active", async t => {
  const { devices, sql } = await deviceAccount(t);
  sql.exec("UPDATE approval_passkeys SET revoked_at = 1 WHERE id = 'spare'");
  await refused(await devices("passkey/remove", { id: credential.id }), 409, "last_passkey");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_sessions WHERE revoked_at IS NOT NULL").get().n, 0);
  await ok(await devices());
});

test("a revoked passkey blocks an otherwise active session", async t => {
  const { devices, sql } = await deviceAccount(t);
  sql.prepare("UPDATE approval_passkeys SET revoked_at = 1 WHERE id = ?").run(credential.id);
  await refused(await devices(), 401, "unauthorized");
});

test("racing removals soft revoke exactly one passkey and protect the last passkey", async t => {
  const { devices, sql } = await deviceAccount(t);
  // Keep the racing caller signed in whichever passkey is removed first.
  sql.exec("UPDATE staging_sessions SET passkey_id = NULL");
  const remove = id => devices("passkey/remove", { id });
  const results = await Promise.all([remove(credential.id), remove("spare")]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  await refused(results.find(r => r.status === 409), 409, "last_passkey");
  const { passkeys } = await ok(await devices());
  assert.equal(passkeys.length, 1);
  await refused(await remove(passkeys[0].id), 409, "last_passkey");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM approval_passkeys WHERE revoked_at IS NOT NULL").get().n, 1);
});

test("unlink stops companion live checks and leaves the agent key active", async t => {
  const { request, cookie, device, id, sql } = await presenceAccount(t);
  await ok(await request("devices/companion/unlink", { cookie, body: { agentId: device.id } }));
  await refused(await request("agent/presence/start", { key: device.key, body: { id } }), 409, "presence_refused");
  assert.equal(sql.prepare("SELECT revoked_at FROM staging_agents WHERE id = ?").get(device.id).revoked_at, null);
});

async function liveAccount(t) {
  const ctx = await policyAccount(t);
  const { id } = await ctx.propose({ ...payment, requirePresence: true });
  const start = (turnsOnly = false) => ctx.request("live/start", { cookie: ctx.cookie, body: { id, turnsOnly } });
  const submit = (nonce, cookie = ctx.cookie) => ctx.request("live/submit?nonce=" + nonce, {
    cookie, raw: "PRIVATE-CLIP", contentType: "video/mp4",
  });
  const calls = [];
  const enable = (pass = true, respond) => {
    ctx.env.LIVE_CHECK = {
      idFromName: name => name,
      get: () => ({
        async fetch(url, init) {
          calls.push({ url, schedule: JSON.parse(init.headers["X-Live-Plan"]), bytes: new TextDecoder().decode(init.body) });
          if (respond) return respond(init);
          return Response.json({ pass, reason: pass ? null : "no_face", steps: [{ reactionMs: 350 }], faceCoverage: 1 });
        },
      }),
    };
  };
  return { ...ctx, id, start, submit, enable, calls };
}

test("LiveCheck sleeps after two idle minutes", () => {
  assert.match(readFileSync("worker/container.mts", "utf8"), /sleepAfter = "2m"/);
});

test("browser verdict logs only valid guide pairs and integer source brightness", async t => {
  const info = t.mock.method(logger, "info", () => {});
  const log = t.mock.method(console, "log", () => {});
  for (const [guideErr, srcLuma, validGuide, validLuma = validGuide] of [
    ["gpu:wasm_compile,cpu:wasm_runtime", 255, true],
    ["gpu:import,cpu:fileset", 0, true],
    ["gpu:csp,cpu:webgl", 128, true],
    ["gpu:model,cpu:memory", 1, true],
    ["gpu:timeout,cpu:other", 254, true],
    ["gpu:private,cpu:other", -1, false],
    ["gpu:webgl,cpu:private", 256, false],
    ["cpu:webgl,gpu:model", 1.5, false],
    ["gpu:webgl,cpu:model private", "100", false],
    ["gpu:webgl,cpu:model" + "private".repeat(100), null, false],
    ["gpu:other", "private", false],
    ["gpu:other,cpu:csp", "0", true, false],
    ["gpu:webgl, cpu:model", 100, false, true],
  ]) {
    const { start, enable, request, cookie } = await liveAccount(t);
    enable(false, init => {
      assert.equal(new Headers(init.headers).has("X-Guide-Error"), false);
      return Response.json({ pass: false, reason: "no_face", srcLuma });
    });
    const { nonce } = await ok(await start());
    await ok(await request("live/submit?nonce=" + nonce, {
      cookie, raw: "clip", contentType: "video/mp4", guide: "load_failed", guideErr,
    }));
    const fields = info.mock.calls.at(-1).arguments[1];
    const expected = [validGuide ? guideErr : "na", validLuma ? srcLuma : "na"];
    assert.deepEqual([fields.guideErr, fields.srcLuma], expected);
    assert.ok(log.mock.calls.at(-1).arguments[0].endsWith(` guideErr=${expected[0]} srcLuma=${expected[1]}`));
  }
  for (const mock of [info.mock, log.mock]) {
    assert.doesNotMatch(JSON.stringify(mock.calls.map(call => call.arguments)), /private/);
  }
});

test("browser forwards only validated face sizes and framing flags to the live container", async t => {
  const { start, enable, request, cookie } = await liveAccount(t);
  const forwarded = [];
  enable(false, init => {
    forwarded.push([init.headers["X-Face-Size"], init.headers["X-Framed"], init.headers["X-Default-Zoom"]]);
    assert.equal(init.headers["X-Guide"], undefined);
    return Response.json({ pass: false, reason: "no_face" });
  });
  for (const [faceSize, framed, defaultZoom] of [["0.35", "1", "1"], ["0.34", "0", "0"], [undefined, "01", "01"]]) {
    const { nonce } = await ok(await start());
    await ok(await request("live/submit?nonce=" + nonce, { cookie, raw: "clip", contentType: "video/mp4", faceSize, framed, defaultZoom, guide: "timeout" }));
  }
  assert.deepEqual(forwarded, [["0.35", "1", "1"], ["na", "0", "0"], ["na", "na", "na"]]);
});

for (const guide of ["load_failed", "timeout", "no_wasm", "detect_error"]) {
  test(`browser logs guide ${guide} and default zoom in console and Sentry`, async t => {
    const { start, enable, request, cookie } = await liveAccount(t);
    const info = t.mock.method(logger, "info", () => {});
    const log = t.mock.method(console, "log", () => {});
    enable(false, () => Response.json({ pass: false, reason: "no_face" }));
    const { nonce } = await ok(await start());
    await ok(await request("live/submit?nonce=" + nonce, {
      cookie, raw: "clip", contentType: "video/mp4", framed: "1", guide, defaultZoom: "1",
    }));
    const fields = info.mock.calls.at(-1).arguments[1];
    assert.deepEqual([fields.guide, fields.defaultZoom], [guide, "1"]);
    assert.ok(log.mock.calls.at(-1).arguments[0].endsWith(" guide=" + guide + " defaultZoom=1 guideErr=na srcLuma=na"));
  });
}

test("browser schedule deterministically issues one turn on either side", async () => {
  const { browserSchedule } = await import("../dist/worker/presence.mjs");
  for (const [prefix, side] of [["00000000", "left"], ["7fffffff", "left"], ["80000000", "right"], ["ffffffff", "right"]]) {
    const nonce = prefix + "-0000-4000-8000-000000000123";
    const schedule = browserSchedule(nonce);
    assert.deepEqual(schedule, browserSchedule(nonce));
    assert.deepEqual(schedule.plan, ["turn-" + side]);
    assert.equal(schedule.cues.length, 1);
    const [cue] = schedule.cues;
    assert.equal(cue.start, 2000);
    assert.equal(cue.first - cue.prepare, 2000);
    assert.ok(cue.first >= 6500 && cue.first <= 7000);
    assert.equal(cue.second - cue.first, 2500);
    assert.equal(cue.end - cue.second, 2000);
    assert.equal(schedule.duration - cue.end, 4500);
    assert.ok(schedule.duration >= 15500 && schedule.duration <= 16000);
  }
});

test("browser verdict log has only a safe reason, rounded coverage, frame count and device class", async t => {
  const { start, enable, request, cookie } = await liveAccount(t);
  const info = t.mock.method(logger, "info", () => {});
  const log = t.mock.method(console, "log", () => {});
  for (const [userAgent, ua, reason, expected] of [
    ["iPhone OS 18", "ios", null, "pass"],
    ["Android 16", "android", "step_missed:turn-right", "step_missed:turn-right"],
    ["Other 123", "desktop", "id=123 nonce=secret", "processing_error"],
  ]) {
    enable(false, () => Response.json({ pass: !reason, reason, faceCoverage: 0.863, frames: 375, pulse: 79,
      srcLuma: 183, exposure: 1, passUsed: 2, srcW: 1280, srcH: 960, rotation: -90, reactionMs: 350, covered: 28, total: 32, lumaPerSec: Array(13).fill(255), probeErr: "parse", perSec: [30,29,21,25,25,17,0,1,0,2,29,30,15] }));
    const { nonce } = await ok(await start());
    await ok(await request("live/submit?nonce=" + nonce, { cookie, raw: "clip", contentType: "video/mp4", userAgent, guide: "ok", defaultZoom: "0", faceSize: "0.35", clientFace: "0.8", framed: "1", canvasLuma: "0", recMime: "mp4" }));
    assert.deepEqual(info.mock.calls.at(-1).arguments, ["live_check verdict", {
      reason: expected, coverage: "0.9", frames: 375, ua, bins: "28/32", perSec: "30,29,21,25,25,17,0,1,0,2,29,30,15",
      clientFace: "0.8", srcW: 1280, srcH: 960, rotation: -90, framed: "1",
      lumaPerSec: Array(13).fill(255).join(","), probeErr: "parse", canvasLuma: 0, recMime: "mp4", faceSize: "0.35", exposure: 1, pass: 2, guide: "ok", defaultZoom: "0", guideErr: "na", srcLuma: 183,
    }]);
    assert.deepEqual(log.mock.calls.at(-1).arguments, [
      `live_check verdict reason=${expected} coverage=0.9 frames=375 ua=${ua} bins=28/32 perSec=30,29,21,25,25,17,0,1,0,2,29,30,15 clientFace=0.8 srcW=1280 srcH=960 rotation=-90 framed=1 lumaPerSec=${Array(13).fill(255).join(",")} probeErr=parse canvasLuma=0 recMime=mp4 faceSize=0.35 exposure=1 pass=2 guide=ok defaultZoom=0 guideErr=na srcLuma=183`,
    ]);
  }
  assert.equal(info.mock.callCount(), 3);
  assert.equal(log.mock.callCount(), 3);
});

test("browser logs only after acceptance and reports not_accepted on a lost race", async t => {
  const { sql, start, submit, enable } = await liveAccount(t);
  const events = [];
  const info = t.mock.method(logger, "info", () => {});
  t.mock.method(console, "log", line => {
    const { count } = sql.prepare("SELECT count(*) AS count FROM staging_presence WHERE result_hash IS NOT NULL").get();
    events.push([line, count]);
  });
  const verdict = () => Response.json({ pass: true, faceCoverage: 1, frames: 480 });
  enable(true, verdict);
  assert.equal((await submit((await ok(await start())).nonce)).status, 200);
  const fields = info.mock.calls.at(-1).arguments[1];
  assert.deepEqual([fields.faceSize, fields.exposure, fields.pass], ["na", "na", "na"]);
  assert.deepEqual(events, [["live_check verdict reason=pass coverage=1.0 frames=480 ua=desktop bins=0/0 perSec= clientFace=na srcW=na srcH=na rotation=na framed=na lumaPerSec=na probeErr=na canvasLuma=na recMime=na faceSize=na exposure=na pass=na guide=na defaultZoom=na guideErr=na srcLuma=na", 1]]);
  const { nonce } = await ok(await start());
  enable(true, () => {
    sql.prepare("DELETE FROM staging_presence WHERE id = ?").run(nonce);
    return verdict();
  });
  assert.equal((await submit(nonce)).status, 409);
  assert.deepEqual(events.slice(1), [["live_check verdict reason=not_accepted coverage=1.0 frames=480 ua=desktop bins=0/0 perSec= clientFace=na srcW=na srcH=na rotation=na framed=na lumaPerSec=na probeErr=na canvasLuma=na recMime=na faceSize=na exposure=na pass=na guide=na defaultZoom=na guideErr=na srcLuma=na", 1]]);
});

test("browser legacy three-step server row still binds its receipt claim", async t => {
  const { sql, start, submit, enable, env } = await liveAccount(t);
  enable();
  const { nonce } = await ok(await start());
  await ok(await submit(nonce));
  const row = sql.prepare("SELECT * FROM current_presence").get();
  const challenge = ["turn-right", "close-eyes", "turn-left"];
  const result = canonicalJSON({ ...JSON.parse(row.result_json), challenge: challenge.map(action => ({ action })) });
  sql.prepare("UPDATE staging_presence SET result_json = ?, result_hash = ? WHERE id = ?")
    .run(result, createHash("sha256").update(result).digest("base64url"), nonce);
  const { acceptedPresence } = await import("../dist/worker/presence.mjs");
  const accepted = await acceptedPresence(env.DB, row.proposal_id, row.action_hash, row.approver_id, "challenge");
  assert.deepEqual(accepted.claim, { method: "smartspectra-server", challenge, verifiedAt: row.used_at });
});

test("browser live routes stay off and reject bearer-only starts", async t => {
  const { request, start, submit, enable, id } = await liveAccount(t);
  assert.equal((await start()).status, 404);
  assert.equal((await submit("anything")).status, 404);
  assert.equal((await request("live/start", { method: "HEAD" })).status, 404);
  enable();
  assert.equal((await request("live/start", { body: { id } })).status, 401);
});

test("browser live plan, single-use claim, minimized pass and real passkey receipt without companion", async t => {
  const { sql, request, agent, id, cookie, start, submit, enable, calls } = await liveAccount(t);
  enable();
  const { browserPlan } = await import("../dist/worker/presence.mjs");
  const { nonce, plan, cues, duration, expiresAt } = await ok(await start(true));
  assert.deepEqual(plan, browserPlan(nonce));
  assert.equal(plan.length, 1);
  assert.equal(expiresAt - sql.prepare("SELECT created_at FROM staging_presence").get().created_at, 120000);
  assert.equal(cues[0].start, 2000);
  assert.ok(duration >= 15500 && duration <= 16000);
  assert.deepEqual(await ok(await submit(nonce)), { pass: true, reason: null });
  assert.equal((await submit(nonce)).status, 409);
  assert.deepEqual(calls, [{ url: "http://live/analyze", schedule: { plan, cues, duration }, bytes: "PRIVATE-CLIP" }]);
  const row = sql.prepare("SELECT * FROM current_presence").get();
  assert.equal(JSON.parse(row.result_json).method, "smartspectra-server");
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE-CLIP|reactionMs|faceCoverage/);
  const assertion = authenticator(sql);
  const challenge = await ok(await request("approval/start", { cookie, body: { proposalId: id, credentialId: credential.id } }));
  await ok(await request("approval/finish", { cookie, body: { id: challenge.id, response: assertion(challenge.options.challenge) } }));
  const { token } = await ok(await agent("status", { id }));
  assert.deepEqual(decodeJwt(token).presence, { method: "smartspectra-server", challenge: plan, verifiedAt: row.used_at });
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_presence").get().n, 0);
});

test("browser live expiry, failure spends nonce, per-approver limit before forwarding", async t => {
  const { sql, start, submit, calls, enable } = await liveAccount(t);
  enable(false);
  const expired = await ok(await start());
  sql.prepare("UPDATE staging_presence SET expires_at = 0 WHERE id = ?").run(expired.nonce);
  assert.equal((await submit(expired.nonce)).status, 409);
  const { nonce } = await ok(await start());
  assert.deepEqual(await ok(await submit(nonce)), { pass: false, reason: "no_face" });
  assert.equal((await submit(nonce)).status, 409);
  assert.equal((await submit((await ok(await start())).nonce)).status, 429);
  assert.equal(calls.length, 1);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_presence WHERE result_hash IS NOT NULL").get().n, 0);
});

test("browser live cannot apply an in-flight pass after a new attempt", async t => {
  const { env, sql, start, submit } = await liveAccount(t);
  let replacement;
  env.LIVE_CHECK = {
    idFromName: name => name,
    get: () => ({
      async fetch() {
        replacement = await ok(await start());
        return Response.json({ pass: true });
      },
    }),
  };
  const { nonce } = await ok(await start());
  assert.equal((await submit(nonce)).status, 409);
  assert.notEqual(replacement.nonce, nonce);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM staging_presence WHERE result_hash IS NOT NULL").get().n, 0);
});

for (const change of ["other approver", "changed action", "nonpending proposal"]) {
  test("browser live refuses " + change + " before forwarding", async t => {
    const { sql, start, submit, enable, calls, id } = await liveAccount(t);
    enable();
    const { nonce } = await ok(await start());
    let cookie;
    if (change === "other approver") {
      const token = "o".repeat(43);
      sql.prepare("INSERT INTO staging_approvers (id, name, created_at) VALUES ('other','Other',?)").run(Date.now());
      sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at) VALUES (?, 'other', ?, ?)")
        .run(hash(token), Date.now(), Date.now() + 60000);
      cookie = "__Host-pg_session=" + token;
    } else if (change === "changed action") {
      sql.prepare("UPDATE staging_proposals SET action_hash = 'changed' WHERE id = ?").run(id);
    } else {
      // Isolate the binding check from the cleanup trigger that normally deletes this nonce.
      sql.exec("DROP TRIGGER clear_completed_presence");
      sql.prepare("UPDATE staging_proposals SET status = 'rejected' WHERE id = ?").run(id);
    }
    assert.equal((await submit(nonce, cookie)).status, 409);
    assert.equal(calls.length, 0);
    const row = sql.prepare("SELECT * FROM current_presence WHERE id = ?").get(nonce);
    assert.equal(row.used_at, null);
    assert.equal(row.result_hash, null);
  });
}

test("browser live allows five starts per approver in two minutes", async t => {
  const { start, enable, request, cookie, propose } = await liveAccount(t);
  enable();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (let i = 0; i < 5; i++) await ok(await start());
  const { id } = await propose({ ...payment, requirePresence: true });
  const another = () => request("live/start", { cookie, body: { id } });
  now += 119999;
  await refused(await another(), 409, "presence_refused");
  now++;
  await ok(await another());
});

test("browser live filters unknown container reasons", async t => {
  const { start, enable, submit } = await liveAccount(t);
  enable(false, () => Response.json({ pass: false, reason: "private diagnostics" }));
  assert.deepEqual(await ok(await submit((await ok(await start())).nonce)), { pass: false, reason: "processing_error" });
});

for (const delay of [180000, 180001]) {
  test("browser live records a late claim after " + delay + " ms only within the ceiling", async t => {
    const { sql, start, enable, submit, calls } = await liveAccount(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    sql.prepare("UPDATE staging_proposals SET expires_at = ?").run(now + 400000);
    enable(true, () => {
      now += delay;
      return Response.json({ pass: true });
    });
    const { nonce, expiresAt } = await ok(await start());
    now = expiresAt - 1;
    assert.equal((await submit(nonce)).status, delay === 180000 ? 200 : 409);
    assert.equal(calls.length, 1);
    assert.equal(!!sql.prepare("SELECT result_hash FROM staging_presence").get().result_hash, delay === 180000);
  });
}

for (const mode of ["busy", "timeout", "second timeout", "container timeout"]) {
  test("browser live refunds " + mode + " and limits timeout retries", async t => {
    const { sql, start, submit, calls, enable } = await liveAccount(t);
    const controller = new AbortController();
    let timeout, signal;
    t.mock.method(AbortSignal, "timeout", ms => {
      timeout = ms;
      return controller.signal;
    });
    enable(false, init => {
      signal = init.signal;
      if (mode === "busy") return Response.json({ error: "busy" }, { status: 503 });
      if (mode === "container timeout") return Response.json({ pass: false, reason: "processing_error" },
        { status: 503, headers: { "X-Live-Timeout": "1" } });
      controller.abort();
      throw controller.signal.reason;
    });
    const { nonce } = await ok(await start());
    const failures = ["second timeout", "container timeout"].includes(mode) ? 2 : 1;
    for (let i = 0; i < failures; i++) {
      const response = await submit(nonce);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { pass: false, reason: "processing_error" });
      assert.equal(response.headers.get("Retry-After"), i === 0 ? "1" : null);
      assert.equal(timeout, 90000);
      assert.equal(signal, controller.signal);
      // The first failure releases the nonce and refunds the attempt. A second
      // timeout spends the nonce, so it also spends the attempt.
      assert.equal(sql.prepare("SELECT attempts FROM live_limits").get().attempts, i === 0 ? 0 : 1);
    }
    enable();
    assert.equal((await submit(nonce)).status, failures === 2 ? 409 : 200);
    assert.equal(calls.length, 2);
  });
}

test("browser live busy response cannot refund a newer limit window", async t => {
  const { sql, start, submit, enable } = await liveAccount(t);
  enable(false, () => {
    sql.exec("UPDATE live_limits SET since = since + 120000, attempts = 2");
    return Response.json({ error: "busy" }, { status: 503 });
  });
  const { nonce } = await ok(await start());
  assert.equal((await submit(nonce)).status, 503);
  assert.equal(sql.prepare("SELECT attempts FROM live_limits").get().attempts, 2);
});

test("browser verdict rejects extra fields and invalid counts", async t => {
  const { start, enable, request, cookie } = await liveAccount(t);
  const info = t.mock.method(logger, "info", () => {});
  const log = t.mock.method(console, "log", () => {});
  enable(false, () => Response.json({
    pass: false, reason: "no_face", faceCoverage: 0.4, frames: 30,
    exposure: "1", passUsed: 3, srcW: 0, srcH: 4097, rotation: "90", covered: "2 id=private", total: 4, perSec: [31], lumaPerSec: [256], probeErr: "private", pulse: 80, extra: "private",
  }));
  const { nonce } = await ok(await start());
  await ok(await request("live/submit?nonce=" + nonce, {
    cookie, raw: "clip", contentType: "video/mp4", guide: "ok private", defaultZoom: "01", faceSize: "0.34", clientFace: "0.9 id=private", framed: "01", canvasLuma: "256", recMime: "mp4 private",
  }));
  assert.deepEqual(info.mock.calls[0].arguments, ["live_check verdict", {
    reason: "no_face", coverage: "0.4", frames: 30, ua: "desktop", bins: "0/0", perSec: "",
    clientFace: "na", srcW: "na", srcH: "na", rotation: "na", framed: "na",
    lumaPerSec: "na", probeErr: "na", canvasLuma: "na", recMime: "na", faceSize: "na", exposure: "na", pass: "na", guide: "na", defaultZoom: "na", guideErr: "na", srcLuma: "na",
  }]);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ["live_check verdict reason=no_face coverage=0.4 frames=30 ua=desktop bins=0/0 perSec= clientFace=na srcW=na srcH=na rotation=na framed=na lumaPerSec=na probeErr=na canvasLuma=na recMime=na faceSize=na exposure=na pass=na guide=na defaultZoom=na guideErr=na srcLuma=na"],
  ]);
});

test("clip retention validates modes, binding and day limits and warns once", async t => {
  const { retention } = await import("../dist/worker/retention.mjs");
  const warn = t.mock.method(console, "warn", () => {});
  assert.deepEqual(retention({}), { mode: "off", days: 30 });
  assert.equal(retention({ CLIP_RETENTION_MODE: "all" }).mode, "off");
  for (const mode of ["ALL", "yes", "", "all "]) {
    assert.equal(retention({ CLIPS: {}, CLIP_RETENTION_MODE: mode }).mode, "off");
  }
  assert.equal(warn.mock.callCount(), 1);
  for (const days of ["1", "30", "90", "0", "91", "-1", "2.5", "1e1", "5 days"]) {
    assert.equal(retention({ CLIP_RETENTION_DAYS: days }).days, ["1", "90"].includes(days) ? Number(days) : 30);
  }
});

test("browser consent reflects effective clip retention and configured days", async t => {
  const { env, request, enable } = await liveAccount(t);
  enable();
  const headers = async () => (await request("live/start", { method: "HEAD" })).headers;
  env.CLIP_RETENTION_MODE = "all";
  const off = await headers();
  assert.equal(off.get("X-Clip-Consent"), "We delete it right away and never store it.");
  assert.equal(off.has("X-Clip-Option"), false);
  env.CLIPS = {};
  const all = await headers();
  assert.equal(all.get("X-Clip-Consent"), "This is a test environment. Your video is kept encrypted for 30 days to fix problems, then deleted.");
  assert.equal(all.has("X-Clip-Option"), false);
  env.CLIP_RETENTION_DAYS = "7";
  assert.match((await headers()).get("X-Clip-Consent"), /encrypted for 7 days/);
  env.CLIP_RETENTION_MODE = "optin";
  const optin = await headers();
  assert.match(optin.get("X-Clip-Consent"), /Unless you choose/);
  assert.equal(optin.get("X-Clip-Option"), "Help improve the check: keep my video for 7 days");
});

for (const [mode, keepClip, store, pass] of [
  ["off", "1", false, true], ["all", undefined, true, false],
  ["optin", undefined, false, false], ["optin", "true", false, true], ["optin", "1", true, true],
]) {
  test(`clip retention ${mode} with header ${keepClip} stores ${store} with anonymous key and metadata`, async t => {
    const { env, enable, start, request, cookie, background, id } = await liveAccount(t);
    const writes = [];
    env.CLIPS = { put(...args) { writes.push(args); } };
    env.CLIP_RETENTION_MODE = mode;
    env.CLIP_RETENTION_DAYS = "7";
    enable(pass);
    const { nonce } = await ok(await start());
    const ext = pass ? "mp4" : "webm";
    const before = Date.now();
    const result = await ok(await request("live/submit?nonce=" + nonce, {
      cookie, raw: "PRIVATE-CLIP", contentType: "video/" + ext, keepClip, framed: "1", userAgent: "Android private@example.com",
    }));
    assert.deepEqual(result, { pass, reason: pass ? null : "no_face" });
    await Promise.all(background);
    assert.equal(writes.length, Number(store));
    if (!store) return;
    const [[key, bytes, { customMetadata }]] = writes;
    assert.equal(new TextDecoder().decode(bytes), "PRIVATE-CLIP");
    assert.match(key, /^clips\/\d{4}-\d\d-\d\d\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(mp4|webm)$/);
    assert.ok(key.endsWith("." + ext) && !key.includes(id) && !key.includes(nonce));
    const created = Date.parse(customMetadata.deleteAfter) - 7 * 86400000;
    assert.ok(created >= before && created <= Date.now());
    assert.equal(key.split("/")[1], new Date(created).toISOString().slice(0, 10));
    assert.deepEqual(customMetadata, {
      reason: pass ? "pass" : "no_face", coverage: "1.0", ua: "android", framed: "1",
      deleteAfter: new Date(created + 7 * 86400000).toISOString(),
    });
  });
}

test("failed clip write counts once and preserves the verdict", async t => {
  const { env, enable, start, submit, background } = await liveAccount(t);
  env.CLIP_RETENTION_MODE = "all";
  env.CLIPS = { async put() { throw Error("private failure"); } };
  enable();
  const { nonce } = await ok(await start());
  const count = t.mock.method(console, "count", () => {});
  assert.deepEqual(await ok(await submit(nonce)), { pass: true, reason: null });
  await Promise.all(background);
  assert.deepEqual(count.mock.calls.map(call => call.arguments), [["clip write failure"]]);
});

test("scheduled clip cleanup deletes expired objects only across pages even in off mode", async t => {
  const { env } = await setup(t);
  const removed = [];
  env.CLIPS = {
    async list({ prefix, include, cursor }) {
      assert.equal(prefix, "clips/");
      assert.deepEqual(include, ["customMetadata"]);
      if (!cursor) return { truncated: true, cursor: "next", objects: [
        { key: "missing" }, { key: "future", customMetadata: { deleteAfter: "2099-01-01T00:00:00Z" } },
      ] };
      assert.equal(cursor, "next");
      return { truncated: false, objects: [
        { key: "old", customMetadata: { deleteAfter: "2020-01-01T00:00:00Z" } },
        { key: "bad", customMetadata: { deleteAfter: "invalid" } },
      ] };
    },
    async delete(keys) { removed.push(...keys); },
  };
  await staging.scheduled({}, env);
  assert.deepEqual(removed, ["old"]);
});

// Staging-only targeted test push: one proposal, one approver, one Apple device.
const appleEndpoint = "https://web.push.apple.com/owner-iphone";
const fcmEndpoint = "https://fcm.googleapis.com/fcm/send/other-profile";

async function targetedAccount(t, { flag = "1" } = {}) {
  const ctx = await account(t);
  const { sql, env, request, signin } = ctx;
  const { response } = await signin();
  await ok(response);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  // Restore the fixture counter so its signed assertion can approve an action.
  sql.prepare("UPDATE approval_passkeys SET counter = ?").run(credential.counter);
  const target = sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id;
  const now = Date.now();
  sql.prepare("INSERT INTO staging_approvers (id, name, created_at) VALUES ('other', 'Other profile', ?)").run(now);
  const otherToken = "o".repeat(43);
  sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at) VALUES (?, 'other', ?, ?)")
    .run(hash(otherToken), now, now + 600_000);
  const otherCookie = "__Host-pg_session=" + otherToken;
  const subscribe = sql.prepare("INSERT INTO staging_push_subscriptions (endpoint, created_at, approver_id) VALUES (?, 1, ?)");
  subscribe.run(fcmEndpoint, "other");
  if (flag !== null) env.STAGING_TARGETED_TEST_PUSH = flag;
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  // The proposing agent is linked to the target: a targeted push goes only to the agent's own approver.
  const executor = ctx.linkAgent(target, newAgent(sql, "executor"));
  const otherCompanion = newAgent(sql, "companion");
  sql.prepare("INSERT INTO staging_companions (agent_id, approver_id) VALUES (?, 'other')").run(otherCompanion.id);
  const calls = [];
  let reply = () => new Response(null, { status: 201 });
  t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    calls.push({ endpoint, options });
    return reply(endpoint);
  });
  const as = key => (route, body = {}) => request("agent/" + route, { body, key, headerOrigin: null });
  const proposeTo = (approverId, extra = {}) => as(executor.key)("propose", { ...payment, approverId, ...extra });
  const proposals = () => sql.prepare("SELECT count(*) AS n FROM staging_proposals").get().n;
  return { ...ctx, cookie, target, otherCookie, subscribe, executor, otherCompanion, calls, as, proposeTo, proposals,
    setReply(fn) { reply = fn; } };
}

test("targeted test proposal reaches only the approver's single Apple subscription and stays off shared listings", async t => {
  const ctx = await targetedAccount(t);
  const { target, subscribe, proposeTo, calls, background, queueCalls, publications, request, cookie, otherCookie, as, executor,
    otherCompanion, env } = ctx;
  subscribe.run(appleEndpoint, target);
  const proposal = await ok(await proposeTo(target));
  assert.equal(proposal.targeted, true);
  assert.equal(proposal.pushStatus, 201);
  assert.deepEqual(calls.map(c => c.endpoint), [appleEndpoint]);
  assert.equal(calls[0].options.redirect, "manual");
  assert.equal(background.length, 0, "no broadcast is scheduled");
  assert.deepEqual(queueCalls.map(([kind, item]) => [kind, item.id]), [["upsert", proposal.id]]);
  assert.deepEqual(ctx.queueOwners, [target], "only the target's queue sees the proposal");
  assert.deepEqual(publications.map(p => [p.id, p.state.status]), [[proposal.id, "pending"]]);
  const { id } = proposal;

  // Another approver's queue object restores nothing from D1; the target's restores it.
  const queue = new Approver();
  queue.env = env;
  queue.name = "other";
  await queue.onStart();
  assert.deepEqual(queue.state.pending, []);
  queue.name = target;
  await queue.onStart();
  assert.deepEqual(queue.state.pending.map(p => p.id), [id]);

  // Other accounts: listing, latest, direct read and expiry are all refused.
  assert.deepEqual(await ok(await request("pending", { cookie: otherCookie, key: null })), []);
  assert.deepEqual(await ok(await request("pending/latest", { cookie: otherCookie, key: null })), { id: null });
  assert.deepEqual(await ok(await request("pending/latest")), { id: null });
  await refused(await request("proposal", { cookie: otherCookie, key: null, body: { id } }), 404, "unavailable");
  await refused(await request("proposal", { body: { id } }), 404, "unavailable");

  // Approver-role agents that are not linked to the target see nothing, over HTTP or the live socket.
  const connect = key => staging.fetch(new Request(origin + "/agents/approval-live/" + id,
    { headers: { Upgrade: "websocket", Authorization: "Bearer " + key } }), env);
  for (const key of [otherCompanion.key, env.STAGING_AGENT_KEY]) {
    assert.deepEqual(await ok(await as(key)("pending")), []);
    await refused(await as(key)("status", { id, observeOnly: true }), 404, "unavailable");
    await refused(await connect(key), 404, "unavailable");
  }

  // The proposing agent and the target approver can see it.
  assert.deepEqual((await ok(await as(executor.key)("pending"))).map(p => p.id), [id]);
  assert.equal(await (await connect(executor.key)).text(), "connected");
  assert.deepEqual((await ok(await request("pending", { cookie, key: null }))).map(p => p.id), [id]);
  assert.deepEqual(await ok(await request("pending/latest", { cookie, key: null })), { id });
  assert.equal((await ok(await request("proposal", { cookie, key: null, body: { id } }))).status, "pending");
  assert.equal(calls.length, 1);
});

test("targeted test proposal can be decided only by its approver", async t => {
  const ctx = await targetedAccount(t);
  const { target, subscribe, proposeTo, request, cookie, otherCookie, sql, as, executor } = ctx;
  subscribe.run(appleEndpoint, target);
  const { id } = await ok(await proposeTo(target));
  const start = (c, extra = {}) => request("approval/start", { cookie: c, key: null, body: { proposalId: id, credentialId: credential.id, ...extra } });
  await refused(await start(otherCookie), 404, "unavailable");
  await refused(await request("approval/start", { body: { proposalId: id, credentialId: credential.id } }), 404, "unavailable");
  await refused(await request("approval/reject", { cookie: otherCookie, key: null, body: { proposalId: id } }), 404, "unavailable");

  const challenge = await ok(await start(cookie));
  sql.prepare("UPDATE challenges SET nonce = ? WHERE id = ?").run(fixture.withVerification.challenge, challenge.id);
  const finish = c => request("approval/finish", { cookie: c, key: null, body: { id: challenge.id, response: fixture.withVerification.response } });
  await refused(await finish(otherCookie), 404, "unavailable");
  await refused(await request("approval/reject", { cookie: otherCookie, key: null, body: { id: challenge.id, proposalId: id } }), 404, "unavailable");
  await refused(await request("approval/reject", { cookie: otherCookie, key: null, body: { id: challenge.id } }), 409, "approval_unavailable");
  await refused(await request("approval/reject", { body: { id: challenge.id } }), 409, "approval_unavailable");
  assert.equal(sql.prepare("SELECT status FROM staging_proposals WHERE id = ?").get(id).status, "pending");

  assert.deepEqual(await ok(await finish(cookie)), { approved: true });
  assert.equal(typeof (await ok(await as(executor.key)("status", { id }))).token, "string");
  // Only the target sees the decision in history.
  assert.deepEqual(await ok(await request("/api/history", { method: "GET", cookie: otherCookie, key: null })), []);
  await refused(await request("/api/history/" + id, { method: "GET", cookie: otherCookie, key: null }), 404, "not_found");
  assert.deepEqual((await ok(await request("/api/history", { method: "GET", cookie, key: null }))).map(row => row.id), [id]);
});

test("targeted test proposal expires only through its approver and can be rejected by them", async t => {
  const ctx = await targetedAccount(t);
  const { target, subscribe, proposeTo, request, cookie, otherCookie, sql, as } = ctx;
  subscribe.run(appleEndpoint, target);
  const first = await ok(await proposeTo(target));
  sql.prepare("UPDATE staging_proposals SET expires_at = 1 WHERE id = ?").run(first.id);
  const status = () => sql.prepare("SELECT status FROM staging_proposals WHERE id = ?").get(first.id).status;
  await refused(await request("proposal", { cookie: otherCookie, key: null, body: { id: first.id } }), 404, "unavailable");
  await refused(await as(ctx.otherCompanion.key)("status", { id: first.id, observeOnly: true }), 404, "unavailable");
  assert.equal(status(), "pending");
  assert.equal((await ok(await request("proposal", { cookie, key: null, body: { id: first.id } }))).status, "expired");
  assert.equal(status(), "expired");

  const second = await ok(await proposeTo(target, { requirePresence: true }));
  const reject = c => request("approval/reject", { cookie: c, key: null, body: { proposalId: second.id } });
  await refused(await reject(otherCookie), 404, "unavailable");
  assert.deepEqual(await ok(await reject(cookie)), { rejected: true });
  assert.equal(sql.prepare("SELECT status FROM staging_proposals WHERE id = ?").get(second.id).status, "rejected");
});

for (const [name, endpoints, error, status] of [
  ["no subscription", [], "no_push_destination", 409],
  ["an FCM subscription", [fcmEndpoint.replace("other-profile", "owner")], "non_apple_push_destination", 409],
  ["a Mozilla subscription", ["https://updates.push.services.mozilla.com/wpush/v2/owner"], "non_apple_push_destination", 409],
  ["two Apple subscriptions", [appleEndpoint, appleEndpoint + "-2"], "ambiguous_push_destination", 409],
  ["an Apple and an FCM subscription", [appleEndpoint, fcmEndpoint.replace("other-profile", "owner")], "ambiguous_push_destination", 409],
]) {
  test(`targeted test proposal fails closed for an approver with ${name}`, async t => {
    const { target, subscribe, proposeTo, calls, background, queueCalls, proposals } = await targetedAccount(t);
    for (const endpoint of endpoints) subscribe.run(endpoint, target);
    await refused(await proposeTo(target), status, error);
    assert.deepEqual(calls, [], "nothing is sent");
    assert.equal(background.length, 0, "no fallback broadcast");
    assert.deepEqual(queueCalls, []);
    assert.equal(proposals(), 0, "no proposal is stored");
  });
}

test("targeted test proposal refuses unknown, revoked and malformed approvers without sending", async t => {
  const { sql, subscribe, proposeTo, calls, background, proposals } = await targetedAccount(t);
  sql.exec("INSERT INTO staging_approvers (id, name, created_at, revoked_at) VALUES ('gone', 'Gone', 1, 2)");
  subscribe.run(appleEndpoint, "gone");
  await refused(await proposeTo("missing"), 404, "unknown_approver");
  await refused(await proposeTo("gone"), 404, "unknown_approver");
  // An active approver that is not the agent's own is refused the same way, so no other profile is reachable.
  subscribe.run(appleEndpoint + "-other", "other");
  await refused(await proposeTo("other"), 404, "unknown_approver");
  for (const approverId of ["", 7, null, ["other"]]) await refused(await proposeTo(approverId), 400, "action_not_allowed");
  assert.deepEqual(calls, []);
  assert.equal(background.length, 0);
  assert.equal(proposals(), 0);
});

test("targeted test path is unreachable without the staging flag and in production", async t => {
  const { target, subscribe, proposeTo, calls, background, proposals, env } = await targetedAccount(t, { flag: null });
  subscribe.run(appleEndpoint, target);
  await refused(await proposeTo(target), 404, "not_found");
  for (const value of ["true", "0", "yes"]) {
    env.STAGING_TARGETED_TEST_PUSH = value;
    await refused(await proposeTo(target), 404, "not_found");
  }
  env.STAGING_TARGETED_TEST_PUSH = "1";
  const { targetedTestEnabled } = await import("../dist/worker/targeted.mjs");
  assert.equal(targetedTestEnabled({ ...env }), true);
  for (const host of ["https://pulse.gateweave.com", "https://gateweave.com", "not a url"]) {
    assert.equal(targetedTestEnabled({ ...env, STAGING_ORIGIN: host }), false, host);
  }
  assert.equal(targetedTestEnabled({ ...env, STAGING_ENABLED: "false" }), false);
  env.STAGING_ENABLED = "false";
  await refused(await proposeTo(target), 404, "not_found");
  assert.deepEqual(calls, []);
  assert.equal(background.length, 0);
  assert.equal(proposals(), 0);

  // The production Worker has no agent API, and neither production entry can import the staging path.
  const production = (await import("../dist/worker/index.js")).default.default;
  const response = production.fetch(new Request("https://pulse.gateweave.com/api/agent/propose", { method: "POST",
    body: JSON.stringify({ ...payment, approverId: target }) }));
  assert.equal(response.status, 404);
  for (const name of ["index.ts", "public.mts"]) {
    const source = readFileSync(new URL("../worker/" + name, import.meta.url), "utf8");
    assert.doesNotMatch(source, /staging|targeted|push\.m/, name);
  }
});

test("targeted test push is sent once: no retry on failure and nothing re-sends it later", async t => {
  const ctx = await targetedAccount(t);
  const { target, subscribe, proposeTo, calls, setReply, request, cookie, as, executor, env, background } = ctx;
  subscribe.run(appleEndpoint, target);
  setReply(() => new Response(null, { status: 500 }));
  const failed = await ok(await proposeTo(target));
  assert.equal(failed.pushStatus, 500);
  assert.equal(calls.length, 1);
  setReply(() => { throw Error("push service unavailable"); });
  const thrown = await ok(await proposeTo(target));
  assert.equal(thrown.pushStatus, null);
  assert.equal(calls.length, 2);
  // Reads, the cron and expiry never send again, and the subscription is left as it was.
  for (const { id } of [failed, thrown]) {
    await ok(await request("proposal", { cookie, key: null, body: { id } }));
    await ok(await as(executor.key)("status", { id }));
  }
  await staging.scheduled({}, env);
  ctx.sql.exec("UPDATE staging_proposals SET expires_at = 1");
  await ok(await request("proposal", { cookie, key: null, body: { id: failed.id } }));
  await staging.scheduled({}, env);
  await Promise.all(background);
  assert.equal(background.length, 0);
  assert.deepEqual(calls.map(c => c.endpoint), [appleEndpoint, appleEndpoint]);
  assert.equal(ctx.sql.prepare("SELECT count(*) AS n FROM staging_push_subscriptions WHERE endpoint = ?").get(appleEndpoint).n, 1);
});

test("normal proposals reach only the owner's devices when the targeted flag is on", async t => {
  const { target, subscribe, calls, background, queueCalls, queueOwners, agent } = await targetedAccount(t);
  subscribe.run(appleEndpoint, target);
  const { id } = await ok(await agent("propose", payment));
  await Promise.all(background);
  assert.equal(background.length, 1);
  assert.deepEqual(calls.map(c => c.endpoint), [appleEndpoint]);
  assert.deepEqual(queueCalls.map(([kind, item]) => [kind, item.id]), [["upsert", id]]);
  assert.deepEqual(queueOwners, [target]);
});

test("MCP proposals cannot carry an approver target", async () => {
  const source = readFileSync(new URL("../worker/staging-mcp.mts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /approverId/);
});

// Staging-only connectivity ping: one neutral push to one approver's single FCM device.
const androidEndpoint = "https://fcm.googleapis.com/fcm/send/owner-android";
const pingNonce = "nonce-0123456789abcdef";

function pushDevice() {
  const device = createECDH("prime256v1");
  const devicePublic = device.generateKeys();
  const auth = randomBytes(16);
  const keys = { p256dh: devicePublic.toString("base64url"), auth: auth.toString("base64url") };
  function decrypt(body) {
    const record = Buffer.from(body);
    const salt = record.subarray(0, 16);
    const serverPublic = record.subarray(21, 21 + record[20]);
    const info = Buffer.concat([Buffer.from("WebPush: info\0"), devicePublic, serverPublic]);
    const material = hkdfSync("sha256", device.computeSecret(serverPublic), auth, info, 32);
    const key = Buffer.from(hkdfSync("sha256", material, salt, "Content-Encoding: aes128gcm\0", 16));
    const nonce = Buffer.from(hkdfSync("sha256", material, salt, "Content-Encoding: nonce\0", 12));
    const decipher = createDecipheriv("aes-128-gcm", key, nonce);
    decipher.setAuthTag(record.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(record.subarray(21 + record[20], -16)), decipher.final()]);
    return JSON.parse(plaintext.subarray(0, plaintext.lastIndexOf(2)).toString("utf8"));
  }
  return { keys, decrypt };
}

async function pingAccount(t, { flag = pingNonce } = {}) {
  const ctx = await account(t);
  const { sql, env, request, signin } = ctx;
  const { response } = await signin();
  await ok(response);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const target = sql.prepare("SELECT approver_id FROM staging_sessions").get().approver_id;
  const now = Date.now();
  sql.prepare("INSERT INTO staging_approvers (id, name, created_at) VALUES ('other', 'Other profile', ?)").run(now);
  const otherToken = "p".repeat(43);
  sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at) VALUES (?, 'other', ?, ?)")
    .run(hash(otherToken), now, now + 600_000);
  const otherCookie = "__Host-pg_session=" + otherToken;
  const device = pushDevice();
  const subscribe = sql.prepare("INSERT INTO staging_push_subscriptions (endpoint, created_at, approver_id, keys_json, sw_version) VALUES (?, 1, ?, ?, ?)");
  // Another approver's FCM device must never receive the ping.
  subscribe.run("https://fcm.googleapis.com/fcm/send/other-profile", "other", JSON.stringify(device.keys), "v9");
  if (flag !== null) env.STAGING_CONNECTIVITY_PING = flag;
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  const executor = newAgent(sql, "executor");
  const calls = [];
  let reply = () => new Response(null, { status: 201 });
  t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    calls.push({ endpoint, options });
    return reply(endpoint);
  });
  const ping = (approverId, key = executor.key) => request("agent/connectivity-ping", { body: { approverId }, key, headerOrigin: null });
  const dispatches = () => sql.prepare("SELECT approver_hash, nonce, result FROM staging_connectivity_pings ORDER BY rowid").all()
    .map(row => ({ ...row }));
  const counts = () => ({
    proposals: sql.prepare("SELECT count(*) AS n FROM staging_proposals").get().n,
    subscriptions: sql.prepare("SELECT endpoint, approver_id, keys_json, sw_version FROM staging_push_subscriptions ORDER BY endpoint").all()
      .map(row => ({ ...row })),
  });
  return { ...ctx, cookie, otherCookie, target, device, subscribe, executor, calls, ping, counts, dispatches, setReply(fn) { reply = fn; } };
}

function assertNothingElse({ background, queueCalls, publications }, before, after) {
  assert.equal(background.length, 0, "no broadcast is scheduled");
  assert.deepEqual(queueCalls, [], "no queue entry");
  assert.deepEqual(publications, [], "no live publication");
  assert.deepEqual(after, before, "no proposal stored and subscriptions unchanged");
}

test("connectivity ping sends one encrypted neutral push to the approver's single FCM subscription", async t => {
  const ctx = await pingAccount(t);
  const { request, cookie, target, device, ping, calls, counts, sql } = ctx;
  // The page reports its worker version on subscription refresh.
  await ok(await request("push/subscribe", { cookie, body: { endpoint: androidEndpoint, keys: device.keys, swVersion: "v9" } }));
  assert.equal(sql.prepare("SELECT sw_version FROM staging_push_subscriptions WHERE endpoint = ?").get(androidEndpoint).sw_version, "v9");
  const before = counts();
  assert.deepEqual(await ok(await ping(target)), { sent: true, kind: "connectivity", pushStatus: 201 });
  assert.deepEqual(calls.map(c => c.endpoint), [androidEndpoint]);
  const { options } = calls[0];
  assert.equal(options.redirect, "manual");
  assert.equal(options.headers["Content-Encoding"], "aes128gcm");
  assert.deepEqual(device.decrypt(options.body), { v: 2, kind: "connectivity" });
  // No proposal, approval ID, link, amount or user data travels in the push.
  for (const secret of [target, "approve", "pending", "http", "amount"]) {
    assert.equal(JSON.stringify(device.decrypt(options.body)).includes(secret), false, secret);
  }
  assertNothingElse(ctx, before, counts());
  // The dispatch is recorded with a hashed approver ID only.
  const [record] = ctx.dispatches();
  assert.deepEqual(Object.keys(record), ["approver_hash", "nonce", "result"]);
  assert.match(record.approver_hash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(ctx.dispatches()).includes(target), false);
  assert.deepEqual(ctx.dispatches(), [{ approver_hash: record.approver_hash, nonce: pingNonce, result: "201" }]);
});

for (const [name, rows, error] of [
  ["no subscription", [], "no_push_destination"],
  ["an Apple subscription", [["https://web.push.apple.com/owner-iphone"]], "apple_push_destination"],
  ["a Mozilla subscription", [["https://updates.push.services.mozilla.com/wpush/v2/owner"]], "non_fcm_push_destination"],
  ["a Windows subscription", [["https://db5p.notify.windows.com/w/?token=owner"]], "non_fcm_push_destination"],
  ["two FCM subscriptions", [[androidEndpoint], [androidEndpoint + "-2"]], "ambiguous_push_destination"],
  ["an FCM and an Apple subscription", [[androidEndpoint], ["https://web.push.apple.com/owner-iphone"]], "ambiguous_push_destination"],
  ["an FCM subscription without payload keys", [[androidEndpoint, null]], "no_payload_keys"],
  ["an FCM subscription from an older worker", [[androidEndpoint, undefined, null]], "stale_service_worker"],
  ["an FCM subscription reporting another worker version", [[androidEndpoint, undefined, "v8"]], "stale_service_worker"],
]) {
  test(`connectivity ping fails closed for an approver with ${name}`, async t => {
    const ctx = await pingAccount(t);
    const { target, subscribe, device, ping, calls, counts } = ctx;
    for (const [endpoint, keys = JSON.stringify(device.keys), version = "v9"] of rows) subscribe.run(endpoint, target, keys, version);
    const before = counts();
    await refused(await ping(target), 409, error);
    assert.deepEqual(calls, [], "nothing is sent");
    assert.deepEqual(ctx.dispatches(), [], "the approver's ping is not used up");
    assertNothingElse(ctx, before, counts());
  });
}

test("connectivity ping refuses unknown, revoked and malformed approvers without sending", async t => {
  const ctx = await pingAccount(t);
  const { sql, subscribe, device, ping, calls, counts } = ctx;
  sql.exec("INSERT INTO staging_approvers (id, name, created_at, revoked_at) VALUES ('gone', 'Gone', 1, 2)");
  subscribe.run(androidEndpoint, "gone", JSON.stringify(device.keys), "v9");
  const before = counts();
  await refused(await ping("missing"), 404, "unknown_approver");
  await refused(await ping("gone"), 404, "unknown_approver");
  for (const approverId of ["", 7, null, ["other"], undefined]) await refused(await ping(approverId), 400, "invalid_approver");
  assert.equal((await ping(ctx.target, "x".repeat(40))).status, 401);
  assert.deepEqual(calls, []);
  assertNothingElse(ctx, before, counts());
});

test("connectivity ping is unreachable without its flag, in production and over MCP", async t => {
  const ctx = await pingAccount(t, { flag: null });
  const { target, subscribe, device, ping, calls, counts, env } = ctx;
  subscribe.run(androidEndpoint, target, JSON.stringify(device.keys), "v9");
  const before = counts();
  await refused(await ping(target), 404, "not_found");
  for (const value of ["1", "true", "0", "yes", "", "short-nonce", "x".repeat(65), "bad nonce with spaces"]) {
    env.STAGING_CONNECTIVITY_PING = value;
    await refused(await ping(target), 404, "not_found");
  }
  // The targeted proposal flag from #94 does not enable it either.
  delete env.STAGING_CONNECTIVITY_PING;
  env.STAGING_TARGETED_TEST_PUSH = "1";
  await refused(await ping(target), 404, "not_found");
  env.STAGING_CONNECTIVITY_PING = pingNonce;
  const { connectivityPingEnabled } = await import("../dist/worker/connectivity.mjs");
  assert.equal(connectivityPingEnabled({ ...env }), true);
  for (const host of ["https://pulse.gateweave.com", "https://gateweave.com", "https://www.gateweave.com", "not a url", undefined]) {
    assert.equal(connectivityPingEnabled({ ...env, STAGING_ORIGIN: host }), false, String(host));
  }
  assert.equal(connectivityPingEnabled({ ...env, STAGING_ENABLED: "false" }), false);
  env.STAGING_ENABLED = "false";
  await refused(await ping(target), 404, "not_found");
  assert.deepEqual(calls, []);
  assertNothingElse(ctx, before, counts());

  // The production Worker has no agent API and cannot import the staging path; MCP has no ping tool.
  const production = (await import("../dist/worker/index.js")).default.default;
  const response = production.fetch(new Request("https://pulse.gateweave.com/api/agent/connectivity-ping", { method: "POST",
    body: JSON.stringify({ approverId: target }) }));
  assert.equal(response.status, 404);
  for (const name of ["index.ts", "public.mts", "staging-mcp.mts"]) {
    const source = readFileSync(new URL("../worker/" + name, import.meta.url), "utf8");
    assert.doesNotMatch(source, /connectivity/, name);
  }
});

test("connectivity ping makes one attempt: no retry, no re-send later and the subscription is kept", async t => {
  const ctx = await pingAccount(t);
  const { target, subscribe, device, ping, calls, setReply, counts, env, background } = ctx;
  subscribe.run(androidEndpoint, target, JSON.stringify(device.keys), "v9");
  const before = counts();
  for (const [reply, status, nonce] of [[() => new Response(null, { status: 500 }), 500, pingNonce + "-a"],
    [() => new Response(null, { status: 410 }), 410, pingNonce + "-b"], [() => { throw Error("push service unavailable"); }, null, pingNonce + "-c"]]) {
    setReply(reply);
    env.STAGING_CONNECTIVITY_PING = nonce;
    const sentBefore = calls.length;
    assert.deepEqual(await ok(await ping(target)), { sent: true, kind: "connectivity", pushStatus: status });
    assert.equal(calls.length, sentBefore + 1, "exactly one send per request");
  }
  await staging.scheduled({}, env);
  await Promise.all(background);
  assert.equal(calls.length, 3, "the cron never sends it again");
  assert.deepEqual(ctx.dispatches().map(row => row.result), ["500", "410", "failed"]);
  assertNothingElse(ctx, before, counts());
});

test("only a signed-in worker report stores a valid version with its subscription", async t => {
  const { request, cookie, otherCookie, device, sql } = await pingAccount(t);
  const version = () => sql.prepare("SELECT sw_version FROM staging_push_subscriptions WHERE endpoint = ?").get(androidEndpoint).sw_version;
  const subscribe = (body, options = { cookie }) => request("push/subscribe", { ...options, body: { endpoint: androidEndpoint, keys: device.keys, ...body } });
  // The current page refreshes without a version; an older worker never reports one.
  await ok(await subscribe({}));
  assert.equal(version(), null);
  for (const swVersion of ["9", "v9; drop", 9, "v".padEnd(10, "9")]) {
    await ok(await subscribe({ swVersion }));
    assert.equal(version(), null, String(swVersion));
  }
  await ok(await subscribe({ swVersion: "v9" }));
  assert.equal(version(), "v9");
  // The owner's own page refresh keeps the worker's report.
  await ok(await subscribe({}));
  assert.equal(version(), "v9");
  // A refresh without a session is refused and changes nothing: a device belongs to a signed-in approver.
  await refused(await request("push/subscribe", { body: { endpoint: androidEndpoint, swVersion: "v8" } }), 401, "unauthorized");
  assert.equal(version(), "v9");
  // A different signed-in approver taking the endpoint over does not inherit it.
  await ok(await subscribe({}, { cookie: otherCookie, key: null }));
  assert.equal(version(), null);
});

test("connectivity ping is single use per approver and nonce for 24 hours", async t => {
  const ctx = await pingAccount(t);
  const { target, subscribe, device, ping, calls, env, sql, dispatches } = ctx;
  subscribe.run(androidEndpoint, target, JSON.stringify(device.keys), "v9");
  await ok(await ping(target));
  // The second call is refused without a send, even from another agent.
  await refused(await ping(target), 409, "already_sent");
  await refused(await ping(target, newAgent(sql, "second").key), 409, "already_sent");
  assert.equal(calls.length, 1);
  // A new nonce allows exactly one more.
  env.STAGING_CONNECTIVITY_PING = pingNonce + "-next";
  await ok(await ping(target));
  await refused(await ping(target), 409, "already_sent");
  assert.equal(calls.length, 2);
  // Going back to the earlier nonce does not reopen it.
  env.STAGING_CONNECTIVITY_PING = pingNonce;
  await refused(await ping(target), 409, "already_sent");
  assert.equal(calls.length, 2);
  // After 24 hours the same nonce allows one more.
  sql.prepare("UPDATE staging_connectivity_pings SET sent_at = sent_at - ? WHERE nonce = ?").run(24 * 60 * 60 * 1000 + 1, pingNonce);
  await ok(await ping(target));
  await refused(await ping(target), 409, "already_sent");
  assert.equal(calls.length, 3);
  assert.deepEqual(dispatches().map(row => [row.nonce, row.result]),
    [[pingNonce, "201"], [pingNonce + "-next", "201"], [pingNonce, "201"]]);
  // Another approver has their own slot.
  sql.prepare("DELETE FROM staging_push_subscriptions WHERE approver_id = 'other'").run();
  subscribe.run(androidEndpoint + "-other", "other", JSON.stringify(device.keys), "v9");
  await ok(await ping("other"));
  assert.equal(calls.length, 4);
});

test("a stale worker refuses first and does not use up the ping", async t => {
  const ctx = await pingAccount(t);
  const { target, subscribe, device, ping, calls, sql, dispatches } = ctx;
  subscribe.run(androidEndpoint, target, JSON.stringify(device.keys), "v8");
  await refused(await ping(target), 409, "stale_service_worker");
  await refused(await ping(target), 409, "stale_service_worker");
  assert.deepEqual(calls, []);
  assert.deepEqual(dispatches(), []);
  sql.prepare("UPDATE staging_push_subscriptions SET sw_version = 'v9' WHERE endpoint = ?").run(androidEndpoint);
  await ok(await ping(target));
  await refused(await ping(target), 409, "already_sent");
  assert.equal(calls.length, 1);
});

test("break check: without the single-use claim a second ping is sent", async t => {
  const ctx = await pingAccount(t);
  const { target, subscribe, device, calls, env, executor } = ctx;
  subscribe.run(androidEndpoint, target, JSON.stringify(device.keys), "v9");
  // Load the compiled Worker with the already_sent refusal removed, next to the real one.
  const built = new URL("../dist/worker/staging.mjs", import.meta.url);
  const text = readFileSync(built, "utf8");
  const broken = text.replace(/if \(!changed\(claim\)\)\s*return json\(\{ error: "already_sent" \}, 409\);/, "");
  assert.notEqual(broken, text, "the single-use refusal was found and removed");
  const copy = new URL("../dist/worker/staging-break-single-use.mjs", import.meta.url);
  await writeFile(copy, broken);
  t.after(() => rm(copy, { force: true }));
  const again = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "agents" ? { url: new URL("./fixtures/agent.mjs", import.meta.url).href, shortCircuit: true }
        : next(specifier, context);
    },
  });
  let brokenWorker;
  try { ({ default: brokenWorker } = await import(copy.href)); } finally { again.deregister(); }
  const ping = worker => worker.fetch(new Request(origin + "/api/agent/connectivity-ping", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + executor.key },
    body: JSON.stringify({ approverId: target }) }), env, { waitUntil() {} });
  assert.equal((await ping(staging)).status, 200);
  assert.equal((await ping(staging)).status, 409, "the real Worker refuses the second ping");
  assert.equal(calls.length, 1);
  assert.equal((await ping(brokenWorker)).status, 200, "without the rule the second ping goes out");
  assert.equal(calls.length, 2);
});

// Per-approver delivery: two approvers, A (the tester) and B, each with a session, a device and a linked agent,
// and agent X linked to no one.
const phoneA = "https://web.push.apple.com/approver-a";
const phoneB = "https://fcm.googleapis.com/fcm/send/approver-b";

async function twoOwners(t) {
  const ctx = await setup(t);
  const { sql, env, request, seedPasskey, linkAgent, testerCookie } = ctx;
  seedPasskey();
  const now = Date.now();
  const a = { id: tester, cookie: testerCookie(), agent: linkAgent(tester, newAgent(sql, "agent-a")) };
  addApprover(sql, "approver-b", "B");
  const tokenB = "b".repeat(43);
  sql.prepare("INSERT INTO staging_sessions (token_hash, approver_id, created_at, expires_at) VALUES (?, 'approver-b', ?, ?)")
    .run(hash(tokenB), now, now + 3_600_000);
  sql.prepare("INSERT INTO approval_passkeys (id, user_handle, public_key, counter, approver_id) VALUES ('passkey-b', 'handle-b', ?, 0, 'approver-b')")
    .run(credential.publicKey);
  const b = { id: "approver-b", cookie: cookieName + "=" + tokenB, agent: linkAgent("approver-b", newAgent(sql, "agent-b")) };
  const x = newAgent(sql, "agent-x");
  const device = sql.prepare("INSERT INTO staging_push_subscriptions (endpoint, created_at, approver_id) VALUES (?, ?, ?)");
  device.run(phoneA, now, a.id);
  device.run(phoneB, now, b.id);
  env.STAGING_VAPID_PRIVATE_JWK = JSON.stringify(await vapidKey());
  const calls = [];
  let reply = () => new Response(null, { status: 201 });
  t.mock.method(globalThis, "fetch", async endpoint => {
    calls.push(endpoint);
    return reply(endpoint);
  });
  const as = key => (route, body = {}) => request("agent/" + route, { body, key, headerOrigin: null });
  const session = who => (route, body = {}) => request(route, { cookie: who.cookie, key: null, body });
  const propose = async (who = a, body = payment) => {
    const result = await ok(await as(who.agent.key)("propose", body));
    await Promise.all(ctx.background);
    return result;
  };
  const status = id => sql.prepare("SELECT status FROM staging_proposals WHERE id = ?").get(id).status;
  return { ...ctx, a, b, x, device, calls, as, session, propose, status, setReply(fn) { reply = fn; } };
}

test("a proposal is pushed once to each of its owner's devices and never to another profile", async t => {
  const { a, b, propose, calls, device, setReply, sql } = await twoOwners(t);
  const first = await propose(a);
  assert.equal(first.delivery, "push");
  assert.deepEqual(calls, [phoneA]);
  assert.equal(sql.prepare("SELECT owner_approver_id FROM staging_proposals WHERE id = ?").get(first.id).owner_approver_id, a.id);
  // A second device of A: one send each, and a failure is not retried.
  device.run(phoneA + "-2", Date.now(), a.id);
  setReply(endpoint => new Response(null, { status: endpoint.endsWith("-2") ? 500 : 201 }));
  calls.length = 0;
  await propose(a);
  assert.deepEqual(calls.sort(), [phoneA, phoneA + "-2"]);
  // B's proposal reaches B's device only.
  calls.length = 0;
  await propose(b);
  assert.deepEqual(calls, [phoneB]);
});

test("an owner without a device gets delivery none and nothing is re-routed", async t => {
  const { a, propose, calls, sql, session } = await twoOwners(t);
  sql.prepare("DELETE FROM staging_push_subscriptions WHERE approver_id = ?").run(a.id);
  const { id, delivery } = await propose(a);
  assert.equal(delivery, "none");
  assert.deepEqual(calls, []);
  assert.deepEqual((await ok(await session(a)("pending"))).map(p => p.id), [id]);
});

test("a gone endpoint is deleted after one attempt and the other owner's devices are untouched", async t => {
  const { a, b, propose, calls, setReply, sql } = await twoOwners(t);
  setReply(() => new Response(null, { status: 410 }));
  await propose(a);
  assert.deepEqual(calls, [phoneA]);
  assert.deepEqual(sql.prepare("SELECT endpoint FROM staging_push_subscriptions").all().map(r => r.endpoint), [phoneB]);
  await propose(a);
  assert.deepEqual(calls, [phoneA]);
  assert.equal(b.id, "approver-b");
});

test("an agent without a resolvable approver cannot propose: no row, no push, no publication", async t => {
  const { x, as, calls, sql, env, publications, queueCalls, request, background } = await twoOwners(t);
  const count = () => sql.prepare("SELECT count(*) AS n FROM staging_proposals").get().n;
  await refused(await as(x.key)("propose", payment), 409, "no_approver");
  // The shared legacy key names no approver either, over HTTP and MCP.
  await refused(await as(env.STAGING_AGENT_KEY)("propose", payment), 409, "no_approver");
  const viaMcp = await mcp(env, env.STAGING_AGENT_KEY).tool("request_human_approval", { action: payment.tool, args: payment.args });
  assert.deepEqual(viaMcp, { isError: true, content: [{ type: "text", text: "no_approver" }] });
  // A link to a revoked approver resolves to no one.
  addApprover(sql, "gone");
  sql.exec("UPDATE staging_approvers SET revoked_at = 1 WHERE id = 'gone'");
  sql.prepare("INSERT INTO staging_companions VALUES (?, 'gone')").run(x.id);
  await refused(await request("agent/propose", { key: x.key, body: payment, headerOrigin: null }), 409, "no_approver");
  await Promise.all(background);
  assert.equal(count(), 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(publications, []);
  assert.deepEqual(queueCalls, []);
});

test("a revoked approver's proposals stop being decidable and are not handed to anyone else", async t => {
  const { a, b, propose, session, sql, as, request } = await twoOwners(t);
  const { id } = await propose(a);
  sql.prepare("UPDATE staging_approvers SET revoked_at = ? WHERE id = ?").run(Date.now(), a.id);
  await refused(await as(a.agent.key)("propose", payment), 409, "no_approver");
  await refused(await request("proposal", { cookie: a.cookie, key: null, body: { id } }), 401, "unauthorized");
  await refused(await session(b)("approval/start", { proposalId: id, credentialId: "passkey-b" }), 404, "unavailable");
  await refused(await session(b)("approval/reject", { proposalId: id }), 404, "unavailable");
  assert.deepEqual(await ok(await session(b)("pending")), []);
  assert.equal(sql.prepare("SELECT status FROM staging_proposals WHERE id = ?").get(id).status, "pending");
});

test("another account gets the unknown-id 404 on every read path", async t => {
  const { a, b, propose, session, request, as } = await twoOwners(t);
  const { id } = await propose(a);
  const unknown = await session(b)("proposal", { id: "00000000-0000-4000-8000-000000000000" });
  const foreign = await session(b)("proposal", { id });
  assert.equal(foreign.status, 404);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await foreign.json(), await unknown.json());
  await refused(await request("proposal", { body: { id } }), 404, "unavailable");
  assert.equal((await ok(await session(a)("proposal", { id }))).status, "pending");
  // Listings and latest-pending are per owner.
  assert.deepEqual((await ok(await session(a)("pending"))).map(p => p.id), [id]);
  assert.deepEqual(await ok(await session(b)("pending")), []);
  assert.deepEqual(await ok(await session(a)("pending/latest")), { id });
  assert.deepEqual(await ok(await session(b)("pending/latest")), { id: null });
  // Agents: B's linked agent sees nothing, A's sees it.
  assert.deepEqual(await ok(await as(b.agent.key)("pending")), []);
  await refused(await as(b.agent.key)("status", { id, observeOnly: true }), 404, "unavailable");
  assert.deepEqual((await ok(await as(a.agent.key)("pending"))).map(p => p.id), [id]);
});

test("another account gets 404 on every decision path and the owner still decides", async t => {
  const { a, b, propose, session, sql, status, request } = await twoOwners(t);
  const { id } = await propose(a);
  await refused(await session(b)("approval/start", { proposalId: id, credentialId: "passkey-b" }), 404, "unavailable");
  await refused(await session(b)("approval/start", { proposalId: id, credentialId: credential.id }), 404, "unavailable");
  await refused(await request("approval/start", { body: { proposalId: id, credentialId: credential.id } }), 404, "unavailable");
  const challenge = await ok(await session(a)("approval/start", { proposalId: id, credentialId: credential.id }));
  sql.prepare("UPDATE challenges SET nonce = ? WHERE id = ?").run(fixture.withVerification.challenge, challenge.id);
  const assertion = structuredClone(fixture.withVerification.response);
  assertion.response.userHandle = userHandle;
  await refused(await session(b)("approval/finish", { id: challenge.id, response: assertion }), 404, "unavailable");
  await refused(await request("approval/finish", { body: { id: challenge.id, response: assertion } }), 404, "unavailable");
  await refused(await session(b)("approval/abandon", { id: challenge.id, proposalId: id }), 409, "approval_unavailable");
  await refused(await session(b)("approval/reject", { proposalId: id }), 404, "unavailable");
  await refused(await session(b)("approval/reject", { id: challenge.id, proposalId: id }), 404, "unavailable");
  await refused(await session(b)("approval/reject", { id: challenge.id }), 409, "approval_unavailable");
  assert.equal(status(id), "pending");
  assert.deepEqual(await ok(await session(a)("approval/finish", { id: challenge.id, response: assertion })), { approved: true });
  assert.equal(status(id), "approved");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM approval_receipts").get().n, 1);
  // History stays with the owner, also by id.
  const history = (who, path = "") => request("history" + path, { method: "GET", cookie: who.cookie, key: null });
  assert.deepEqual((await ok(await history(a))).map(row => row.id), [id]);
  assert.deepEqual(await ok(await history(b)), []);
  await refused(await history(b, "/" + id), 404, "not_found");
});

test("the owner rejects in both branches while another account cannot", async t => {
  const { a, b, propose, session, status } = await twoOwners(t);
  const presence = await propose(a, { ...payment, requirePresence: true });
  await refused(await session(b)("approval/reject", { proposalId: presence.id }), 404, "unavailable");
  assert.deepEqual(await ok(await session(a)("approval/reject", { proposalId: presence.id })), { rejected: true });
  assert.equal(status(presence.id), "rejected");
  const plain = await propose(a);
  const challenge = await ok(await session(a)("approval/start", { proposalId: plain.id, credentialId: credential.id }));
  await refused(await session(b)("approval/reject", { id: challenge.id, proposalId: plain.id }), 404, "unavailable");
  assert.deepEqual(await ok(await session(a)("approval/reject", { id: challenge.id, proposalId: plain.id })), { rejected: true });
  assert.equal(status(plain.id), "rejected");
});

test("only the owner's own policy rules can approve its proposal", async t => {
  const { a, b, as, sql } = await twoOwners(t);
  const rule = sql.prepare("INSERT INTO staging_policy_rules VALUES (?, ?, 'payments.send', 10000, 50000, NULL, 1, NULL)");
  rule.run("rule-b", b.id);
  const held = await ok(await as(a.agent.key)("propose", payment));
  assert.equal(held.autoApproved, undefined);
  assert.equal(sql.prepare("SELECT status FROM staging_proposals WHERE id = ?").get(held.id).status, "pending");
  rule.run("rule-a", a.id);
  const approved = await ok(await as(a.agent.key)("propose", payment));
  assert.equal(approved.autoApproved, true);
  assert.equal(approved.rule.id, "rule-a");
  assert.deepEqual({ ...sql.prepare("SELECT owner_approver_id, decided_by FROM staging_proposals WHERE id = ?").get(approved.id) },
    { owner_approver_id: a.id, decided_by: "policy:rule-a" });
});

test("each owner's queue holds only its proposals, sockets are refused across owners, and expiry stays in the owner's queue", async t => {
  const { a, b, propose, queueCalls, queueOwners, env, as } = await twoOwners(t);
  const { id } = await propose(a);
  assert.deepEqual(queueCalls.map(([kind, item]) => [kind, item.id]), [["upsert", id]]);
  assert.deepEqual(queueOwners, [a.id]);
  const connect = (key, route) => staging.fetch(new Request(origin + "/agents/" + route,
    { headers: { Upgrade: "websocket", Authorization: "Bearer " + key } }), env);
  await refused(await connect(b.agent.key, "approver/" + a.id), 404, "not_found");
  await refused(await connect(b.agent.key, "approval-live/" + id), 404, "unavailable");
  assert.equal(await (await connect(a.agent.key, "approver/" + a.id)).text(), "connected");
  assert.equal(await (await connect(a.agent.key, "approval-live/" + id)).text(), "connected");
  env.DB.prepare("UPDATE staging_proposals SET expires_at = 0 WHERE id = ?").bind(id).run();
  assert.equal((await ok(await as(a.agent.key)("status", { id }))).status, "expired");
  assert.deepEqual(queueCalls.at(-1), ["remove", id]);
  assert.deepEqual(queueOwners, [a.id, a.id]);
  assert.ok(!queueOwners.includes(b.id));
});

test("each owner has its own cap of twenty pending proposals", async t => {
  const { a, b, sql, as, linkAgent } = await twoOwners(t);
  // Two more agents for A, so the per-agent cap of ten is not what stops the twenty-first.
  const helpers = [a.agent, linkAgent(a.id, newAgent(sql, "agent-a2")), linkAgent(a.id, newAgent(sql, "agent-a3"))];
  for (let n = 0; n < 20; n++) await ok(await as(helpers[n % 3].key)("propose", payment));
  await refused(await as(helpers[2].key)("propose", payment), 409, "too_many_pending");
  await ok(await as(b.agent.key)("propose", payment));
});

test("migration 0022 backfills owners, expires ownerless pending rows and refuses new ownerless rows", () => {
  const sql = new DatabaseSync(":memory:");
  try {
    for (const name of migrations.slice(0, migrations.indexOf("0022_proposal_owner"))) sql.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
    sql.exec(`INSERT INTO staging_approvers (id, name, created_at) VALUES ('a', 'A', 1), ('b', 'B', 1);
      INSERT INTO staging_agents (id, name, key_hash, created_at) VALUES ('linked', 'companion', 'h1', 1), ('loose', 'executor', 'h2', 1);
      INSERT INTO staging_companions VALUES ('linked', 'a');
      INSERT INTO staging_policy_rules (id, approver_id, action, max_amount_minor, daily_limit_minor, created_at)
        VALUES ('rule-b', 'b', 'payments.send', 100, 100, 1)`);
    const add = sql.prepare(`INSERT INTO staging_proposals (id, tool, args_json, action_hash, summary, status, created_at, expires_at,
      agent_id, target_approver_id, decided_by) VALUES (?, 'payments.send', '{}', 'h', 's', ?, 1, 9e15, ?, ?, ?)`);
    add.run("targeted", "pending", "linked", "b", null);
    add.run("companion", "pending", "linked", null, null);
    add.run("ownerless", "pending", "loose", null, null);
    add.run("legacy", "pending", null, null, null);
    add.run("rejected-by-b", "rejected", "loose", null, "b");
    add.run("policy-b", "approved", "loose", null, "policy:rule-b");
    sql.exec(readFileSync(new URL("../migrations/0022_proposal_owner.sql", import.meta.url), "utf8"));
    const rows = Object.fromEntries(sql.prepare("SELECT id, owner_approver_id AS owner, status FROM staging_proposals").all()
      .map(row => [row.id, [row.owner, row.status]]));
    assert.deepEqual(rows, {
      targeted: ["b", "pending"], companion: ["a", "pending"], ownerless: [null, "expired"], legacy: [null, "expired"],
      "rejected-by-b": ["b", "rejected"], "policy-b": ["b", "approved"],
    });
    assert.throws(() => add.run("new", "pending", "linked", null, null), /proposal owner required/);
    sql.prepare(`INSERT INTO staging_proposals (id, tool, args_json, action_hash, summary, status, created_at, expires_at, owner_approver_id)
      VALUES ('owned', 'payments.send', '{}', 'h', 's', 'pending', 1, 2, 'a')`).run();
  } finally {
    sql.close();
  }
});

test("migration 0022 keeps each decided proposal with the approver who decided it, not the agent's present link", () => {
  const sql = new DatabaseSync(":memory:");
  try {
    for (const name of migrations.slice(0, migrations.indexOf("0022_proposal_owner"))) sql.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
    // "relinked" was B's agent and is now linked to A; "unlinked" was B's agent and has no link now.
    sql.exec(`INSERT INTO staging_approvers (id, name, created_at) VALUES ('a', 'A', 1), ('b', 'B', 1);
      INSERT INTO staging_agents (id, name, key_hash, created_at) VALUES ('relinked', 'companion', 'h1', 1), ('unlinked', 'executor', 'h2', 1);
      INSERT INTO staging_companions VALUES ('relinked', 'a');
      INSERT INTO staging_policy_rules (id, approver_id, action, max_amount_minor, daily_limit_minor, created_at)
        VALUES ('rule-b', 'b', 'payments.send', 100, 100, 1)`);
    const hash = "a".repeat(64);
    const add = sql.prepare(`INSERT INTO staging_proposals (id, tool, args_json, action_hash, summary, status, created_at, expires_at,
      agent_id, target_approver_id, decided_by, challenge_id) VALUES (?, 'payments.send', '{}', ?, 's', ?, 1, 9e15, ?, ?, ?, ?)`);
    // A passkey approval records its decider only on the receipt; decided_by is just 'passkey'.
    const receipt = (challenge, approver) => {
      sql.prepare(`INSERT INTO challenges (id, action_hash, summary, nonce, prompt, status, created_at, expires_at, approval_audience)
        VALUES (?, ?, 's', ?, 'p', 'approved', 1, 9e15, 'aud')`).run(challenge, hash, challenge);
      sql.prepare(`INSERT INTO approval_receipts (jti, challenge_id, audience, action_hash, issued_at, expires_at, approver_id)
        VALUES (?, ?, 'aud', ?, 1, 9e15, ?)`).run("jti-" + challenge, challenge, hash, approver);
    };
    for (const agent of ["relinked", "unlinked"]) {
      add.run(`${agent}-rejected`, hash, "rejected", agent, null, "b", null);
      add.run(`${agent}-policy`, hash, "approved", agent, null, "policy:rule-b", null);
      receipt(`${agent}-challenge`, "b");
      add.run(`${agent}-passkey`, hash, "redeemed", agent, null, "passkey", `${agent}-challenge`);
      add.run(`${agent}-expired`, hash, "expired", agent, null, null, null);
    }
    // An explicit target still wins over the decider.
    add.run("targeted-a", hash, "rejected", "relinked", "a", "b", null);
    sql.exec(readFileSync(new URL("../migrations/0022_proposal_owner.sql", import.meta.url), "utf8"));
    const rows = Object.fromEntries(sql.prepare("SELECT id, owner_approver_id AS owner, status FROM staging_proposals").all()
      .map(row => [row.id, [row.owner, row.status]]));
    assert.deepEqual(rows, {
      "relinked-rejected": ["b", "rejected"], "relinked-policy": ["b", "approved"],
      "relinked-passkey": ["b", "redeemed"], "relinked-expired": ["a", "expired"],
      "unlinked-rejected": ["b", "rejected"], "unlinked-policy": ["b", "approved"],
      "unlinked-passkey": ["b", "redeemed"], "unlinked-expired": [null, "expired"],
      "targeted-a": ["a", "rejected"],
    });
  } finally {
    sql.close();
  }
});
