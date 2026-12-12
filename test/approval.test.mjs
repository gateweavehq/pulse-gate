import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { generateKeyPair } from "jose";
import { actionHash } from "../shared/action.mjs";
import { approveWithPasskey, redeemSignedApproval } from "../dist/worker/approval.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/passkey.json", import.meta.url), "utf8"));
const action = { tool: "payments.send", args: { amount: 490000, recipient: "vendor@gateweave.com" } };
const audience = "fixture-executor";
const nowMs = 100_100;
const clock = () => nowMs;
const tokenConfig = { issuer: fixture.origin, keyId: "fixture-signing-key" };

async function setup(t, assertion = fixture.withVerification) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());

  for (const name of ["0001_init", "0002_approval_receipts", "0003_atomic_approval_issuance"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
  }

  const credential = { ...fixture.credential, userHandle: fixture.userHandle };
  const challenge = {
    id: "fixture-challenge", nonce: assertion.challenge, audience,
    actionHash: await actionHash(action.tool, action.args),
  };
  sqlite.prepare("INSERT INTO approval_passkeys VALUES (?, ?, ?, ?, NULL)")
    .run(credential.id, credential.userHandle, credential.publicKey, credential.counter);
  sqlite.prepare(`
    INSERT INTO challenges (id, nonce, action_hash, summary, prompt, created_at, expires_at,
                            approval_credential_id, approval_audience)
    VALUES (?, ?, ?, 'Example payment', 'passkey', 100000, 160000, ?, ?)
  `).run(challenge.id, challenge.nonce, challenge.actionHash, credential.id, audience);

  const db = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...values) {
          return {
            async first() { return statement.get(...values) ?? null; },
            async run() { return { success: true, meta: statement.run(...values) }; },
          };
        },
      };
    },
  };
  const keys = await generateKeyPair("Ed25519");
  const approve = () => approveWithPasskey(db, assertion.response, { challenge, credential }, {
    ...tokenConfig, origin: fixture.origin, rpID: fixture.rpID, privateKey: keys.privateKey,
  }, clock);
  const redeem = (token, expected, redemptionClock = () => nowMs + 1, config = {}) => redeemSignedApproval(
    db, token, expected, { ...tokenConfig, publicKey: keys.publicKey, ...config }, redemptionClock,
  );
  return { approve, redeem, sqlite };
}

test("a verified passkey issues a signed approval for one exact action and executor", async t => {
  const { approve, redeem } = await setup(t);
  const token = await approve();
  assert.ok(token);
  assert.equal(await approve(), null);

  const expected = { audience, actionHash: await actionHash(action.tool, action.args) };
  const wrongAction = await actionHash(action.tool, { ...action.args, amount: 490001 });
  assert.equal(await redeem(token, { ...expected, actionHash: wrongAction }), false);
  assert.equal(await redeem(token, { ...expected, audience: "other-executor" }), false);
  assert.equal(await redeem(token, expected, () => nowMs + 1, { issuer: "https://other.test" }), false);
  assert.equal(await redeem(token, expected, () => nowMs + 1, { keyId: "other-key" }), false);
  const wrongKeys = await generateKeyPair("Ed25519");
  assert.equal(await redeem(token, expected, () => nowMs + 1, { publicKey: wrongKeys.publicKey }), false);
  assert.equal(await redeem(token, expected), true);
  assert.equal(await redeem(token, expected), false);
});

test("an expired approval is refused and leaves the receipt unconsumed", async t => {
  const { approve, redeem, sqlite } = await setup(t);
  const token = await approve();
  assert.ok(token);
  const expected = { audience, actionHash: await actionHash(action.tool, action.args) };
  assert.equal(await redeem(token, expected, () => 220_000), false);
  let clockReads = 0;
  const crossesExpiry = () => clockReads++ === 0 ? 219_999 : 220_000;
  assert.equal(await redeem(token, expected, crossesExpiry), false);
  assert.equal(clockReads, 2);
  assert.equal(sqlite.prepare("SELECT consumed_at FROM approval_receipts").get().consumed_at, null);
});

test("a passkey assertion without user verification creates no receipt", async t => {
  const { approve, sqlite } = await setup(t, fixture.withoutVerification);
  assert.equal(await approve(), null);
  assert.equal(sqlite.prepare("SELECT count(*) AS total FROM approval_receipts").get().total, 0);
  assert.equal(sqlite.prepare("SELECT status FROM challenges").get().status, "pending");
});
