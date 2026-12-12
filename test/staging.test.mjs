import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { exportJWK, generateKeyPair } from "jose";
import { registerHooks } from "node:module";
import { actionHash } from "../shared/action.mjs";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "agents" ? { url: new URL("./fixtures/agent.mjs", import.meta.url).href, shortCircuit: true }
      : next(specifier, context);
  },
});
const { default: staging, ApprovalLive } = await import("../dist/worker/staging.mjs");
hooks.deregister();

const fixture = JSON.parse(readFileSync(new URL("./fixtures/passkey.json", import.meta.url)));
const { origin, rpID, credential } = fixture;
const userHandle = Buffer.from("pulsegate-staging-tester").toString("base64url");
const audience = "pulsegate-staging-executor";
const summary = "Send €4,900.00 to vendor@gateweave.com (test only)";
const digest = await actionHash("payments.send", {
  currency: "EUR", amountMinor: 490000, recipient: "vendor@gateweave.com",
});
const api = "/staging/api/";
const routes = ["enroll/start", "enroll/finish", "approval/start", "approval/finish", "approval/reject", "redeem"];

async function setup(t) {
  const sql = new DatabaseSync(":memory:");
  let total;
  t.after(() => sql.close());
  for (const name of ["0001_init", "0002_approval_receipts", "0003_atomic_approval_issuance", "0004_staging_enrollments", "0005_staging_proposals"]) {
    sql.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
  }
  total = sql.prepare("SELECT total_changes() AS n");
  const DB = {
    prepare(query) {
      const statement = sql.prepare(query);
      return {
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
  const env = {
    ApprovalLive: binding,
    DB, STAGING_ENABLED: "true", STAGING_ORIGIN: origin, STAGING_ACCESS_KEY: "a".repeat(40),
    STAGING_AGENT_KEY: "g".repeat(40), STAGING_SIGNING_JWK: JSON.stringify(await exportJWK(privateKey)),
  };
  async function request(route, { method = "POST", body = {}, raw, key = env.STAGING_ACCESS_KEY,
    headerOrigin = origin, urlOrigin = origin } = {}) {
    const path = route.startsWith("/") ? route : api + route;
    const headers = { Origin: headerOrigin, "Content-Type": "application/json" };
    if (headerOrigin === null) delete headers.Origin;
    if (key != null) headers.Authorization = `Bearer ${key}`;
    return staging.fetch(new Request(urlOrigin + path, {
      method, headers, body: method === "GET" ? undefined : raw ?? JSON.stringify(body),
    }), env);
  }
  function seedPasskey(handle = userHandle, revoked = null) {
    sql.prepare("INSERT INTO approval_passkeys (id, user_handle, public_key, counter, revoked_at) VALUES (?, ?, ?, ?, ?)")
      .run(credential.id, handle, credential.publicKey, credential.counter, revoked);
  }
  const agent = (route, body = {}) => request("agent/" + route, { body, key: env.STAGING_AGENT_KEY, headerOrigin: null });
  return { sql, env, request, seedPasskey, agent, publications };
}

async function ok(response) {
  assert.equal(response.status, 200);
  return response.json();
}

async function refused(response, status, code) {
  assert.equal(response.status, status);
  // Exact public error shape also checks every denial for leaked details or stack traces.
  assert.deepEqual(await response.json(), { error: code });
}

test("disabled staging and non-API paths are hidden", async t => {
  const { env, request } = await setup(t);
  delete env.STAGING_ENABLED;
  for (const path of [...routes, "missing", "/staging", "/"]) {
    await refused(await request(path), 404, "not_found");
  }
  env.STAGING_ENABLED = "true";
  for (const path of ["/staging", "/staging/api", "/", "missing"]) {
    await refused(await request(path), 404, "not_found");
  }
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
    await refused(await request("enroll/start", options), 401, "unauthorized");
  }
  env.STAGING_ACCESS_KEY = "a".repeat(31);
  await refused(await request("enroll/start"), 401, "unauthorized");
});

test("request bodies are capped at 16 KiB", async t => {
  const { request } = await setup(t);
  const raw = '{"x":""}'.padEnd(16_384);
  await ok(await request("enroll/start", { raw }));
  await refused(await request("enroll/start", { raw: raw + " " }), 413, "request_too_large");
});

test("requests require a JSON object", async t => {
  const { request } = await setup(t);
  for (const raw of ["{", "[]", "null"]) {
    await refused(await request("enroll/start", { raw }), 400, "invalid_request");
  }
});

test("enrollment start requires user verification and replaces expired rows", async t => {
  const { sql, request } = await setup(t);
  const expired = await ok(await request("enroll/start"));
  sql.prepare("UPDATE staging_enrollments SET expires_at = 0 WHERE id = ?").run(expired.id);
  const { id, options } = await ok(await request("enroll/start"));
  assert.equal(options.authenticatorSelection.userVerification, "required");
  assert.notEqual(id, expired.id);
  assert.deepEqual(sql.prepare("SELECT id, challenge FROM staging_enrollments").all().map(row => ({ ...row })),
    [{ id, challenge: options.challenge }]);
});

test("unknown and expired enrollments cannot finish", async t => {
  const { sql, request } = await setup(t);
  const { id } = await ok(await request("enroll/start"));
  sql.prepare("UPDATE staging_enrollments SET expires_at = 0 WHERE id = ?").run(id);
  for (const enrollment of ["unknown", id]) {
    await refused(await request("enroll/finish", { body: { id: enrollment } }), 409, "enrollment_expired");
  }
});

// A 'none' attestation, as requested by enroll/start, needs no attestation signature.
function registration(challenge, context) {
  const id = Buffer.from(credential.id, "base64url");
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
    type: "public-key", id: credential.id, rawId: credential.id, clientExtensionResults: {},
    response: {
      clientDataJSON: Buffer.from(JSON.stringify(clientData)).toString("base64url"),
      attestationObject: Buffer.from(attestation).toString("base64url"),
    },
  };
}

test("enrollment finish accepts only top-level registration", async t => {
  const { sql, request } = await setup(t);
  const { id, options } = await ok(await request("enroll/start"));
  const finish = context => request("enroll/finish", { body: { id, response: registration(options.challenge, context) } });
  await refused(await finish({ crossOrigin: true }), 403, "passkey_refused");
  await refused(await finish({ topOrigin: origin }), 403, "passkey_refused");
  assert.deepEqual(await ok(await finish({ crossOrigin: false })), { credentialId: credential.id });
  assert.equal(sql.prepare("SELECT user_handle FROM approval_passkeys WHERE id = ?").get(credential.id).user_handle, userHandle);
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
  assert.equal(typeof token, "string");
  await refused(await finish(assertion), 409, "approval_unavailable");

  const redeem = token => request("redeem", { body: { token } });
  const [header, payload, signature] = token.split(".");
  const tampered = (signature.startsWith("A") ? "B" : "A") + signature.slice(1);
  await refused(await redeem([header, payload, tampered].join(".")), 409, "receipt_refused");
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
    await refused(await request("agent/pending", { key }), 401, "unauthorized");
  }
  assert.deepEqual(await ok(await agent("pending")), []);
  await refused(await request("proposal", { headerOrigin: null }), 401, "unauthorized");
  await refused(await request("proposal", { key: env.STAGING_AGENT_KEY }), 401, "unauthorized");
  for (const value of [undefined, "short"]) {
    env.STAGING_AGENT_KEY = value;
    await refused(await agent("pending"), 401, "unauthorized");
  }
});

