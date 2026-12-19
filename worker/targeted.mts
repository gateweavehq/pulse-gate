import { validEndpoint } from "./push.mjs";

// Staging-only: one test proposal pushed to one approver's single Apple device.
// Every refusal here means no proposal is stored and nothing is sent. There is no fallback broadcast.

export const appleHost = "web.push.apple.com";
const productionHosts = new Set(["pulse.gateweave.com", "gateweave.com", "www.gateweave.com"]);

export type Destination = { endpoint: string; keys_json: string | null };
export type DestinationCheck =
  | { ok: true; destination: Destination }
  | { ok: false; error: string };

// True only for an enabled staging deployment whose origin is not a production host.
export function stagingOnly(env: { STAGING_ENABLED?: string; STAGING_ORIGIN?: string }) {
  if (env.STAGING_ENABLED !== "true") return false;
  try {
    return !productionHosts.has(new URL(env.STAGING_ORIGIN ?? "").hostname);
  } catch { return false; }
}

export function targetedTestEnabled(env: { STAGING_ENABLED?: string; STAGING_TARGETED_TEST_PUSH?: string; STAGING_ORIGIN?: string }) {
  return env.STAGING_TARGETED_TEST_PUSH === "1" && stagingOnly(env);
}

export function singleAppleDestination(rows: readonly Destination[]): DestinationCheck {
  if (rows.length === 0) return { ok: false, error: "no_push_destination" };
  // Exactly one destination: never pick one of several.
  if (rows.length !== 1) return { ok: false, error: "ambiguous_push_destination" };
  const [row] = rows;
  let host = "";
  try { host = new URL(row.endpoint).hostname; } catch { /* Refused below. */ }
  if (host !== appleHost || !validEndpoint(row.endpoint)) {
    return { ok: false, error: "non_apple_push_destination" };
  }
  return { ok: true, destination: row };
}
