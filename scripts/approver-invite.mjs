import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { keyHash } from "../shared/agent-key.mjs";

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" } } });
  const [name] = positionals;
  if (positionals.length !== 1 || !name || !values.out || /[\x00-\x1f]/.test(name)) throw Error();
  const code = randomBytes(32).toString("base64url");
  await writeFile(values.out, code, { flag: "wx", mode: 0o600 });
  const expires = Date.now() + 24 * 60 * 60 * 1000;
  console.log(`INSERT INTO staging_invites (code_hash, approver_name, expires_at) VALUES ('${keyHash(code)}', '${name.replaceAll("'", "''")}', ${expires});`);
}

main().catch(() => {
  console.error("Usage: node scripts/approver-invite.mjs <name> --out <new-file>");
  process.exitCode = 1;
});
