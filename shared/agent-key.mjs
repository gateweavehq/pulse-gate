import { createHash, timingSafeEqual } from "node:crypto";

export function agentKeyId(key) {
  // A canonical 32-byte base64url secret ends in a sextet with two zero bits.
  return /^pgk_([a-z2-7]{12})_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.exec(key)?.[1];
}

export function keyHash(key) {
  return createHash("sha256").update(key).digest("hex");
}

export function matchesHash(key, expected) {
  return /^[0-9a-f]{64}$/.test(expected)
    && timingSafeEqual(Buffer.from(keyHash(key), "hex"), Buffer.from(expected, "hex"));
}
