import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from "jose";
import { actionHash } from "../shared/action.mjs";

const hooks = registerHooks({
  resolve: (specifier, context, next) => specifier === "agents"
    ? { url: new URL("./fixtures/agent.mjs", import.meta.url).href, shortCircuit: true } : next(specifier, context),
});
const { default: staging } = await import("../dist/worker/staging.mjs");
const { demoLimits } = await import("../dist/worker/demo.mjs");
hooks.deregister();

const origin = "https://pulse.test", rpID = "pulse.test", audience = "demo-booking-desk";
const key = "k".repeat(40), network = "a".repeat(64);
const stay = { room: "granary", arrival: "2027-02-10", departure: "2027-02-12", guests: 2, guest_name: "Sample Guest", total_eur: 196 };
const sha = value => createHash("sha256").update(value).digest();
const folder = new URL("../migrations/", import.meta.url);

/** D1 over node:sqlite. Each statement and each batch is atomic, as on D1. */
function database(sql) {
  const total = sql.prepare("SELECT total_changes() AS n");
  const bound = (statement, values) => ({
    bind: (...next) => bound(statement, next),
    first: async () => statement.get(...values) ?? null,
    all: async () => ({ results: statement.all(...values) }),
    now() {
      const before = total.get().n;
      statement.run(...values);
      return { success: true, meta: { changes: total.get().n - before } };
    },
    async run() { return this.now(); },
  });
  return {
    prepare: query => bound(sql.prepare(query), []),
    async batch(statements) {
      sql.exec("BEGIN");
      try {
        const results = statements.map(statement => statement.now());
        sql.exec("COMMIT");
        return results;
      } catch (error) { sql.exec("ROLLBACK"); throw error; }
    },
  };
}

/** A software passkey: what a browser answers to create() and get(). */
function device({ verified = true } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const id = randomBytes(32);
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, "base64url")], [-3, Buffer.from(y, "base64url")]]));
  const flags = verified ? 0x05 : 0x01;
  const answer = response => ({ type: "public-key", id: id.toString("base64url"), rawId: id.toString("base64url"), clientExtensionResults: {}, response });
  const clientData = (type, challenge, extra) => Buffer.from(JSON.stringify({ type, challenge, origin, ...extra }));
  return {
    id: id.toString("base64url"),
    create(options, extra) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(id.length);
      const authData = Buffer.concat([sha(rpID), Buffer.from([flags | 0x40]), Buffer.alloc(4), Buffer.alloc(16), length, id, Buffer.from(cose)]);
      return answer({ clientDataJSON: clientData("webauthn.create", options.challenge, extra).toString("base64url"),
        attestationObject: Buffer.from(isoCBOR.encode(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(authData)]]))).toString("base64url") });
    },
    get(options, extra) {
      const data = clientData("webauthn.get", options.challenge, extra);
      const auth = Buffer.concat([sha(rpID), Buffer.from([flags, 0, 0, 0, 0])]);
      return answer({ clientDataJSON: data.toString("base64url"), authenticatorData: auth.toString("base64url"),
        signature: sign("sha256", Buffer.concat([auth, sha(data)]), privateKey).toString("base64url") });
    },
  };
}

async function setup(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-04T10:00:00Z") });
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  for (const name of readdirSync(folder).sort()) sql.exec(readFileSync(new URL(name, folder), "utf8"));
  const { privateKey } = await generateKeyPair("Ed25519", { extractable: true });
  const env = { DB: database(sql), STAGING_ENABLED: "true", STAGING_ORIGIN: origin, STAGING_SIGNING_JWK: JSON.stringify(await exportJWK(privateKey)),
    DEMO_DOOR: "on", DEMO_DOOR_KEY: key, DEMO_DOOR_AUDIENCE: audience };
  const send = async (path, body, headers) => {
    const response = await staging.fetch(new Request(origin + "/api/" + path, { method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...headers } }), env, { waitUntil() {} });
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, ...await response.json() };
  };
  const site = (path, body, token = key) => send("demo/" + path, body, { Authorization: `Bearer ${token}` });
  const page = (path, body, from = origin) => send("demo/" + path, body, { Origin: from });
  const ask = (args = stay, from = network) => site("request", { action: "book_stay", args, network: from });
  const codeOf = opened => new URL(opened.url).hash.slice(1);
  async function enroll(code, phone = device()) {
    const { options } = await page("passkey/start", { code });
    assert.equal((await page("passkey/finish", { code, response: phone.create(options) })).credentialId, phone.id);
    return phone;
  }
  async function approve(code, phone) {
    const { options } = await page("approve/start", { code, credentialId: phone.id });
    return page("approve/finish", { code, response: phone.get(options) });
  }
  return { sql, env, send, site, page, ask, codeOf, enroll, approve, tick: ms => t.mock.timers.tick(ms) };
}

