import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from "jose";

const staging = "https://pulse-staging.gateweave.com";
const help = `Usage: node scripts/verify-receipt.mjs <receipt-file> [--jwks <https-url-or-file>] [--action-hash <hex>] [--issuer <origin>] [--require-presence]

Reads the token from a file and requires alg "Ed25519" and typ "pulsegate-approval+jwt".
Use a trusted HTTPS JWKS URL or verify offline with a local JWKS file. Whether a receipt was already consumed is server state.
The default issuer is ${staging} and the default JWKS is ${staging}/.well-known/jwks.json.`;

function failureReason(error) {
  if (error.code === "ERR_JWT_EXPIRED") return "expired";
  if (error.code === "ERR_JWT_CLAIM_VALIDATION_FAILED") {
    if (error.claim === "iss") return "issuer";
    if (error.claim === "typ") return "type";
  }
  if (["ERR_JWS_SIGNATURE_VERIFICATION_FAILED", "ERR_JOSE_ALG_NOT_ALLOWED", "ERR_JWKS_NO_MATCHING_KEY"].includes(error.code)) {
    return "signature";
  }
  return "malformed";
}

async function verify() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "require-presence": { type: "boolean" },
      help: { type: "boolean" },
      issuer: { type: "string", default: staging },
      jwks: { type: "string", default: staging + "/.well-known/jwks.json" },
      "action-hash": { type: "string" },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  if (positionals.length !== 1) throw new Error("Expected one receipt file");
  if (/^http:\/\//i.test(values.jwks)) return { valid: false, reason: "insecure_jwks" };
  const token = (await readFile(positionals[0], "utf8")).trim();
  const keys = /^https:\/\//i.test(values.jwks)
    ? createRemoteJWKSet(new URL(values.jwks))
    : createLocalJWKSet(JSON.parse(await readFile(values.jwks, "utf8")));
  const { payload, protectedHeader } = await jwtVerify(token, keys, {
    algorithms: ["Ed25519"],
    typ: "pulsegate-approval+jwt",
    issuer: values.issuer,
    requiredClaims: ["aud", "jti", "iat", "exp", "act"],
  });
  const { iss, aud, jti, iat, exp } = payload;
  const { kid } = protectedHeader;
  if (typeof kid !== "string" || !kid) throw new Error("Missing key ID");
  const expected = values["action-hash"];
  if (expected !== undefined && (!/^[0-9a-f]{64}$/i.test(expected) || payload.act !== expected.toLowerCase())) {
    return { valid: false, reason: "action_hash" };
  }
  const practice = payload.practice === undefined ? {} : { practice: payload.practice };
  if (values["require-presence"] && !payload.presence) return { valid: false, reason: "presence_required", ...practice };
  return { valid: true, ...practice, ...(payload.presence && { presence: payload.presence }), kid, iss, aud, jti, iat, exp, actionHashMatched: expected === undefined ? null : true };
}

try {
  const result = await verify();
  if (result) {
    console.log(JSON.stringify(result));
    if (!result.valid) process.exitCode = 1;
  }
} catch (error) {
  console.log(JSON.stringify({ valid: false, reason: failureReason(error) }));
  process.exitCode = 1;
}
