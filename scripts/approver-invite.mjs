import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { keyHash } from "../shared/agent-key.mjs";

export function generateInvite() {
  return randomBytes(32).toString("base64url");
}

export function inviteInsert(name, code) {
  const expires = Date.now() + 24 * 60 * 60 * 1000;
  return `INSERT INTO staging_invites (code_hash, approver_name, expires_at) VALUES ('${keyHash(code)}', '${name.replaceAll("'", "''")}', ${expires});`;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" } } });
  const [name] = positionals;
  if (positionals.length !== 1 || !name || !values.out || Array.from(name).some(char => char.charCodeAt(0) < 32)) throw Error();
  const code = generateInvite();
  await writeFile(values.out, code, { flag: "wx", mode: 0o600 });
  console.log(inviteInsert(name, code));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Usage: node scripts/approver-invite.mjs <name> --out <new-file>");
    process.exitCode = 1;
  });
}
