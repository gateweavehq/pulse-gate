const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { consumeApprovalReceipt } = require("../dist/worker/receipts.js");

const identity = { jti: "receipt-1", audience: "executor-1", actionHash: "a".repeat(64) };
const migration = name => readFileSync(path.join(__dirname, "../migrations", name), "utf8");

function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(migration("0001_init.sql"));
  sqlite.prepare(`
    INSERT INTO challenges (id, action_hash, summary, nonce, prompt, status, created_at, expires_at)
    VALUES ('challenge-1', ?, 'Example action', 'nonce-1', 'prompt', 'approved', 90, 150)
  `).run(identity.actionHash);
  const legacyInsert = sqlite.prepare(
    "INSERT INTO tokens (token, challenge_id, action_hash, created_at) VALUES (?, 'challenge-1', ?, 100)",
  );
  legacyInsert.run("old-draft-row", identity.actionHash);
  sqlite.exec(migration("0002_approval_receipts.sql"));
  const insert = sqlite.prepare(`
    INSERT INTO approval_receipts (jti, challenge_id, audience, action_hash, issued_at, expires_at)
    VALUES (?, 'challenge-1', ?, ?, 100, 200)
  `);
  insert.run(identity.jti, identity.audience, identity.actionHash);

  const db = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...values) {
          return {
            async run() {
              const { changes } = statement.run(...values);
              return { success: true, meta: { changes } };
            },
          };
        },
      };
    },
  };
  return { db, sqlite, insert, legacyInsert };
}

test("an available approval receipt can be consumed only once", async t => {
  const { db, sqlite } = fixture(t);
  assert.equal(await consumeApprovalReceipt(db, identity, 100), true);
  assert.equal(await consumeApprovalReceipt(db, identity, 101), false);
  assert.equal(sqlite.prepare("SELECT consumed_at FROM approval_receipts").get().consumed_at, 100);
});

test("consumption requires a matching identity and active lifetime", async t => {
  const { db } = fixture(t);
  for (const [receipt, now] of [
    [{ ...identity, jti: "missing" }, 150],
    [{ ...identity, audience: "executor-2" }, 150],
    [{ ...identity, actionHash: "b".repeat(64) }, 150],
    [identity, 99],
    [identity, 200],
  ]) {
    assert.equal(await consumeApprovalReceipt(db, receipt, now), false);
  }
  assert.equal(await consumeApprovalReceipt(db, identity, 199), true);
});

test("a challenge can have only one receipt", t => {
  const { insert } = fixture(t);
  assert.throws(() => insert.run("receipt-2", identity.audience, identity.actionHash), /UNIQUE/);
});

test("migration preserves draft rows and old writes without making them redeemable", async t => {
  const { db, sqlite, legacyInsert } = fixture(t);
  legacyInsert.run("new-draft-row", identity.actionHash);
  assert.equal(sqlite.prepare("SELECT count(*) AS total FROM tokens").get().total, 2);
  assert.equal(await consumeApprovalReceipt(db, { ...identity, jti: "old-draft-row" }, 150), false);
  assert.equal(await consumeApprovalReceipt(db, { ...identity, jti: "new-draft-row" }, 150), false);
});