test("allowlist validates exact payment arguments and constructs the summary", async t => {
  const { request, agent } = await setup(t);
  for (const body of [{ ...payment, tool: "other" }, { args: {} }, ...[
    { extra: true }, { amountMinor: 0 }, { amountMinor: 1.2 }, { amountMinor: 1000001 },
    { amountMinor: "1234" }, { recipient: "invalid" }, { recipient: "a".repeat(250) + "@mail.test" }, { currency: "USD" },
  ].map(patch => ({ ...payment, args: { ...payment.args, ...patch } }))]) {
    await refused(await agent("propose", body), 400, "action_not_allowed");
  }
  const result = await ok(await agent("propose", { ...payment, summary: "wrong" }));
  assert.equal(result.summary, "Send €12.34 to vendor@gateweave.com (test only)");
  assert.equal(result.approvalUrl, origin + "/staging/#approve=" + result.id);
  const [pending] = await ok(await agent("pending"));
  assert.deepEqual(pending, { ...payment, ...result, expiresAt: pending.expiresAt });
  assert.deepEqual(await ok(await request("proposal", { body: { id: result.id } })),
    { ...payment, summary: result.summary, expiresAt: pending.expiresAt, status: "pending" });
});

test("pending cap excludes expired proposals and lists newest first", async t => {
  const { sql, agent } = await setup(t);
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push((await ok(await agent("propose", payment))).id);
  await refused(await agent("propose", payment), 409, "too_many_pending");
  assert.deepEqual((await ok(await agent("pending"))).map(p => p.id), ids.reverse());
  sql.prepare("UPDATE staging_proposals SET expires_at = 0 WHERE id = ?").run(ids[0]);
  assert.deepEqual(await ok(await agent("status", { id: ids[0] })), { expiresAt: 0, status: "expired" });
  await ok(await agent("propose", payment));
});

