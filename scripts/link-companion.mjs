import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

export function commandArgs(args, platform) {
  const shell = platform === "win32";
  // Node joins shell arguments without quoting. Keep SQL and paths single
  // arguments and reject cmd expansion, control characters and embedded quotes.
  if (shell) args = args.map((arg, index) => {
    const value = index === args.length - 1 ? arg.replace(/\s+/g, " ") : arg;
    if (/["%!&|<>^\r\n]/.test(value)) throw Error("Unsafe Windows argument");
    return `"${value}"`;
  });
  return args;
}

export function commandInvocation(command, args, platform) {
  // Avoid DEP0190 by passing the fully quoted Windows command without separate arguments.
  if (platform === "win32") {
    return { command: [command, ...commandArgs(args, platform)].join(" "), args: [], shell: true };
  }
  return { command, args, shell: false };
}

export function execute(args, platform = process.platform, run = execFileSync) {
  const { command, args: argv, shell } = commandInvocation("wrangler", args, platform);
  const output = run(command, argv, { shell, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return parseResults(output);
}

export function parseResults(output) {
  const [statement] = JSON.parse(output);
  if (!statement?.success || !Array.isArray(statement.results)) throw Error();
  return statement.results;
}

// Wrangler has no bind arguments. Encode even database-sourced IDs as UTF-8 hex.
const literal = text => `CAST(X'${Buffer.from(text).toString("hex")}' AS TEXT)`;
function resolve(rows, kind, input) {
  const matches = rows.filter(row => row.name.toLowerCase() === input.toLowerCase() ||
    (kind === "agent" && row.id.toLowerCase() === input.toLowerCase()));
  if (matches.length !== 1) throw new Error(`Expected one active ${kind}, found ${matches.length}`);
  return matches[0];
}

export function linkCompanion(argv, run = execute, log = console.log) {
  const { values } = parseArgs({ args: argv, options: {
    config: { type: "string" }, agent: { type: "string" }, approver: { type: "string" }, "dry-run": { type: "boolean" },
    "any-agent": { type: "boolean" },
  } });
  const { config, agent, approver } = values;
  if (!config || !agent?.trim() || !approver?.trim()) throw Error("Specify --config, --agent and --approver");
  function query(sql) {
    try { return run(["d1", "execute", "DB", "--remote", "--json", "--config", config, "--command", sql]); }
    catch { throw Error("Staging D1 operation failed"); }
  }
  return linkDevice(query, agent, approver, values["dry-run"], log, values["any-agent"]);
}

// The link names the one approver an agent's proposals belong to. Only companions run live checks;
// anyAgent links another agent (an executor or proposer) so its proposals have an owner.
export function linkDevice(query, agent, approver, dryRun = false, log = () => {}, anyAgent = false) {
  const device = resolve(query("SELECT id, name FROM staging_agents WHERE revoked_at IS NULL"), "agent", agent);
  if (device.name !== "companion" && !anyAgent) throw Error("Only agents named companion can run live checks. Pass --any-agent to set the owner of another agent's proposals");
  const owner = resolve(query("SELECT id, name FROM staging_approvers WHERE revoked_at IS NULL"), "approver", approver);
  const id = literal(device.id);
  const current = () => query(`SELECT a.id, a.name FROM staging_companions c
    JOIN staging_approvers a ON c.approver_id = a.id WHERE c.agent_id = ${id}`)[0];
  log(`current ${agent} → ${current()?.name ?? "unlinked"}`);
  if (dryRun) return log(`would link ${agent} → ${owner.name}`);
  query(`INSERT INTO staging_companions (agent_id, approver_id)
    SELECT d.id, a.id FROM staging_agents d CROSS JOIN staging_approvers a
    WHERE d.id = ${id} AND a.id = ${literal(owner.id)} AND ${anyAgent ? "1" : "d.name = 'companion'"}
      AND d.revoked_at IS NULL AND a.revoked_at IS NULL
    ON CONFLICT(agent_id) DO UPDATE SET approver_id = excluded.approver_id`);
  const saved = current();
  if (saved?.id !== owner.id) throw Error("Could not verify the new link");
  log(`linked ${agent} → ${saved.name}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { linkCompanion(process.argv.slice(2)); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
