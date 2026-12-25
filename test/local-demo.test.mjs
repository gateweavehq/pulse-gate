import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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

function npxArgs(command, args, options) {
  if (options.shell) {
    assert.deepEqual(args, []);
    assert.match(command, /^npx(?: "[^"]*")+$/);
    return Array.from(command.matchAll(/"([^"]*)"/g), match => match[1]);
  }
  assert.equal(command, "npx");
  assert.equal(options.shell, false);
  return [...args];
}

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
    assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
    const argv = npxArgs(command, args, options);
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
      INSERT INTO approval_passkeys (id, user_handle, public_key, counter, revoked_at, approver_id) VALUES ('passkey','user','public',0,NULL,'judge');`);
  }
  let stdout = "";
  t.mock.method(process.stdout, "write", chunk => { stdout += chunk; return true; });
  return { db, enroll, run, output: () => stdout, start: (...args) => { stdout = ""; setup(args, run); return stdout; } };
}

test("Windows quickstart passes no arguments alongside the shell command", t => {
  const { run } = fixture(t);
  const child = t.mock.fn(run);
  setup([], child, "win32");
  assert.ok(child.mock.callCount() >= 3);
  for (const { arguments: [command, args, options] } of child.mock.calls) {
    assert.equal(options.shell, true);
    assert.deepEqual(args, []);
    assert.match(command, /^npx "--yes" "wrangler@4\.150\.0" /);
  }
});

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
  assert.match(linked, /bun run start/);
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
  assert.ok(!readdirSync(".local-demo").some(name => name.startsWith("env.backup-")));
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
  // The local agents that propose are linked too, so their proposals have an owner.
  assert.deepEqual(db.prepare("SELECT a.name, c.approver_id AS owner FROM staging_companions c JOIN staging_agents a ON a.id = c.agent_id ORDER BY a.name").all().map(r => [r.name, r.owner]),
    [["companion", "judge"], ["executor", "judge"], ["proposer", "judge"]]);
});

test("git ignores local secrets and Wrangler state", () => {
  const paths = [...files, ".local-demo/env-123", ".local-demo/env.backup-123", "staging/.dev.vars.123", "staging/.wrangler/state/db", ".wrangler/state/db"];
  const output = execFileSync("git", ["check-ignore", "--no-index", ...paths], { encoding: "utf8" });
  assert.deepEqual(output.trim().split(/\r?\n/), paths);
});

test("rejects incompatible Worker settings before running Wrangler without disclosing values", t => {
  const { run, output } = fixture(t);
  const child = t.mock.fn(run);
  for (const settings of [
    "STAGING_ENABLED=true\nSTAGING_ORIGIN=http://127.0.0.1:8787",
    "STAGING_ENABLED=true\nSTAGING_ORIGIN=https://private.example",
    "STAGING_ENABLED=false\nSTAGING_ORIGIN=http://localhost:8787",
    "STAGING_ORIGIN=http://localhost:8787",
    "STAGING_ENABLED=true",
  ]) {
    const original = `${settings}\nSTAGING_AGENT_KEY=private-key`;
    writeFileSync("staging/.dev.vars", original);
    assert.throws(() => setup([], child), error => {
      assert.match(error.message, /staging\/\.dev\.vars.*STAGING_ENABLED=true.*STAGING_ORIGIN must be http:\/\/localhost:8787/);
      assert.doesNotMatch(output() + error.message, /private|false|127\.0\.0\.1/);
      return true;
    });
    assert.equal(read("staging/.dev.vars"), original);
  }
  assert.equal(child.mock.callCount(), 0);
});

test("accepts the localhost Worker origin and keeps existing settings", t => {
  const { start } = fixture(t);
  const settings = `STAGING_ENABLED="true"\r\nSTAGING_ORIGIN='http://localhost:8787' # local\r\n`;
  writeFileSync("staging/.dev.vars", settings);
  start();
  assert.equal(read("staging/.dev.vars"), settings);
});

test("backs up the entire old .env privately only when replacing a companion key", t => {
  const { start, enroll } = fixture(t);
  start();
  enroll();
  const original = `${read(".env")}\r\nexport PULSEGATE_AGENT_KEY = 'previous-secret'\r\nPULSEGATE_STAGING_URL=https://private.example`;
  writeFileSync(".env", original);
  const output = start("--link");
  const backups = () => readdirSync(".local-demo").filter(name => name.startsWith("env.backup-"));
  assert.equal(backups().length, 1);
  const path = `.local-demo/${backups()[0]}`;
  assert.match(path, /env\.backup-\d+$/);
  assert.equal(read(path), original);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(output.split("\n").filter(line => line.includes(path)).length, 1);
  assert.doesNotMatch(output, /previous-secret|private.example|sdk-secret|pgk_/);
  assert.equal(parseEnv(read(".env")).PULSEGATE_AGENT_KEY, read(".local-demo/companion.key"));
  writeFileSync(".env", `${read(".env")}OTHER_SETTING=keep\n`);
  assert.doesNotMatch(start("--link"), /env\.backup-/);
  assert.equal(backups().length, 1);
});

test("quickstart reset names the demo directory and config-relative Wrangler state", () => {
  const reset = read("README.md").split("\n").find(line => /To start over.*delete/i.test(line));
  assert.ok(reset?.includes("`.local-demo/`") && reset.includes("`staging/.wrangler/state`"));
});

test("every local Wrangler child drops Cloudflare credentials and retains PATH", t => {
  const { run } = fixture(t);
  const names = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_KEY"];
  for (const name of names) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = "private";
  }
  const pathName = Object.keys(process.env).find(name => name.toUpperCase() === "PATH");
  const children = [];
  setup([], (command, args, options) => {
    children.push(options.env ?? process.env);
    return run(command, args, options);
  });
  assert.ok(children.length >= 3);
  for (const env of children) {
    for (const name of names) assert.ok(!(name in env));
    assert.equal(env[pathName], process.env[pathName]);
  }
  for (const name of names) assert.equal(process.env[name], "private");
});

test("an interrupted Worker settings rename leaves no partial .dev.vars", t => {
  const { start } = fixture(t);
  const rename = t.mock.method(fs, "renameSync", (from, to) => {
    assert.equal(to, "staging/.dev.vars");
    assert.match(read(from), /STAGING_SIGNING_JWK=/);
    assert.equal(existsSync(to), false);
    throw Error("interrupted rename");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(start, /interrupted rename/);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync("staging/.dev.vars"), false);
  start();
});

test("Wrangler failures show the retry command including quoted SQL and hide child output", t => {
  const { run } = fixture(t);
  for (const step of ["--version", "migrations", "execute", "invalid JSON"]) {
    let retry;
    assert.throws(() => setup([], (command, args, options) => {
      const argv = npxArgs(command, args, options);
      if (!argv.includes(step === "invalid JSON" ? "execute" : step)) return run(command, args, options);
      if (argv.includes("--command")) argv.push(`"${argv.pop()}"`);
      retry = ["npx", ...argv].join(" ");
      if (step === "invalid JSON") return "private child output";
      throw Error("private child output");
    }), error => {
      assert.ok(retry && error.message.endsWith(retry));
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
  }
});
