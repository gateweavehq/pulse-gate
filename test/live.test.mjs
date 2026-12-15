import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { test } from "node:test";
import { decode, liveServer } from "../live/server.mjs";

const schedule = {
  plan: ["turn-left", "close-eyes", "turn-right"],
  cues: [3000, 8400, 13800].map((start) => ({ start, first: start + 1000, second: start + 3400, end: start + 5400 })),
  duration: 20000,
};

function mesh(i, early) {
  const x = i >= (early ? 121 : 132) && i < 204 ? 380 : i >= 456 && i < 528 ? 260 : 320;
  const points = Array.from({ length: 388 }, () => ({ x, y: 240 }));
  const h = i >= 294 && i < 366 ? 1 : 6;
  for (const [a, b, c, d, e, f] of [
    [33, 160, 158, 133, 153, 144],
    [362, 385, 387, 263, 373, 380],
  ]) {
    const left = a === 33 ? x - 80 : x + 40;
    points[a] = { x: left, y: 200 };
    points[b] = { x: left + 10, y: 200 - h };
    points[c] = { x: left + 30, y: 200 - h };
    points[d] = { x: left + 40, y: 200 };
    points[e] = { x: left + 30, y: 200 + h };
    points[f] = { x: left + 10, y: 200 + h };
  }
  points[152] = { x, y: 350 };
  return points;
}

async function setup(t, mode, options = {}) {
  const plan = structuredClone(schedule);
  // Drop samples up to 4100 ms and place the tone 149 or 151 ms before that frame.
  if (typeof mode === "number") plan.cues[0].first = 4100 - mode;
  let decoderSignal;
  let file,
    destroyed = 0;
  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  t.after(() => unblock.resolve());
  const sdkModule = {
    FrameTransform: { kNone: 0 },
    PixelFormat: { kRGB: 0 },
    MetricType: {},
    decodeMetrics: (m) => m,
    SmartSpectraSDK: class extends EventEmitter {
      constructor(options) {
        super();
        assert.equal(options.enableTelemetry, false);
      }
      useCustomInput() {}
      start() {}
      sendFrame(i, width, height, stride, format, timestamp) {
        if (mode === "processing_error") this.emit("error", 5, "private diagnostics");
        const landmarks =
          (typeof mode === "number" && i >= 119 && i < 123) || (mode === "no_face" && i <= 120) || (mode === "boundary" && i < 120)
            ? []
            : [{ timestamp, value: mesh(i, mode === "early") }];
        this.emit("metrics", {
          cardio: { pulseRate: [{ value: 77, stable: !["no_live_signal", "breathing"].includes(mode) }] },
          breathing: { rate: mode === "breathing" ? [{ value: 16 }] : [] },
          face: { landmarks, blinking: [{ timestamp, detected: (i >= 294 && i < 366) || (mode === "closure" && i < 60) }] },
        });
        return true;
      }
      stopAsync() {
        if (mode === "stop") {
          entered.resolve();
          return unblock.promise;
        }
      }
      destroy() {
        destroyed++;
        if (mode === "destroy") {
          entered.resolve();
          return unblock.promise;
        }
      }
    },
  };
  async function* decoder(bytes, path, signal) {
    decoderSignal = signal;
    file = path;
    if (path) assert.ok(existsSync(path));
    if (mode === "stop" || mode === "destroy") return;
    entered.resolve();
    if (mode === "busy" || mode === "decode") await unblock.promise;
    for (let i = 0; i < (mode === "too_short" ? 210 : 600); i++) yield i;
  }
  if (process.platform === "linux" && !options.clipDir) {
    options.clipDir = mkdtempSync("/dev/shm/live-test-");
    t.after(() => rmSync(options.clipDir, { recursive: true, force: true }));
  }
  const server = liveServer({ sdkModule, decoder, drain: 0, ...options }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (type = "video/webm", body = "clip") =>
    fetch(base + "/analyze", {
      method: "POST",
      body,
      headers: { "Content-Type": type, "X-Live-Plan": JSON.stringify(plan) },
    });
  return {
    post,
    decoderSignal: () => decoderSignal,
    base,
    entered: entered.promise,
    unblock: unblock.resolve,
    file: () => file,
    destroyed: () => destroyed,
  };
}

for (const mode of [
  "pass",
  "boundary",
  "breathing",
  "no_face",
  "early",
  "no_live_signal",
  "processing_error",
  "too_short",
]) {
  test("container " + mode, async (t) => {
    const ctx = await setup(t, mode);
    const mp4 = process.platform === "linux" && (mode === "processing_error" || mode === "pass");
    const response = await ctx.post(mp4 ? "video/mp4" : "video/webm");
    const result = await response.json();
    const pass = ["pass", "boundary", "breathing"].includes(mode);
    assert.equal(result.reason, pass ? null : mode === "early" ? "step_missed:turn-left" : mode);
    assert.equal(result.pass, pass);
    assert.deepEqual(Object.keys(result).sort(), ["faceCoverage", "liveSignal", "pass", "reason", "steps"]);
    for (const step of result.steps) assert.deepEqual(Object.keys(step).sort(), ["action", "detected", "reactionMs"]);
    if (pass)
      assert.deepEqual(
        result.steps.map((s) => s.reactionMs),
        [400, 400, 400],
      );
    if (mode === "boundary") assert.equal(result.faceCoverage, 0.8);
    if (mp4) {
      assert.match(ctx.file(), /^\/dev\/shm\//);
      assert.ok(!existsSync(ctx.file()));
    } else assert.equal(ctx.file(), undefined);
    assert.equal(ctx.destroyed(), 1);
  });
}

test("container health, media and size limits", async (t) => {
  const ctx = await setup(t, "pass");
  assert.equal((await fetch(ctx.base + "/health")).status, 200);
  assert.equal((await ctx.post("text/plain")).status, 415);
  assert.equal((await (await ctx.post("video/webm", "")).json()).reason, "too_short");
  assert.equal((await ctx.post("video/webm", Buffer.alloc(25 * 1024 * 1024 + 1))).status, 413);
});

test("container returns busy during another analysis", async (t) => {
  const ctx = await setup(t, "busy");
  const first = ctx.post();
  await ctx.entered;
  try {
    assert.equal((await ctx.post()).status, 503);
  } finally {
    ctx.unblock();
  }
  assert.equal((await first).status, 200);
});

test("container sustained closure outside the eye step fails despite valid steps and pulse", async t => {
  const ctx = await setup(t, "closure");
  const result = await (await ctx.post()).json();
  assert.ok(result.liveSignal && result.steps.every(step => step.detected));
  assert.equal(result.pass, false);
  assert.equal(result.reason, "no_live_signal");
});

for (const lag of [149, 150, 151]) {
  test("container tone window at " + lag + " ms", async t => {
    const ctx = await setup(t, lag);
    const result = await (await ctx.post()).json();
    assert.equal(result.pass, lag <= 150);
    assert.equal(result.reason, lag <= 150 ? null : "step_missed:turn-left");
  });
}

test("container removes stale clips before serving", { skip: process.platform !== "linux" }, async t => {
  const clipDir = mkdtempSync("/dev/shm/live-test-");
  t.after(() => rmSync(clipDir, { recursive: true, force: true }));
  const stale = clipDir + "/interrupted.mp4";
  writeFileSync(stale, "clip");
  const ctx = await setup(t, "pass", { clipDir });
  assert.ok(!existsSync(stale));
  assert.equal((await (await ctx.post("video/mp4")).json()).pass, true);
  assert.ok(ctx.file().startsWith(clipDir + "/"));
  assert.ok(!existsSync(ctx.file()));
});

// Fire production deadlines at a known stage without sleeping for 75 seconds.
function deadlines(t) {
  const timers = new Map();
  const scheduleTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 75000 || ms === 30000) timers.set(ms, fn);
    return scheduleTimer(fn, ms, ...args);
  });
  return timers;
}