test("a visitor approves one booking and the site uses the receipt once", async t => {
  const { env, site, page, ask, codeOf, enroll, approve, send, sql } = await setup(t);
  const opened = await ask();
  assert.equal(opened.status, 200);
  assert.equal(new URL(opened.url).pathname, "/demo");
  const code = codeOf(opened);
  assert.ok(!JSON.stringify(sql.prepare("SELECT * FROM demo_requests").all()).includes(code));
  const shown = await page("open", { code });
  assert.deepEqual(shown.view.facts, [["Room", "Granary"], ["Arrival", "Wed, 10 Feb 2027"], ["Departure", "Fri, 12 Feb 2027 (2 nights)"],
    ["Guests", "2"], ["Name", "Sample Guest"], ["Total", "€196"]]);
  assert.equal((await site("status", { id: opened.id })).status, "pending");

  const phone = await enroll(code);
  assert.equal((await approve(code, phone)).status, "approved");
  const { receipt, status } = await site("status", { id: opened.id });
  assert.equal(status, "approved");
  assert.deepEqual(await site("status", { id: opened.id }), { status: "collected" });
  assert.equal(sql.prepare("SELECT receipt FROM demo_requests").get().receipt, null);

  const keys = await (await staging.fetch(new Request(origin + "/.well-known/jwks.json"), env, {})).json();
  const { payload, protectedHeader } = await jwtVerify(receipt, createLocalJWKSet(keys), { issuer: origin, audience, typ: "pulsegate-approval+jwt", currentDate: new Date() });
  assert.equal(protectedHeader.alg, "Ed25519");
  assert.equal(payload.act, await actionHash("book_stay", stay));
  assert.equal(payload.exp - payload.iat, 120);
  assert.equal(payload.demo, true);
  assert.equal(payload.practice, undefined);

  // No use at the staging executor, and none for other details.
  const other = await send("redeem", { token: receipt }, { Origin: origin });
  assert.notEqual(other.status, 200);
  assert.equal((await site("redeem", { receipt, action: "book_stay", args: { ...stay, guest_name: "Someone Else" } })).error, "receipt_refused");
  assert.deepEqual(await site("redeem", { receipt, action: "book_stay", args: stay }), { status: 200, redeemed: true });
  assert.equal((await site("redeem", { receipt, action: "book_stay", args: stay })).error, "receipt_refused");

  // The same device needs no second passkey for the next request.
  const next = codeOf(await ask());
  assert.equal((await approve(next, phone)).status, "approved");
});

test("two approvals at once give one receipt", async t => {
  const { sql, ask, codeOf, enroll, page, site } = await setup(t);
  const opened = await ask(), code = codeOf(opened), phone = await enroll(code);
  const { options } = await page("approve/start", { code, credentialId: phone.id });
  const answers = await Promise.all([1, 2].map(() => page("approve/finish", { code, response: phone.get(options) })));
  assert.equal(answers.filter(answer => answer.status === "approved").length, 1);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM approval_receipts").get().n, 1);
  const collected = await Promise.all([1, 2].map(() => site("status", { id: opened.id })));
  assert.equal(collected.filter(answer => answer.receipt).length, 1);
  assert.equal((await page("decline", { code })).error, "request_closed");
});

test("a decline ends the request", async t => {
  const { ask, codeOf, enroll, page, site } = await setup(t);
  const opened = await ask(), code = codeOf(opened), phone = await enroll(code);
  const { options } = await page("approve/start", { code, credentialId: phone.id });
  assert.equal((await page("decline", { code })).status, "declined");
  assert.equal((await page("approve/finish", { code, response: phone.get(options) })).error, "request_closed");
  assert.deepEqual(await site("status", { id: opened.id }), { status: "declined" });
  assert.equal((await page("open", { code })).status, "declined");
});