async function startProposal(t) {
  const context = await setup(t);
  const { seedPasskey, agent, request } = context;
  seedPasskey();
  const { id } = await ok(await agent("propose", payment));
  const start = () => request("approval/start", { body: { proposalId: id, credentialId: credential.id } });
  const challenge = await ok(await start());
  return { ...context, id, challenge, start };
}

test("only an expired pending challenge can be replaced and rejection publishes no token", async t => {
  const { sql, agent, request, id, challenge, start, publications } = await startProposal(t);
  await refused(await start(), 409, "approval_unavailable");
  sql.prepare("UPDATE challenges SET expires_at = 0 WHERE id = ?").run(challenge.id);
  const replacement = await ok(await start());
  await refused(await request("approval/reject", { body: { id: challenge.id } }), 409, "approval_unavailable");
  await ok(await request("approval/reject", { body: { id: replacement.id } }));
  const status = await ok(await agent("status", { id }));
  assert.deepEqual(publications.map(p => [p.id, p.state.status]), [[id, "pending"], [id, "rejected"]]);
  assert.deepEqual(status, { status: "rejected", expiresAt: status.expiresAt });
});

async function approveProposal(t, beforeFinish) {
  const context = await startProposal(t);
  const { sql, request, challenge } = context;
  beforeFinish?.(context);
  const fixtureAssertion = fixture.withVerification;
  sql.prepare("UPDATE challenges SET nonce = ? WHERE id = ?").run(fixtureAssertion.challenge, challenge.id);
  const assertion = structuredClone(fixtureAssertion.response);
  assertion.response.userHandle = userHandle;
  assert.deepEqual(await ok(await request("approval/finish", { body: { id: challenge.id, response: assertion } })),
    { approved: true });
  return context;
}

test("finish verifies the stored proposal digest", async t => {
  const { agent, id } = await approveProposal(t);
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
  const { agent, id, publications } = await approveProposal(t);
  const { token } = await ok(await agent("status", { id }));
  const redeem = args => agent("redeem", { id, token, tool: payment.tool, args });
  await refused(await redeem({ ...payment.args, amountMinor: 1235 }), 409, "receipt_refused");
  assert.deepEqual(await ok(await redeem(payment.args)), { simulated: true });
  await refused(await redeem(payment.args), 409, "receipt_refused");
  assert.equal((await ok(await agent("status", { id }))).status, "redeemed");
  assert.deepEqual(publications.map(p => [p.id, p.state.status]), [[id, "pending"], [id, "approved"], [id, "redeemed"]]);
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
  const url = origin + "/staging/agents/approval-live/" + id;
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
  const { env, agent } = await setup(t);
  const { id } = await ok(await agent("propose", payment));
  const connect = (name, key, upgrade = true) => staging.fetch(new Request(
    origin + "/staging/agents/approval-live/" + name,
    { headers: { ...(upgrade && { Upgrade: "websocket" }), ...(key && { Authorization: "Bearer " + key }) } }), env);
  for (const key of [undefined, "x".repeat(40)]) await refused(await connect(id, key), 401, "unauthorized");
  await refused(await connect("missing", env.STAGING_AGENT_KEY), 404, "not_found");
  await refused(await connect(id, env.STAGING_AGENT_KEY, false), 404, "not_found");
  await refused(await connect(id + "/extra", env.STAGING_AGENT_KEY), 404, "not_found");
  assert.equal(await (await connect(id, env.STAGING_AGENT_KEY)).text(), "connected");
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
