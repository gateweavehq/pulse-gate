import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { agentKeyId, keyHash } from "../shared/agent-key.mjs";

export function generateAgentKey() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const id = Array.from(randomBytes(12), byte => alphabet[byte & 31]).join("");
  return `pgk_${id}_${randomBytes(32).toString("base64url")}`;
}

export function agentInsert(name, key) {
  const id = agentKeyId(key);
  if (!id) throw Error("Invalid agent key");
  const quoted = name.replaceAll("'", "''");
  return `INSERT INTO staging_agents (id, name, key_hash, created_at) VALUES ('${id}', '${quoted}', '${keyHash(key)}', ${Date.now()});`;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { revoke: { type: "string" }, out: { type: "string" } },
  });
  if (values.revoke !== undefined) {
    if (positionals.length || values.out !== undefined || !/^[a-z2-7]{12}$/.test(values.revoke)) throw Error();
    console.log(`UPDATE staging_agents SET revoked_at = ${Date.now()} WHERE id = '${values.revoke}' AND revoked_at IS NULL;`);
    return;
  }
  const [name] = positionals;
  if (positionals.length !== 1 || !name || !values.out) throw Error();
  const key = generateAgentKey();
  await writeFile(values.out, key, { flag: "wx", mode: 0o600 });
  console.log(agentInsert(name, key));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Usage: node scripts/agent-key.mjs <name> --out <new-file> | --revoke <agent-id>");
    process.exitCode = 1;
  });
}
