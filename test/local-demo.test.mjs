import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parseEnv } from "node:util";
import { setup } from "../scripts/local-demo.mjs";
import { keyHash } from "../shared/agent-key.mjs";

const read = path => readFileSync(path, "utf8");
const migrations = readdirSync("migrations").sort().map(file => read(join("migrations", file)));
const roles = ["proposer", "companion", "executor"];
const files = ["staging/.dev.vars", ".env", ".local-demo/judge.invite", ...roles.map(name => `.local-demo/${name}.key`)];

function fixture(t) {
  const root = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "judge-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    process.chdir(root);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  for (const path of ["staging", "node_modules/typescript/bin", "node_modules/electron"]) mkdirSync(path, { recursive: true });
  for (const path of ["staging/wrangler.local.jsonc", "node_modules/typescript/bin/tsc", "node_modules/electron/package.json"]) writeFileSync(path, "");
  writeFileSync(".env", "SMARTSPECTRA_API_KEY=sdk-secret\nOTHER=keep");
  let migrated = false;
  function run(command, args, options) {
    assert.equal(command, "npx");
    assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
    const argv = args.map(arg => arg.replace(/^"|"$/g, ""));
    if (argv.includes("--version")) return "4.150.0";
    assert.ok(!argv.includes("--remote") && argv.includes("--local"));
    assert.equal(argv[argv.indexOf("--config") + 1], "staging/wrangler.local.jsonc");
    if (argv.includes("migrations")) {
      assert.ok(argv.includes("apply"));
      if (!migrated) for (const sql of migrations) db.exec(sql);
      migrated = true;
      return "private child output";
    }
    const results = db.prepare(argv.at(-1)).all();
    return JSON.stringify([{ success: true, results }]);
  }
  function enroll() {
    db.exec(`UPDATE staging_invites SET used_at = 1;
      INSERT INTO staging_approvers SELECT 'judge', approver_name, 1, NULL FROM staging_invites;
      INSERT INTO approval_passkeys VALUES ('passkey','user','public',0,NULL,'judge');`);
  }
  let stdout = "";
  t.mock.method(process.stdout, "write", chunk => { stdout += chunk; return true; });
  return { db, enroll, start: (...args) => { stdout = ""; setup(args, run); return stdout; } };
}

test("refuses --remote before launching Wrangler", () => {
  for (const args of [["--remote"], ["--link", "--remote"], ["--remote=true"]]) {
    let called = false;
    assert.throws(() => setup(args, () => { called = true; }), /--remote is forbidden/);
    assert.equal(called, false);
  }
});

test("stdout contains the private invite and commands but no keys or child output", t => {
  const { start, enroll } = fixture(t);
  const first = start();
  assert.ok(first.includes(`http://localhost:8787/#invite=${read(".local-demo/judge.invite")}`));
  enroll();
  const linked = start("--link");
  assert.match(linked, /npm start/);
  assert.match(linked, /node demo-agent.mjs --staging --key-file .local-demo\/executor.key --amount 4900 /);
  const vars = parseEnv(read("staging/.dev.vars"));
  assert.equal(createPrivateKey({ key: JSON.parse(vars.STAGING_SIGNING_JWK), format: "jwk" }).asymmetricKeyType, "ed25519");
  assert.doesNotMatch(first + linked, /pgk_|sdk-secret|private child output|STAGING_SIGNING_JWK/);
  for (const secret of [vars.STAGING_AGENT_KEY, JSON.parse(vars.STAGING_SIGNING_JWK).d]) assert.ok(!(first + linked).includes(secret));
  if (process.platform !== "win32") for (const path of files) assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("reruns reuse the invite, Worker secrets and three linked agent keys", t => {
  const { db, start, enroll } = fixture(t);
  const first = start();
  const vars = read("staging/.dev.vars");
  assert.equal(start("--link"), first);
  assert.equal(db.prepare("SELECT count(*) n FROM staging_agents").get().n, 0);
  enroll();
  start("--link");
  const before = files.map(read);
  start("--link");
  assert.equal(read("staging/.dev.vars"), vars);
  assert.deepEqual(files.map(read), before);
  const env = parseEnv(read(".env"));
  assert.equal(env.SMARTSPECTRA_API_KEY, "sdk-secret");
  assert.equal(env.OTHER, "keep");
  assert.equal(env.PULSEGATE_STAGING_URL, "http://localhost:8787");
  assert.equal(env.PULSEGATE_AGENT_KEY, read(".local-demo/companion.key"));
  const rows = db.prepare("SELECT * FROM staging_agents").all();
  assert.equal(rows.length, 3);
  for (const name of roles) assert.equal(rows.find(row => row.name === name).key_hash, keyHash(read(`.local-demo/${name}.key`)));
  assert.equal(db.prepare("SELECT approver_id FROM staging_companions JOIN staging_agents ON agent_id = id WHERE name = 'companion'").get().approver_id, "judge");
});

test("git ignores local secrets and Wrangler state", () => {
  const paths = [...files, ".local-demo/env-123", "staging/.wrangler/state/db", ".wrangler/state/db"];
  const output = execFileSync("git", ["check-ignore", "--no-index", ...paths], { encoding: "utf8" });
  assert.deepEqual(output.trim().split(/\r?\n/), paths);
});