for (const mode of ["decode", "stop", "destroy"]) {
  test("container total deadline during " + mode, { timeout: 3000 }, async t => {
    const timers = deadlines(t);
    const exited = Promise.withResolvers();
    const ctx = await setup(t, mode, { exit: exited.resolve, destroyGraceMs: 10 });
    const pending = ctx.post();
    await ctx.entered;
    timers.get(75000)();
    const response = await pending;
    assert.equal(response.status, 503);
    assert.equal((await response.json()).reason, "processing_error");
    assert.equal(response.headers.get("X-Live-Timeout"), "1");
    assert.equal(ctx.decoderSignal().aborted, true);
    assert.equal(ctx.destroyed(), 1);
    if (mode === "destroy") assert.equal(await exited.promise, 1);
    ctx.unblock();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await ctx.post("video/webm", "")).status, 200);
  });
}

for (const ms of [30000, 75000]) {
  test("container upload covered by " + ms + " ms deadline", { timeout: 3000 }, async t => {
    const timers = deadlines(t);
    const ctx = await setup(t, "pass");
    const req = request(ctx.base + "/analyze", {
      method: "POST",
      headers: { "Content-Type": "video/webm", "X-Live-Plan": JSON.stringify(schedule) },
    });
    t.after(() => req.destroy());
    req.write("incomplete");
    const response = once(req, "response");
    while (!timers.size) await new Promise(resolve => setImmediate(resolve));
    assert.ok(timers.has(ms), "missing deadline at " + ms + " ms");
    timers.get(ms)();
    const [res] = await response;
    assert.equal(res.statusCode, 503);
    const parts = await res.setEncoding("utf8").toArray();
    assert.equal(JSON.parse(parts.join("")).reason, "processing_error");
    assert.equal(ctx.destroyed(), 0);
    assert.equal((await ctx.post("video/webm", "")).status, 200);
  });
}

test("container abort kills the ffmpeg process during decode", { timeout: 3000 }, async t => {
  const spawn = childProcess.spawn;
  const started = Promise.withResolvers();
  t.mock.method(childProcess, "spawn", (name, args, options) => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
    t.after(() => child.kill("SIGKILL"));
    child.once("spawn", () => started.resolve(child));
    return child;
  });
  const timers = deadlines(t);
  const ctx = await setup(t, "pass", { decoder: decode });
  const pending = ctx.post();
  const child = await started.promise;
  const killed = new Promise(resolve => child.once("exit", (_, signal) => resolve(signal)));
  timers.get(75000)();
  assert.equal((await pending).status, 503);
  assert.equal(await killed, "SIGKILL");
  assert.equal(ctx.destroyed(), 1);
});
