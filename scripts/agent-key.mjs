import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { keyHash } from "../shared/agent-key.mjs";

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
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const id = Array.from(randomBytes(12), byte => alphabet[byte & 31]).join("");
  const key = `pgk_${id}_${randomBytes(32).toString("base64url")}`;
  await writeFile(values.out, key, { flag: "wx", mode: 0o600 });
  const quoted = name.replaceAll("'", "''");
  console.log(`INSERT INTO staging_agents (id, name, key_hash, created_at) VALUES ('${id}', '${quoted}', '${keyHash(key)}', ${Date.now()});`);
}

main().catch(() => {
  console.error("Usage: node scripts/agent-key.mjs <name> --out <new-file> | --revoke <agent-id>");
  process.exitCode = 1;
});
