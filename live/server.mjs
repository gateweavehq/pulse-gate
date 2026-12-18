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
const jobBudgetMs = 75_000;
const frameSize = 640 * 480 * 3;

function inputArgs(file) {
  return [
    "-protocol_whitelist", file ? "file" : "pipe",
    "-f", file ? "mov" : "matroska",
    "-threads", "2", "-i", file ?? "pipe:0",
  ];
}

function processOptions(signal) {
  return { env: { PATH: process.env.PATH }, signal, killSignal: "SIGKILL" };
}

export async function probe(bytes, file, signal) {
  const output = await new Promise(resolve => {
    const child = childProcess.execFile("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=coded_width,coded_height,width,height:stream_side_data=rotation:stream_tags=rotate",
      "-of", "json", ...inputArgs(file),
    ], { ...processOptions(signal), maxBuffer: 16384, timeout: 5000 }, (error, stdout) => {
      if (error) resolve({ probeErr: error.killed || signal?.aborted ? "timeout" : "exit" });
      else resolve({ stdout });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(file ? undefined : bytes);
  });
  if (output.probeErr) return output;
  let stream;
  try {
    stream = JSON.parse(output.stdout)?.streams?.[0];
  } catch {
    return { probeErr: "parse" };
  }
  if (!stream) return { probeErr: "nostream" };
  const rotation = Number(stream.side_data_list?.find(item => item.rotation != null)?.rotation ?? stream.tags?.rotate ?? 0);
  return {
    srcW: stream.coded_width || stream.width,
    srcH: stream.coded_height || stream.height,
    rotation,
  };
}

// RGB24, full range. Round only after averaging the entire second.
function frameLuma(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i += 3) {
    sum += 299 * frame[i] + 587 * frame[i + 1] + 114 * frame[i + 2];
  }
  return sum / (1000 * (frame.length / 3));
}

// Luma sum and pixel count outside the client's gray padding (#808080, within
// the codec's small drift), so a zoomed-out clip is judged by its picture only.
function sourceLuma(frame) {
  let sum = 0, count = 0;
  for (let i = 0; i < frame.length; i += 3) {
    const r = frame[i], g = frame[i + 1], b = frame[i + 2];
    if (Math.abs(r - 128) <= 4 && Math.abs(g - 128) <= 4 && Math.abs(b - 128) <= 4) continue;
    sum += 299 * r + 587 * g + 114 * b;
    count++;
  }
  return { sum: sum / 1000, count };
}

