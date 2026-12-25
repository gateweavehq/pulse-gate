import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { agentKeyId, keyHash } from "../shared/agent-key.mjs";
import { agentInsert, generateAgentKey } from "./agent-key.mjs";
import { generateInvite, inviteInsert } from "./approver-invite.mjs";
import { commandInvocation, linkDevice, parseResults } from "./link-companion.mjs";

const config = "staging/wrangler.local.jsonc";
const origin = "http://localhost:8787";
const owner = "Local Judge";
const dir = ".local-demo";
const vars = "staging/.dev.vars";
const read = path => readFileSync(path, "utf8");
const create = (path, value) => writeFileSync(path, value, { flag: "wx", mode: 0o600 });

function configureWorker() {
  if (existsSync(vars)) {
    const settings = parseEnv(read(vars));
    if (settings.STAGING_ENABLED !== "true" || settings.STAGING_ORIGIN !== origin) {
      throw Error(`${vars} requires STAGING_ENABLED=true. STAGING_ORIGIN must be ${origin} because the companion and demo agent allow plain http only on localhost. Update the file or move the file aside and rerun setup.`);
    }
    if (process.platform !== "win32") chmodSync(vars, 0o600);
    return;
  }
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const temp = `${vars}.${randomBytes(8).toString("hex")}`;
  create(temp, [
    "STAGING_ENABLED=true",
    `STAGING_ORIGIN=${origin}`,
    `STAGING_AGENT_KEY=${randomBytes(32).toString("base64url")}`,
    `STAGING_SIGNING_JWK='${JSON.stringify(jwk)}'`,
    "",
  ].join("\n"));
  renameSync(temp, vars);
}

function configureCompanion(key) {
  const previous = existsSync(".env") ? read(".env") : "";
  const preserved = previous.replace(/^[ \t]*(?:export[ \t]+)?PULSEGATE_(?:AGENT_KEY|STAGING_URL)[ \t]*=.*(?:\r?\n|$)/gm, "");
  const next = preserved + (preserved && !preserved.endsWith("\n") ? "\n" : "") +
    `PULSEGATE_STAGING_URL=${origin}\nPULSEGATE_AGENT_KEY=${key}\n`;
  if (next !== previous) {
    const oldKey = parseEnv(previous).PULSEGATE_AGENT_KEY;
    if (oldKey && oldKey !== key) {
      const backup = `${dir}/env.backup-${Date.now()}`;
      create(backup, previous);
      console.log(`Backed up .env to ${backup} before replacing the companion key.`);
    }
    const temp = `${dir}/env-${process.pid}`;
    create(temp, next);
    renameSync(temp, ".env");
  }
  if (process.platform !== "win32") chmodSync(".env", 0o600);
}

function invite(query) {
  const path = `${dir}/judge.invite`;
  if (existsSync(path)) {
    const code = read(path);
    const [row] = query(`SELECT expires_at, used_at FROM staging_invites WHERE code_hash = '${keyHash(code)}'`);
    if (/^[\w-]{43}$/.test(code) && row?.used_at === null && row.expires_at > Date.now()) return code;
  }
  const code = generateInvite();
  const temp = `${path}.${process.pid}`;
  create(temp, code);
  renameSync(temp, path);
  query(inviteInsert(owner, code));
  return code;
}

function provision(query) {
  const agents = query("SELECT id, name, key_hash, revoked_at FROM staging_agents");
  const keys = {};
  for (const name of ["proposer", "companion", "executor"]) {
    const path = `${dir}/${name}.key`;
    const active = agents.filter(row => row.name === name && row.revoked_at === null);
    const exists = existsSync(path);
    const key = exists ? read(path) : generateAgentKey();
    const id = agentKeyId(key);
    const saved = agents.find(row => row.id === id);
    if (!id || active.length > 1 || saved !== active[0] || (saved && saved.key_hash !== keyHash(key))) {
      throw Error(`Local ${name} key conflicts with D1. Check ${path} and the local agents.`);
    }
    // Save first so an interrupted INSERT can be retried with the same key.
    if (!exists) create(path, key);
    if (!saved) query(agentInsert(name, key));
    keys[name] = key;
  }
  linkDevice(query, agentKeyId(keys.companion), owner);
  // Every proposal needs an owner: the local agents propose to the local approver.
  for (const name of ["proposer", "executor"]) linkDevice(query, agentKeyId(keys[name]), owner, false, () => {}, true);
  configureCompanion(keys.companion);
}

export function setup(argv, run = execFileSync, platform = process.platform) {
  if (argv.length && (argv.length !== 1 || argv[0] !== "--link")) {
    throw Error("Local only. --remote is forbidden. Usage: node scripts/local-demo.mjs [--link]");
  }
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 12)) throw Error("Install Node 22.12 or later.");
  if (!existsSync(config) || !existsSync("node_modules/typescript/bin/tsc") || !existsSync("node_modules/electron/package.json")) {
    throw Error("Run bun install --frozen-lockfile from the repository root first.");
  }

  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^CLOUDFLARE_(API_TOKEN|ACCOUNT_ID|API_KEY)$/i.test(name)) delete env[name];
  }
  function wrangler(args, message) {
    const npxArgs = ["--yes", "wrangler@4.150.0", ...args];
    try {
      const { command, args: argv, shell } = commandInvocation("npx", npxArgs, platform);
      const output = run(command, argv, {
        env, shell, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      if (args.includes("--json")) return parseResults(output);
    } catch {
      // Only show our fixed arguments and generated SQL, never child output or errors.
      const retry = npxArgs.map(arg => /\s/.test(arg) ? `"${arg}"` : arg).join(" ");
      throw Error(`${message} Retry by hand:\nnpx ${retry}`);
    }
  }
  function query(sql) {
    return wrangler(["d1", "execute", "DB", "--local", "--json", "--config", config, "--command", sql.replace(/\s+/g, " ")],
      "Local D1 query failed.");
  }

  configureWorker();
  console.log("Checking Wrangler and applying local D1 migrations...");
  wrangler(["--version"], "Wrangler unavailable.");
  wrangler(["d1", "migrations", "apply", "DB", "--local", "--config", config], "Local D1 migrations failed.");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const enrolled = query(`SELECT a.id FROM staging_approvers a WHERE a.name = '${owner}'
    AND a.revoked_at IS NULL AND EXISTS (SELECT 1 FROM approval_passkeys p
    WHERE p.approver_id = a.id AND p.revoked_at IS NULL)`);
  console.log("Terminal 1 (keep running)\nbun run dev:local");
  if (!enrolled.length) {
    console.log(`Register a passkey in your browser using this private invite:\n${origin}/#invite=${invite(query)}`);
    console.log("Then in terminal 2 run\nnode scripts/local-demo.mjs --link");
    return;
  }
  if (enrolled.length !== 1) throw Error("Multiple Local Judge accounts found. Check local D1.");
  console.log("Checking local agent keys and linking the companion...");
  provision(query);
  console.log("Set SMARTSPECTRA_API_KEY in the root .env for real measurement.");
  console.log("Terminal 2\nbun run start");
  console.log("Terminal 3 (PowerShell)");
  console.log(`$env:PULSEGATE_STAGING_URL='${origin}'`);
  console.log("node demo-agent.mjs --staging --key-file .local-demo/executor.key --amount 4900 --to vendor@gateweave.com");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { setup(process.argv.slice(2)); }
  catch (error) {
    console.error(error.code ? "Check file permissions in the repository root, staging and .local-demo." : error.message);
    process.exitCode = 1;
  }
}
