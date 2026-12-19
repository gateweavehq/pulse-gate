import { readPushKeys, validEndpoint, type PushKeys } from "./push.mjs";
import { stagingOnly } from "./targeted.mjs";

// Staging-only: one neutral connectivity push to one approver's single FCM (non-Apple) device.
// It carries no proposal, approval ID, link, amount or user data, and nothing is stored or queued.
// Every refusal here means nothing is sent. There is no fallback, broadcast, retry or later re-send.

export const fcmHost = "fcm.googleapis.com";
const appleHost = "web.push.apple.com";
// Must equal swVersion in staging/assets/sw.js. An older worker shows the approval text for any push.
export const connectivitySwVersion = "v9";
export const connectivityPayload = Object.freeze({ v: 2, kind: "connectivity" });

export type PingDestination = { endpoint: string; keys_json: string | null; sw_version: string | null };
export type PingCheck =
  | { ok: true; endpoint: string; keys: PushKeys }
  | { ok: false; error: string };

export function connectivityPingEnabled(env: { STAGING_ENABLED?: string; STAGING_CONNECTIVITY_PING?: string; STAGING_ORIGIN?: string }) {
  return env.STAGING_CONNECTIVITY_PING === "1" && stagingOnly(env);
}

export function validSwVersion(value: unknown): value is string {
  return typeof value === "string" && /^v[0-9]{1,6}$/.test(value);
}

export async function singleFcmDestination(rows: readonly PingDestination[]): Promise<PingCheck> {
  if (rows.length === 0) return { ok: false, error: "no_push_destination" };
  // Exactly one destination: never pick one of several.
  if (rows.length !== 1) return { ok: false, error: "ambiguous_push_destination" };
  const [row] = rows;
  let host = "";
  try { host = new URL(row.endpoint).hostname; } catch { /* Refused below. */ }
  if (host === appleHost) return { ok: false, error: "apple_push_destination" };
  if (host !== fcmHost || !validEndpoint(row.endpoint)) return { ok: false, error: "non_fcm_push_destination" };
  // Without keys the push arrives empty, and the worker would show the approval text.
  let keys: PushKeys | undefined;
  try { keys = await readPushKeys(row.keys_json ? JSON.parse(row.keys_json) : undefined); } catch { /* Refused below. */ }
  if (!keys) return { ok: false, error: "no_payload_keys" };
  if (row.sw_version !== connectivitySwVersion) return { ok: false, error: "stale_service_worker" };
  return { ok: true, endpoint: row.endpoint, keys };
}
