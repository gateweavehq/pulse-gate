import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statfsSync, unlinkSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
import { collector, failure } from "./evaluate.mjs";

const maxBytes = 25 * 1024 * 1024;
const frameSize = 640 * 480 * 3;

export async function* decode(bytes, file, signal) {
  const child = childProcess.spawn(
    "ffmpeg",
    [
      "-v",
      "error",
      "-nostdin",
      "-xerror",
      "-protocol_whitelist",
      file ? "file" : "pipe",
      "-f",
      file ? "mov" : "matroska",
      "-threads",
      "2",
      "-i",
      file ?? "pipe:0",
      "-map",
      "0:v:0",
      "-vf",
      "fps=30,scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2",
      "-frames:v",
      "690",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH }, signal, killSignal: "SIGKILL" },
  );
  const closed = new Promise((resolve) => {
    child.on("error", () => resolve(-1));
    child.on("close", resolve);
  });
  child.stdin.on("error", () => {}); // Early decoder exit is checked below.
  child.stdin.end(file ? undefined : bytes);
  let frame;
  try {
    frame = Buffer.allocUnsafe(frameSize);
    let offset = 0;
    for await (const chunk of child.stdout) {
      let pos = 0;
      while (pos < chunk.length) {
        const n = chunk.copy(frame, offset, pos);
        offset += n;
        pos += n;
        if (offset === frameSize) {
          yield frame;
          frame = Buffer.allocUnsafe(frameSize);
          offset = 0;
        }
      }
    }
    if ((await closed) !== 0 || offset) throw new Error("decode");
  } finally {
    frame?.fill(0);
    child.kill("SIGKILL");
    await closed;
  }
}

async function analyze(schedule, frames, sdkModule, drain, job) {
  const { SmartSpectraSDK, MetricType, FrameTransform, PixelFormat, decodeMetrics, ProcessingStatus } = sdkModule;
  const sdk = new SmartSpectraSDK({
    apiKey: process.env.SMARTSPECTRA_API_KEY,
    enableTelemetry: false,
    logLevel: 4,
    requestedMetrics: [
      MetricType.PULSE_RATE,
      MetricType.BREATHING_RATE,
      MetricType.FACE_LANDMARKS,
    ],
  });
  job.sdk = sdk;
  const { signal } = job;
  let failed = false;
  const origin = Date.now() * 1000;
  const samples = collector(schedule, origin);
  sdk.on("error", () => {
    failed = true;
  });
  sdk.on("processingStatus", (status) => {
    if (status === ProcessingStatus.kError) failed = true;
  });
  sdk.on("metrics", (bytes) => {
    try {
      samples.add(decodeMetrics(bytes));
    } catch {
      failed = true;
    }
  });
  sdk.useCustomInput(FrameTransform.kNone);
  sdk.start();
  let count = 0;
  const start = performance.now();
  for await (const frame of frames) {
    signal.throwIfAborted();
    const us = Math.round((count * 1e6) / 30);
    const delay = start + us / 1000 - performance.now();
    if (drain && delay > 0) await wait(delay, undefined, { signal });
    if (failed || !sdk.sendFrame(frame, 640, 480, 1920, PixelFormat.kRGB, origin + us)) throw new Error("processing");
    count++;
  }
  await wait(drain, undefined, { signal });
  await sdk.stopAsync();
  signal.throwIfAborted();
  return failed ? failure("processing_error", count) : samples.result(count);
}

function prepareClips(directory) {
  if (process.platform !== "linux") return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (statfsSync(directory).type !== 0x01021994) throw new Error("tmpfs required");
  for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
}

export function liveServer({
  sdkModule, decoder = decode, drain = 3000, clipDir = "/dev/shm/pulsegate-live",
  destroyGraceMs = 1000, exit = process.exit,
} = {}) {
  prepareClips(clipDir);
  let busy = false;
  return createServer(async (req, res) => {
    function send(status, obj = failure("processing_error")) {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(obj));
    }
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
    if (req.method !== "POST" || req.url !== "/analyze") return send(404);
    if (busy) return send(503, { error: "busy" });
    const type = req.headers["content-type"]?.split(";")[0];
    if (type !== "video/webm" && type !== "video/mp4") return send(415);
    if (Number(req.headers["content-length"]) > maxBytes) return send(413);
    busy = true;
    const controller = new AbortController();
    const job = { signal: controller.signal };
    const expire = () => controller.abort();
    const totalTimer = setTimeout(expire, 75_000);
    const bodyTimer = setTimeout(expire, 30_000);
    const expired = new Promise((_, reject) => {
      job.signal.addEventListener("abort", () => reject(job.signal.reason), { once: true });
    });
    let file;
    // One active job, capped by ffmpeg at 690 RGB frames (607 MiB).
    const frames = [];
    let destruction;
    function reset() {
      for (const frame of frames) if (Buffer.isBuffer(frame)) frame.fill(0);
      frames.length = 0;
      // A deadline can interrupt stopAsync or an already pending destroy.
      return destruction ??= Promise.resolve().then(() => job.sdk?.destroy());
    }
    async function run() {
      const schedule = JSON.parse(req.headers["x-live-plan"]);
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        job.signal.throwIfAborted();
        size += chunk.length;
        if (size > maxBytes) return [413];
        chunks.push(chunk);
      }
      clearTimeout(bodyTimer);
      job.signal.throwIfAborted();
      if (!size) return [200, failure("too_short")];
      const bytes = Buffer.concat(chunks);
      if (type === "video/mp4") {
        // MOV may need to seek backwards after reading the final moov atom.
        if (process.platform !== "linux") throw new Error("tmpfs required");
        file = join(clipDir, randomUUID() + ".mp4");
        await writeFile(file, bytes, { flag: "wx", mode: 0o600, signal: job.signal });
        job.signal.throwIfAborted();
      }
      try {
        for await (const frame of decoder(bytes, file, job.signal)) {
          frames.push(frame);
          job.signal.throwIfAborted();
        }
        job.signal.throwIfAborted();
        const result = await analyze(
          schedule,
          frames,
          sdkModule ?? createRequire(import.meta.url)("@smartspectra/node-sdk"),
          drain,
          job,
        );
        return [200, result];
      } finally {
        await reset();
      }
    }
    try {
      send(...await Promise.race([run(), expired]));
    } catch {
      if (job.signal.aborted) {
        if (!req.complete) res.setHeader("Connection", "close");
        res.setHeader("X-Live-Timeout", "1");
        send(503);
        const watchdog = setTimeout(() => exit(1), destroyGraceMs);
        await reset().finally(() => clearTimeout(watchdog)).catch(() => exit(1));
      } else {
        send(200);
      }
    } finally {
      clearTimeout(totalTimer);
      clearTimeout(bodyTimer);
      busy = false;
      if (file) rmSync(file, { force: true });
    }
  });
}

if (import.meta.main) liveServer().listen(8080);