test("a request ends after two minutes, and so does its receipt", async t => {
  const { ask, codeOf, enroll, approve, page, site, tick } = await setup(t);
  const late = await ask(), lateCode = codeOf(late), phone = await enroll(lateCode);
  const { options } = await page("approve/start", { code: lateCode, credentialId: phone.id });
  tick(120_000);
  assert.equal((await page("approve/finish", { code: lateCode, response: phone.get(options) })).error, "request_closed");
  assert.equal((await page("passkey/start", { code: lateCode })).error, "request_closed");
  assert.equal((await page("open", { code: lateCode })).status, "expired");
  assert.deepEqual(await site("status", { id: late.id }), { status: "expired" });

  const opened = await ask();
  await approve(codeOf(opened), phone);
  const { receipt } = await site("status", { id: opened.id });
  tick(121_000);
  assert.equal((await site("redeem", { receipt, action: "book_stay", args: stay })).error, "receipt_expired");
});

test("the switch closes the door at once, also for open requests and given receipts", async t => {
  const { env, ask, codeOf, enroll, approve, page, site } = await setup(t);
  const opened = await ask(), code = codeOf(opened), phone = await enroll(code);
  await approve(code, phone);
  const { receipt } = await site("status", { id: opened.id });
  const waiting = codeOf(await ask());
  for (const change of [{ DEMO_DOOR: "off" }, { DEMO_DOOR: undefined }, { DEMO_DOOR: "ON" }, { DEMO_DOOR_KEY: undefined }, { DEMO_DOOR_KEY: "short" }, { DEMO_DOOR_AUDIENCE: "" }]) {
    const before = { ...env };
    Object.assign(env, change);
    for (const answer of [await ask(), await page("open", { code: waiting }), await page("approve/start", { code: waiting, credentialId: phone.id }),
      await site("status", { id: opened.id }), await site("redeem", { receipt, action: "book_stay", args: stay })]) {
      assert.deepEqual(answer, { status: 404, error: "demo_closed" });
    }
    Object.assign(env, before);
  }
  assert.equal((await page("open", { code: waiting })).status, "pending");
});

test("only the site's key opens, reads and redeems; only the page's own origin decides", async t => {
  const { ask, site, page, codeOf } = await setup(t);
  const opened = await ask(), code = codeOf(opened);
  for (const path of ["request", "status", "redeem"]) {
    assert.equal((await site(path, { id: opened.id }, "k".repeat(39) + "x")).status, 401);
    assert.equal((await page(path, { id: opened.id })).status, 401);
  }
  for (const path of ["open", "passkey/start", "approve/start", "decline"]) assert.equal((await page(path, { code }, "https://elsewhere.test")).status, 401);
  assert.equal((await page("open", { code: code.slice(1) })).error, "link_unknown");
  assert.equal((await page("open", { code: opened.id })).error, "link_unknown");
  assert.equal((await page("open", {})).error, "link_unknown");
  assert.equal((await page("nothing", { code })).status, 404);
});

test("one network and one day have a limit", async t => {
  const { sql, ask, tick } = await setup(t);
  const many = await Promise.all(Array.from({ length: demoLimits.perNetworkHour + 3 }, () => ask()));
  assert.equal(many.filter(answer => answer.status === 200).length, demoLimits.perNetworkHour);
  assert.equal(many.at(-1).error, "network_limit");
  assert.equal((await ask(stay, "b".repeat(64))).status, 200);
  tick(3_600_001);
  assert.equal((await ask()).status, 200);
  sql.prepare("UPDATE demo_days SET requests = ?").run(demoLimits.perDay);
  const rows = sql.prepare("SELECT count(*) AS n FROM demo_requests").get().n;
  assert.equal((await ask(stay, "c".repeat(64))).error, "daily_limit");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM demo_requests").get().n, rows);
  tick(86_400_000);
  assert.equal((await ask(stay, "c".repeat(64))).status, 200);
});

