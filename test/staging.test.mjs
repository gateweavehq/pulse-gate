import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { exportJWK, generateKeyPair } from "jose";
import staging from "../dist/worker/staging.mjs";
import { actionHash } from "../shared/action.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/passkey.json", import.meta.url)));
const { origin, rpID, credential } = fixture;
const userHandle = Buffer.from("pulsegate-staging-tester").toString("base64url");
const audience = "pulsegate-staging-executor";
const summary = "Send €4,900.00 to vendor@example.com (test only)";
const digest = await actionHash("payments.send", {
  currency: "EUR", amountMinor: 490000, recipient: "vendor@example.com",
});
const api = "/staging/api/";
const routes = ["enroll/start", "enroll/finish", "approval/start", "approval/finish", "approval/reject", "redeem"];

async function setup(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  for (const name of ["0001_init", "0002_approval_receipts", "0003_atomic_approval_issuance", "0004_staging_enrollments"]) {
    sql.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
  }
  const DB = {
    prepare(query) {
      const statement = sql.prepare(query);
      return {
        bind(...values) {
          return {
            first: () => statement.get(...values) ?? null,
            run: () => ({ success: true, meta: { changes: statement.run(...values).changes } }),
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
  const env = {
    DB, STAGING_ENABLED: "true", STAGING_ORIGIN: origin, STAGING_ACCESS_KEY: "a".repeat(40),
    STAGING_SIGNING_JWK: JSON.stringify(await exportJWK(privateKey)),
  };
  async function request(route, { method = "POST", body = {}, raw, key = env.STAGING_ACCESS_KEY,
    headerOrigin = origin, urlOrigin = origin } = {}) {
    const path = route.startsWith("/") ? route : api + route;
    const headers = { Origin: headerOrigin, "Content-Type": "application/json" };
    if (key != null) headers.Authorization = `Bearer ${key}`;
    return staging.fetch(new Request(urlOrigin + path, {
      method, headers, body: method === "GET" ? undefined : raw ?? JSON.stringify(body),
    }), env);
  }
  function seedPasskey(handle = userHandle, revoked = null) {
    sql.prepare("INSERT INTO approval_passkeys (id, user_handle, public_key, counter, revoked_at) VALUES (?, ?, ?, ?, ?)")
      .run(credential.id, handle, credential.publicKey, credential.counter, revoked);
  }
  return { sql, env, request, seedPasskey };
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
