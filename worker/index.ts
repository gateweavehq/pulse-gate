/**
 * PulseGate Worker API skeleton (plain Worker, no framework).
 * POST /challenge { actionHash, summary } -> { challengeId, nonce, prompt, expiresAt }
 * POST /verify    { challengeId, decision, signals } -> { token, decision }
 * Tokens are Ed25519 JWS (AGT-284 decision): claims act/nonce/jti/iat/exp,
 * verifiable via /.well-known/jwks.json. PULSEGATE_ED25519_PRIVATE_JWK is a
 * Worker secret. Single-use jti enforcement via Durable Object still TODO.
 */
export interface Env {
  DB: D1Database;
  PULSEGATE_ED25519_PRIVATE_JWK: string;
}

const PROMPTS = ["blink-twice", "turn-left", "turn-right", "say-code"];
const TTL_MS = 60_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function signToken(env: Env, claims: Record<string, unknown>): Promise<string> {
  const jwk = JSON.parse(env.PULSEGATE_ED25519_PRIVATE_JWK) as JsonWebKey;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "pulsegate-1" })));
  const payload = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/.well-known/jwks.json") {
      const jwk = JSON.parse(env.PULSEGATE_ED25519_PRIVATE_JWK) as Record<string, unknown>;
      const { d, ...pub } = jwk;
      return json({ keys: [{ ...pub, kid: "pulsegate-1", alg: "EdDSA", use: "sig" }] });
    }
    if (req.method !== "POST") return json({ error: "method" }, 405);
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

    if (url.pathname === "/challenge") {
      const actionHash = String(body.actionHash ?? "");
      const summary = String(body.summary ?? "");
      if (!actionHash || !summary) return json({ error: "actionHash+summary required" }, 400);
      const challengeId = crypto.randomUUID();
      const nonce = crypto.randomUUID();
      const prompt = PROMPTS[Math.floor(Math.random() * PROMPTS.length)];
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO challenges (id, action_hash, summary, nonce, prompt, created_at, expires_at) VALUES (?,?,?,?,?,?,?)",
      )
        .bind(challengeId, actionHash, summary, nonce, prompt, now, now + TTL_MS)
        .run();
      return json({ challengeId, nonce, prompt, expiresAt: now + TTL_MS });
    }

    if (url.pathname === "/verify") {
      const challengeId = String(body.challengeId ?? "");
      const decision = body.decision === "approved" ? "approved" : "rejected";
      const row = await env.DB.prepare(
        "SELECT action_hash, status, expires_at FROM challenges WHERE id = ?",
      )
        .bind(challengeId)
        .first<{ action_hash: string; status: string; expires_at: number }>();
      if (!row) return json({ error: "unknown challenge" }, 404);
      if (row.status !== "pending") return json({ error: "already decided" }, 409);
      if (Date.now() > row.expires_at) return json({ error: "expired" }, 410);
      // TODO: validate signal summary thresholds (pulse lock, challenge response)
      // and Jev risk score before approving; decision alone is not proof.
      await env.DB.prepare("UPDATE challenges SET status = ? WHERE id = ?")
        .bind(decision, challengeId)
        .run();
      const nowS = Math.floor(Date.now() / 1000);
      const token = await signToken(env, {
        act: row.action_hash, decision, nonce: challengeId,
        jti: crypto.randomUUID(), iat: nowS, exp: nowS + 120,
      });
      await env.DB.prepare(
        "INSERT INTO tokens (token, challenge_id, action_hash, created_at) VALUES (?,?,?,?)",
      )
        .bind(token, challengeId, row.action_hash, Date.now())
        .run();
      await env.DB.prepare(
        "INSERT INTO audit_log (challenge_id, event, detail, created_at) VALUES (?,?,?,?)",
      )
        .bind(challengeId, decision, JSON.stringify(body.signals ?? {}), Date.now())
        .run();
      return json({ token, decision });
    }

    return json({ error: "not found" }, 404);
  },
};