test("a device without a person's check, a framed page and a strange passkey are refused", async t => {
  const { ask, codeOf, enroll, page, sql } = await setup(t);
  const code = codeOf(await ask());
  const silent = device({ verified: false });
  let { options } = await page("passkey/start", { code });
  assert.equal((await page("passkey/finish", { code, response: silent.create(options) })).error, "passkey_refused");
  ({ options } = await page("passkey/start", { code }));
  assert.equal((await page("passkey/finish", { code, response: device().create(options, { crossOrigin: true }) })).error, "passkey_refused");
  assert.equal((await page("passkey/finish", { code, response: device().create(options) })).error, "request_closed");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM approval_passkeys").get().n, 0);

  const phone = await enroll(code);
  assert.equal((await page("passkey/start", { code })).error, "request_closed");
  assert.equal((await page("approve/start", { code, credentialId: device().id })).error, "passkey_unknown");
  ({ options } = await page("approve/start", { code, credentialId: phone.id }));
  assert.equal((await page("approve/finish", { code, response: device().get(options) })).error, "passkey_refused");
  assert.equal((await page("approve/finish", { code, response: phone.get({ challenge: "x".repeat(43) }) })).error, "passkey_refused");
  assert.equal((await page("approve/finish", { code })).error, "passkey_refused");
  assert.equal((await page("approve/finish", { code, response: phone.get(options) })).status, "approved");
});

test("only passkey steps count against the limit per minute", async t => {
  const { env, ask, codeOf, page } = await setup(t);
  const code = codeOf(await ask()), keys = [];
  env.CEREMONY_LIMITER = { limit: async ({ key }) => { keys.push(key); return { success: false }; } };
  for (const path of ["passkey/start", "passkey/finish", "approve/start", "approve/finish"]) assert.equal((await page(path, { code })).error, "busy");
  assert.deepEqual(new Set(keys), new Set(["demo:unknown"]));
  assert.equal((await page("open", { code })).status, "pending");
  assert.equal((await page("decline", { code })).status, "declined");
});

test("a demo passkey opens no staging session", async t => {
  const { ask, codeOf, enroll, send } = await setup(t);
  const phone = await enroll(codeOf(await ask()));
  const { id, options } = await send("session/start", {}, { Origin: origin });
  const answer = await send("session/finish", { id, response: phone.get(options) }, { Origin: origin });
  assert.deepEqual(answer, { status: 403, error: "passkey_refused" });
});

test("only a full, real stay can be asked for", async t => {
  const { ask, site } = await setup(t);
  const bad = [null, [], {}, { ...stay, room: "The Room" }, { ...stay, arrival: "2027-02-30" }, { ...stay, departure: stay.arrival }, { ...stay, departure: "2027-03-10" },
    { ...stay, guests: 0 }, { ...stay, guests: 1.5 }, { ...stay, guest_name: " Sample" }, { ...stay, guest_name: "a\u202eb" }, { ...stay, guest_name: "x".repeat(81) },
    { ...stay, total_eur: "196" }, { ...stay, extra: 1 }];
  for (const args of bad) assert.equal((await ask(args)).error, "invalid_action", JSON.stringify(args));
  assert.equal((await site("request", { action: "payments.send", args: stay, network })).error, "invalid_action");
  assert.equal((await ask(stay, "203.0.113.7")).error, "invalid_network");
});

test("everything is gone within a day, also when the door is shut", async t => {
  const { sql, env, ask, codeOf, enroll, approve, tick } = await setup(t);
  sql.prepare("INSERT INTO approval_passkeys (id, user_handle, public_key, counter) VALUES ('kept', 'kept', 'kept', 0)").run();
  const first = codeOf(await ask());
  const phone = await enroll(first);
  await approve(first, phone);
  tick(12 * 3_600_000 - 1000);
  await approve(codeOf(await ask()), phone);
  env.DEMO_DOOR = "off";
  const clean = () => staging.scheduled({}, env);
  await clean();
  assert.equal(sql.prepare("SELECT count(*) AS n FROM approval_receipts").get().n, 2);
  tick(12 * 3_600_000 + 1000);
  await clean();
  await clean();
  for (const table of ["demo_requests", "demo_passkeys", "approval_receipts", "challenges"]) {
    assert.equal(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
  }
  assert.deepEqual(sql.prepare("SELECT id FROM approval_passkeys").all().map(row => row.id), ["kept"]);
});
