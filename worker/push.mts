const algorithm = { name: "ECDSA", namedCurve: "P-256" };
const services = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];

export function validEndpoint(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash &&
      (services.includes(url.hostname) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.notify\.windows\.com$/.test(url.hostname));
  } catch { return false; }
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function publicKey(jwk: JsonWebKey) {
  const { kty, crv, x, y } = jwk;
  const key = await crypto.subtle.importKey("jwk", { kty, crv, x, y }, algorithm, true, ["verify"]);
  return encode(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
}

export async function vapidHeaders(endpoint: string, jwk: JsonWebKey, subject: string, now: number) {
  const part = (value: object) => encode(new TextEncoder().encode(JSON.stringify(value)));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 3600, sub: subject };
  const input = part({ typ: "JWT", alg: "ES256" }) + "." + part(claims);
  const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input));
  return {
    Authorization: `vapid t=${input}.${encode(new Uint8Array(signature))}, k=${await publicKey(jwk)}`,
    TTL: "300", "Content-Length": "0",
  };
}

export async function sendEmptyPush(endpoint: string, jwk: JsonWebKey) {
  if (!validEndpoint(endpoint)) throw new Error("Invalid push endpoint");
  const headers = await vapidHeaders(endpoint, jwk, "https://pulse-staging.gateweave.com", Date.now());
  // The Workers runtime throws a TypeError for the "error" redirect mode unless a
  // compatibility flag is set, so no push ever left the Worker. "manual" does not
  // follow redirects either.
  return fetch(endpoint, { method: "POST", headers, redirect: "manual" });
}
