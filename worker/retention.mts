import clipCopy from "../shared/clip-copy.cjs";

export interface ClipEnv {
  CLIP_RETENTION_MODE?: string;
  CLIP_RETENTION_DAYS?: string;
  CLIPS?: R2Bucket;
}

let warned = false;

// Worker bindings first become available at the event boundary.
export function retention(env: ClipEnv) {
  const mode = env.CLIP_RETENTION_MODE ?? "off";
  if (mode !== "off" && mode !== "all" && mode !== "optin" && !warned) {
    warned = true;
    console.warn("Invalid CLIP_RETENTION_MODE, retention disabled");
  }
  const raw = env.CLIP_RETENTION_DAYS ?? "";
  const days = /^([1-9]|[1-8][0-9]|90)$/.test(raw) ? Number(raw) : clipCopy.defaultDays;
  return { mode: env.CLIPS && (mode === "all" || mode === "optin") ? mode : "off", days };
}

export async function storeClip(bucket: R2Bucket, days: number, clip: Uint8Array, type: string,
  counts: { reason: string; coverage: string; ua: string; framed: string }) {
  try {
    const now = new Date();
    const key = `clips/${now.toISOString().slice(0, 10)}/${crypto.randomUUID()}.${type === "video/mp4" ? "mp4" : "webm"}`;
    const deleteAfter = new Date(now.getTime() + days * 86400000).toISOString();
    await bucket.put(key, clip, { customMetadata: { ...counts, deleteAfter } });
  } catch {
    console.count("clip write failure");
  }
}

export async function expireClips(bucket: R2Bucket, now: number) {
  let cursor: string | undefined;
  do {
    const page: R2Objects = await bucket.list({ prefix: "clips/", include: ["customMetadata"], cursor });
    const expired = page.objects.filter(object => Date.parse(object.customMetadata?.deleteAfter ?? "") <= now);
    if (expired.length) await bucket.delete(expired.map(object => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
