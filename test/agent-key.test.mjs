import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { agentKeyId, keyHash, matchesHash } from "../shared/agent-key.mjs";

test("key parser validates base32 ids and canonical 32-byte secrets", () => {
  const id = "abcdef234567";
  const secret = randomBytes(32).toString("base64url");
  const key = `pgk_${id}_${secret}`;
  assert.equal(agentKeyId(key), id);
  for (const value of [key.toUpperCase(), key.slice(1), key.slice(0, -1), key + "=", key.replace(id, id + "a"),
    key.replace(id, id.replace("a", "1")), key.slice(0, -1) + "B"]) {
    assert.equal(agentKeyId(value), undefined);
  }
  const hash = createHash("sha256").update(key).digest("hex");
  assert.equal(keyHash(key), hash);
  assert.ok(matchesHash(key, hash));
  assert.equal(matchesHash(key + "x", hash), false);
  assert.equal(matchesHash(key, hash.slice(1)), false);
});

test("key script writes a private file and prints only the hashed INSERT", t => {
  const dir = mkdtempSync(join(tmpdir(), "pulsegate-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "executor.key");
  const name = "executor's key";
  const run = () => spawnSync(process.execPath, ["scripts/agent-key.mjs", name, "--out", path], { encoding: "utf8" });
  const result = run();
  assert.equal(result.status, 0);
  const key = readFileSync(path, "utf8");
  const id = agentKeyId(key);
  assert.ok(id);
  assert.equal(Buffer.from(key.slice(17), "base64url").length, 32);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(!result.stdout.includes(key));
  assert.ok(!result.stderr.length);
  assert.ok(/^INSERT INTO staging_agents [^\n]+;\n$/.test(result.stdout));
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE staging_proposals (id TEXT)");
  db.exec(readFileSync("migrations/0007_staging_agents.sql", "utf8"));
  db.exec(result.stdout);
  const row = db.prepare("SELECT * FROM staging_agents").get();
  assert.equal(row.name, name);
  assert.equal(row.id, id);
  assert.equal(row.key_hash, keyHash(key));
  assert.equal(row.revoked_at, null);
  const revoke = spawnSync(process.execPath, ["scripts/agent-key.mjs", "--revoke", id], { encoding: "utf8" });
  assert.equal(revoke.status, 0);
  db.exec(revoke.stdout);
  assert.ok(db.prepare("SELECT revoked_at FROM staging_agents WHERE id = ?").get(id).revoked_at > 0);
  assert.notEqual(run().status, 0);
  assert.ok(readFileSync(path, "utf8") === key);
});

test("invite script prints only a hashed INSERT and writes the code once", t => {
  const dir = mkdtempSync(join(tmpdir(), "pulsegate-invite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "invite");
  const name = "O'Brien";
  const run = () => spawnSync(process.execPath, ["scripts/approver-invite.mjs", name, "--out", path], { encoding: "utf8" });
  const before = Date.now();
  const { status, stdout, stderr } = run();
  const code = readFileSync(path, "utf8");
  assert.equal(status, 0);
  assert.equal(stderr, "");
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(Buffer.from(code, "base64url").length >= 16);
  assert.ok(!stdout.includes(code));
  assert.match(stdout, /^INSERT INTO staging_invites [^\n]+;\n$/);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE staging_invites(code_hash TEXT, approver_name TEXT, expires_at INTEGER)");
  db.exec(stdout);
  const row = db.prepare("SELECT * FROM staging_invites").get();
  assert.equal(row.code_hash, keyHash(code));
  assert.equal(row.approver_name, name);
  assert.ok(row.expires_at >= before + 86400000 && row.expires_at <= Date.now() + 86400000);
  assert.notEqual(run().status, 0);
  assert.equal(readFileSync(path, "utf8"), code);
});
