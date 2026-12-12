const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { issueApprovalReceipt } = require("../dist/worker/issuance.js");
const { consumeApprovalReceipt } = require("../dist/worker/receipts.js");

const verified = {
  challenge: { id: "challenge", nonce: "nonce", actionHash: "a".repeat(64), audience: "executor" },
  credential: { id: "credential", publicKey: "fixture-public-key", userHandle: "approver", counter: 1 },
  newCounter: 2,
};

function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  for (const name of ["0001_init", "0002_approval_receipts", "0003_atomic_approval_issuance"]) {
    sqlite.exec(readFileSync(path.join(__dirname, "../migrations", name + ".sql"), "utf8"));
  }
  sqlite.prepare("INSERT INTO approval_passkeys (id, user_handle, public_key, counter) VALUES (?, ?, ?, ?)")
    .run(verified.credential.id, verified.credential.userHandle, verified.credential.publicKey, verified.credential.counter);
  const seed = (id, nonce = id === verified.challenge.id ? verified.challenge.nonce : id) => sqlite.prepare(`
    INSERT INTO challenges (id, action_hash, summary, nonce, prompt, created_at, expires_at,
                            approval_credential_id, approval_audience)
    VALUES (?, ?, 'Test action', ?, 'passkey', 100, 300, ?, ?)
  `).run(id, verified.challenge.actionHash, nonce, verified.credential.id, verified.challenge.audience);
  seed(verified.challenge.id);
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
  const state = id => ({
    challenge: sqlite.prepare("SELECT status FROM challenges WHERE id = ?").get(id ?? verified.challenge.id).status,
    counter: sqlite.prepare("SELECT counter FROM approval_passkeys").get().counter,
    receipts: sqlite.prepare("SELECT count(*) AS total FROM approval_receipts").get().total,
  });
  return { db, sqlite, seed, state };
}

test("issuance commits the challenge, credential counter and consumable receipt", async t => {
  const { db, state } = fixture(t);
  assert.equal(await issueApprovalReceipt(db, verified, "receipt", 150), true);
  assert.deepEqual(state(), { challenge: "approved", counter: 2, receipts: 1 });
  assert.equal(await issueApprovalReceipt(db, verified, "second", 151), false);
  assert.equal(await consumeApprovalReceipt(db, { ...verified.challenge, jti: "receipt" }, 151), true);
  assert.equal(await consumeApprovalReceipt(db, { ...verified.challenge, jti: "receipt" }, 152), false);
});

test("issuance requires the pending challenge and credential snapshot from verification", async t => {
  const { db, sqlite, state } = fixture(t);
  const cases = [
    { ...verified, challenge: { ...verified.challenge, nonce: "different" } },
    { ...verified, challenge: { ...verified.challenge, actionHash: "b".repeat(64) } },
    { ...verified, challenge: { ...verified.challenge, audience: "different" } },
    { ...verified, credential: { ...verified.credential, publicKey: "different" } },
    { ...verified, credential: { ...verified.credential, userHandle: "different" } },
    { ...verified, credential: { ...verified.credential, counter: 0 } },
  ];
  for (const snapshot of cases) assert.equal(await issueApprovalReceipt(db, snapshot, "receipt", 150), false);
  assert.equal(await issueApprovalReceipt(db, verified, "receipt", 300), false);
  assert.deepEqual(state(), { challenge: "pending", counter: 1, receipts: 0 });
  sqlite.exec("UPDATE approval_passkeys SET revoked_at = 140");
  assert.equal(await issueApprovalReceipt(db, verified, "receipt", 150), false);
});

test("approval challenges cannot share a nonce", t => {
  const { seed } = fixture(t);
  assert.throws(() => seed("other", verified.challenge.nonce), /UNIQUE/);
});

test("a conflicting receipt ID leaves the second challenge and counter intact", async t => {
  const { db, seed, state } = fixture(t);
  seed("other");
  assert.equal(await issueApprovalReceipt(db, verified, "receipt", 150), true);
  const next = {
    challenge: { ...verified.challenge, id: "other", nonce: "other" },
    credential: { ...verified.credential, counter: 2 },
    newCounter: 3,
  };
  assert.equal(await issueApprovalReceipt(db, next, "receipt", 151), false);
  assert.deepEqual(state("other"), { challenge: "pending", counter: 2, receipts: 1 });
});

test("a storage failure rolls back the full issuance and permits a retry", async t => {
  const { db, sqlite, state } = fixture(t);
  sqlite.exec(`
    CREATE TRIGGER reject_counter_change BEFORE UPDATE OF counter ON approval_passkeys
    BEGIN SELECT RAISE(ABORT, 'Injected write refusal'); END;
  `);
  await assert.rejects(issueApprovalReceipt(db, verified, "receipt", 150), /Injected write refusal/);
  assert.deepEqual(state(), { challenge: "pending", counter: 1, receipts: 0 });
  sqlite.exec("DROP TRIGGER reject_counter_change");
  assert.equal(await issueApprovalReceipt(db, verified, "receipt", 151), true);
});

test("zero-counter passkeys can issue a receipt once", async t => {
  const { db, sqlite, state } = fixture(t);
  sqlite.exec("UPDATE approval_passkeys SET counter = 0");
  const zero = { ...verified, credential: { ...verified.credential, counter: 0 }, newCounter: 0 };
  assert.equal(await issueApprovalReceipt(db, zero, "receipt", 150), true);
  assert.equal(await issueApprovalReceipt(db, zero, "second", 151), false);
  assert.deepEqual(state(), { challenge: "approved", counter: 0, receipts: 1 });
});