export async function* decode(bytes, file, signal) {
  const child = childProcess.spawn(
    "ffmpeg",
    [
      "-v", "error", "-nostdin", "-xerror", "-autorotate", "1",
      ...inputArgs(file),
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
    { stdio: ["pipe", "pipe", "ignore"], ...processOptions(signal) },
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

// Decide once from the first second, before either pass.
function exposureTable(mean) {
  if (!(mean > 150)) return;
  return Uint8Array.from({ length: 256 }, (_, v) =>
    Math.max(0, Math.min(255, Math.round(1.4 * (v - 127.5) + 76.5))));
}

function retryScale(header, framed, defaultZoom) {
  if (!/^(0\.[0-9][05]|1\.00)$/.test(header)) {
    if (framed !== "1") return 0.4;
    return defaultZoom === "1" ? 0 : 0.5;
  }
  const faceSize = Number(header);
  // The size describes the source camera. Framed clips already target 14%.
  if (framed === "1" || faceSize <= 0.20) return 0;
  return clampedScale(faceSize);
}

export function clampedScale(faceSize) {
  return Math.max(0.35, Math.min(0.8, 0.14 / faceSize));
}

// Average the source pixels in each output cell. At half scale these are 2 by 2 blocks.
function paddedView(scale, scratch) {
  const width = Math.round(640 * scale), height = Math.round(480 * scale);
  const left = Math.floor((640 - width) / 2), top = Math.floor((480 - height) / 2);
  const xs = Array.from({ length: width + 1 }, (_, i) => Math.round(i * 640 / width));
  const ys = Array.from({ length: height + 1 }, (_, i) => Math.round(i * 480 / height));
  return frame => {
    for (let y = 0; y < height; y++) {
      let dst = ((top + y) * 640 + left) * 3;
      for (let x = 0; x < width; x++) {
        let r = 0, g = 0, b = 0;
        for (let row = ys[y]; row < ys[y + 1]; row++) {
          let src = (row * 640 + xs[x]) * 3;
          for (let col = xs[x]; col < xs[x + 1]; col++) {
            r += frame[src++];
            g += frame[src++];
            b += frame[src++];
          }
        }
        const count = (xs[x + 1] - xs[x]) * (ys[y + 1] - ys[y]);
        scratch[dst++] = Math.round(r / count);
        scratch[dst++] = Math.round(g / count);
        scratch[dst++] = Math.round(b / count);
      }
    }
    scratch.copy(frame);
  };
}

async function analyze(schedule, frames, sdkModule, drain, job, exposure, resize) {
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
    if (exposure) {
      for (let i = 0; i < frame.length; i++) frame[i] = exposure[frame[i]];
    }
    resize?.(frame);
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
  sdkModule, probeClip = probe, decoder = decode, drain = 3000, clipDir = "/dev/shm/pulsegate-live",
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
    const deadline = performance.now() + jobBudgetMs;
    const totalTimer = setTimeout(expire, jobBudgetMs);
    const bodyTimer = setTimeout(expire, 30_000);
    const expired = new Promise((_, reject) => {
      job.signal.addEventListener("abort", () => reject(job.signal.reason), { once: true });
    });
    let file, metadata;
    // One active job, capped by ffmpeg at 690 RGB frames (607 MiB).
    const frames = [];
    let destruction, scratch;
    function destroySession() {
      return destruction ??= Promise.resolve().then(() => job.sdk?.destroy());
    }
    function reset() {
      for (const frame of frames) if (Buffer.isBuffer(frame)) frame.fill(0);
      frames.length = 0;
      scratch?.fill(0);
      // A deadline can interrupt stopAsync or an already pending destroy.
      return destroySession();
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
        // Diagnostics are best effort and never determine the verdict.
        metadata = await probeClip(bytes, file, job.signal).catch(() => ({ probeErr: "exit" }));
        const lumaPerSec = [];
        let sum = 0, firstMean, srcSum = 0, srcCount = 0;
        job.signal.throwIfAborted();
        for await (const frame of decoder(bytes, file, job.signal)) {
          frames.push(frame);
          sum += frameLuma(frame);
          if (firstMean === undefined) {
            const src = sourceLuma(frame);
            srcSum += src.sum;
            srcCount += src.count;
          }
          if (frames.length % 30 === 0) {
            firstMean ??= srcCount ? srcSum / srcCount : null;
            lumaPerSec.push(Math.round(sum / 30));
            sum = 0;
          }
          job.signal.throwIfAborted();
        }
        job.signal.throwIfAborted();
        if (frames.length % 30) lumaPerSec.push(Math.round(sum / (frames.length % 30)));
        if (firstMean === undefined && srcCount) firstMean = srcSum / srcCount;
        const exposure = exposureTable(firstMean);
        metadata = { ...metadata, lumaPerSec, srcLuma: firstMean == null ? "na" : Math.round(firstMean), exposure: exposure ? 1 : 0 };
        const sdk = sdkModule ?? createRequire(import.meta.url)("@smartspectra/node-sdk");
        const started = performance.now();
        const first = await analyze(schedule, frames, sdk, drain, job, exposure);
        // Only a complete evaluation below the coverage threshold returns no_face.
        const scale = retryScale(req.headers["x-face-size"], req.headers["x-framed"], req.headers["x-default-zoom"]);
        if (scale && first.reason === "no_face" && first.perSec.slice(0, 5).reduce((a, b) => a + b, 0) < 3) {
          await destroySession();
          job.signal.throwIfAborted();
          const now = performance.now();
          const estimate = Math.max(now - started, frames.length * 1000 / 30 + drain);
          if (now + estimate + destroyGraceMs < deadline) {
            job.sdk = undefined;
            destruction = undefined;
            scratch = Buffer.alloc(frameSize, 128);
            // The first pass already normalized these buffers in place.
            const second = await analyze(schedule, frames, sdk, drain, job, undefined, paddedView(scale, scratch));
            if (second.faceCoverage > first.faceCoverage) return [200, { ...second, ...metadata, passUsed: 2 }];
          }
        }
        return [200, { ...first, ...metadata, passUsed: 1 }];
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
        send(200, { ...failure("processing_error"), ...metadata });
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
