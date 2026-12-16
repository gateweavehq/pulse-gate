import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { test } from "node:test";
import { collector } from "../live/evaluate.mjs";
import { clampedScale, decode, liveServer, probe } from "../live/server.mjs";

const schedule = {
  plan: ["turn-left"],
  cues: [{ start: 3000, first: 6000, second: 8500, end: 10500 }],
  duration: 12500,
};

function landmarksFor(i, timestamp, mode) {
  // 240 frames outside the turn and return window at 30 fps.
  const missing = { boundary: 68, no_face: 120, gap: 24 }[mode] ?? 0;
  if (i < missing || (mode === "gap" && i >= 217 && i < 267)) return [];
  if (typeof mode === "number" && i >= 180 && i < 216) return [];
  const onset = typeof mode === "number" ? mode : mode === "early" ? 33 : 400;
  const turned = i >= 180 + onset * 30 / 1000 && i < 267;
  const x = turned ? 380 : 320;
  return [{ timestamp, value: [{ x, y: 240 }] }];
}

async function setup(t, mode, options = {}) {
  const plan = structuredClone(schedule);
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
        if (Buffer.isBuffer(i)) {
          options.onFrame?.(i);
          i = i.readUInt16LE();
        }
        if (mode === "processing_error") this.emit("error", 5, "private diagnostics");
        const landmarks = landmarksFor(i, timestamp, mode);
        this.emit("metrics", {
          cardio: { pulseRate: [{ value: 77, stable: !["no_live_signal", "breathing"].includes(mode) }] },
          breathing: { rate: mode === "breathing" ? [{ value: 16 }] : [] },
          face: { landmarks, blinking: [{ timestamp, detected: mode === "glasses" }] },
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
    for (let i = 0; i < (mode === "too_short" ? 210 : 375); i++) yield Buffer.from([i & 255, i >> 8, 0]);
  }
  if (process.platform === "linux" && !options.clipDir) {
    options.clipDir = mkdtempSync("/dev/shm/live-test-");
    t.after(() => rmSync(options.clipDir, { recursive: true, force: true }));
  }
  const probeClip = async () => ({ srcW: 1280, srcH: 960, rotation: -90 });
  const server = liveServer({ sdkModule, probeClip, decoder, drain: 0, ...options }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (type = "video/webm", body = "clip", headers = {}) =>
    fetch(base + "/analyze", {
      method: "POST",
      body,
      headers: { "Content-Type": type, "X-Live-Plan": JSON.stringify(plan), ...headers },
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
    assert.deepEqual(Object.keys(result).sort(), ["covered", "exposure", "faceCoverage", "frames", "liveSignal", "lumaPerSec", "pass", ...(mode === "processing_error" ? [] : ["passUsed"]), "perSec", "reason", "rotation", "srcH", "srcLuma", "srcW", "steps", "total"]);
    assert.deepEqual([result.srcW, result.srcH, result.rotation], [1280, 960, -90]);
    for (const step of result.steps) assert.deepEqual(Object.keys(step).sort(), ["action", "detected", "reactionMs"]);
    if (pass)
      assert.deepEqual(
        result.steps.map((s) => s.reactionMs),
        [400],
      );
    if (mode === "boundary") assert.equal(result.faceCoverage, 23 / 32);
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

test("browser turn needs no eye landmarks or blink evidence with glasses", async t => {
  const ctx = await setup(t, "glasses");
  assert.equal((await (await ctx.post()).json()).pass, true);
});

test("browser ignores lost landmarks during the hold and return", async t => {
  const ctx = await setup(t, "gap");
  const result = await (await ctx.post()).json();
  assert.equal(result.faceCoverage, 29 / 32);
  assert.equal(result.frames, 375);
  assert.equal(result.pass, true);
});

for (const lag of [1200, 1500, 1900, 2000, 2300]) {
  test("browser turn onset at " + lag + " ms with dropped frames", async t => {
    const ctx = await setup(t, lag);
    const result = await (await ctx.post()).json();
    assert.equal(result.pass, lag <= 2000);
    assert.equal(result.reason, lag <= 2000 ? null : "step_missed:turn-left");
    if (result.pass) assert.equal(result.steps[0].reactionMs, lag);
  });
}

function browserResult(offset, frames = 480, first = 7000) {
  const check = collector({
    plan: ["turn-left"],
    cues: [{ start: 2000, prepare: 5000, first, second: 9500, end: 11500 }],
    duration: 16000,
  }, 0);
  for (let i = 0; i < frames; i++) {
    const timestamp = Math.round(i * 1e6 / 30);
    const x = 0.5 + offset(i - 210);
    check.add({
      cardio: { pulseRate: [{ value: 77, stable: true }] },
      face: { landmarks: [{ timestamp, value: [{ x, y: 0.5 }] }] },
    });
  }
  return check.result(frames);
}

const turn = frame => frame >= 12 && frame < 87 ? 0.08 : 0;
for (const [name, offset] of [
  ["wrong direction", frame => -turn(frame)],
  ["turn starting before 200 ms", frame => frame >= 5 && frame < 87 ? 0.08 : 0],
  ["no return", frame => frame >= 12 ? 0.08 : 0],
  ["early return", frame => frame < 70 ? turn(frame) : 0],
  ["anticipated full turn", frame => frame >= -24 && frame < 87 ? 0.06 : turn(frame)],
  ["anticipated turn followed by a valid turn", frame => frame === -8 ? 0.06 : turn(frame)],
  ["excessive drift at the tone", frame => frame === 0 ? 0.045 : turn(frame)],
]) {
  test("browser rejects " + name, () => {
    assert.equal(browserResult(offset).reason, "step_missed:turn-left");
  });
}

test("browser accepts a turn starting at 200 ms", () => {
  const result = browserResult(frame => frame >= 6 && frame < 87 ? 0.08 : 0);
  assert.equal(result.pass, true);
  assert.equal(result.steps[0].reactionMs, 200);
});

test("browser uses the median despite 0.03 handheld drift at the first tone", () => {
  const result = browserResult(frame => frame === -1 || frame === 0 ? 0.03 : turn(frame));
  assert.equal(result.pass, true);
  assert.equal(result.steps[0].reactionMs, 400);
});

test("browser accepts 0.04 drift on the frame spanning a tone between frames", () => {
  assert.equal(browserResult(frame => frame === 0 ? 0.04 : turn(frame), 480, 6981).pass, true);
});

test("browser judges depth relative to the last 500 ms", () => {
  const result = browserResult(frame => frame < -15 ? 0 : frame === -1 ? 0 : -0.02 + turn(frame) * 0.75);
  assert.equal(result.pass, true);
});

test("browser with zero samples is too short", () => {
  assert.equal(browserResult(turn, 0).reason, "too_short");
});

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
    assert.equal(ctx.destroyed(), mode === "decode" ? 0 : 1);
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
  assert.equal(ctx.destroyed(), 0);
});

for (const [name, skip, covered, reason] of [
  ["alternate SDK frames", i => i % 2, 40, null],
  ["40% missing bins", i => i < 120, 24, "no_face"],
  ["70% coverage", i => i < 90, 28, null],
  ["turn gap", i => i >= 217 && i < 267, 40, null],
]) {
  test("time coverage with " + name, () => {
    const check = collector({ ...schedule, duration: 14500 }, 0);
    for (let i = 0; i < 435; i++) {
      if (skip(i)) continue;
      check.add({
        cardio: { pulseRate: [{ value: 77, stable: true }] },
        face: { landmarks: landmarksFor(i, Math.round(i * 1e6 / 30), "pass") },
      });
    }
    const result = check.result(435);
    assert.equal(result.reason, reason);
    assert.equal(result.pass, !reason);
    assert.equal(result.covered, covered);
    assert.equal(result.total, 40);
    assert.equal(result.faceCoverage, covered / 40);
    if (name === "alternate SDK frames") assert.deepEqual(result.perSec, [...Array(14).fill(15), 8]);
  });
}

for (const mode of ["pass", "processing_error", "decode_error"]) {
  test("decode finishes before sendFrame and buffers are wiped on " + mode, async t => {
    const frames = [];
    let finished = false;
    let firstSend;
    const ctx = await setup(t, mode, {
      async *decoder() {
        for (let i = 0; i < 375; i++) {
          const frame = Buffer.alloc(3);
          frame.writeUInt16LE(i);
          frames.push(frame);
          yield frame;
          if (mode === "decode_error" && i === 10) throw new Error("decode");
        }
        finished = true;
      },
      onFrame() { firstSend ??= finished; },
    });
    const result = await (await ctx.post()).json();
    assert.equal(firstSend, mode === "decode_error" ? undefined : true);
    assert.equal(result.pass, mode === "pass");
    assert.ok(frames.length && frames.every(frame => frame.readUInt16LE() === 0));
  });
}

test("container probes only the first video stream with restricted input and prefers display rotation", async t => {
  let stream;
  const calls = [];
  t.mock.method(childProcess, "execFile", (name, args, options, callback) => {
    const call = { name, args, options };
    calls.push(call);
    return { stdin: { on() {}, end(bytes) {
      call.bytes = bytes;
      callback(null, JSON.stringify({ streams: [stream] }));
    } } };
  });
  const ctx = await setup(t, "pass", { probeClip: probe });
  stream = { coded_width: 1280, coded_height: 960, tags: { rotate: "90" }, side_data_list: [{}, { rotation: -90 }] };
  const result = await (await ctx.post()).json();
  assert.deepEqual([result.srcW, result.srcH, result.rotation], [1280, 960, -90]);
  stream = { width: 720, height: 480, tags: { rotate: "90" } };
  const file = "/dev/shm/example.mp4";
  assert.deepEqual(await probe(null, file, ctx.decoderSignal()), { srcW: 720, srcH: 480, rotation: 90 });
  for (const [i, { name, args, options, bytes }] of calls.entries()) {
    assert.equal(name, "ffprobe");
    assert.deepEqual(args.slice(2, 4), ["-select_streams", "v:0"]);
    assert.match(args[5], /coded_width,coded_height.*stream_side_data=rotation:stream_tags=rotate/);
    assert.deepEqual(args.slice(-8), ["-protocol_whitelist", i ? "file" : "pipe",
      "-f", i ? "mov" : "matroska", "-threads", "2", "-i", i ? file : "pipe:0"]);
    assert.deepEqual(options.env, { PATH: process.env.PATH });
    assert.equal(options.signal, ctx.decoderSignal());
    assert.equal(options.killSignal, "SIGKILL");
    assert.equal(bytes?.toString(), i ? undefined : "clip");
  }
});

test("ffmpeg enables autorotation before decoding the first video stream to rawvideo", async t => {
  const spawn = childProcess.spawn;
  let command;
  t.mock.method(childProcess, "spawn", (name, args, options) => {
    command = [name, ...args];
    return spawn(process.execPath, ["-e", "process.stdin.resume()"], options);
  });
  await Array.fromAsync(decode(Buffer.from("clip"), undefined, new AbortController().signal));
  assert.equal(command[0], "ffmpeg");
  const rotate = command.indexOf("-autorotate");
  assert.ok(rotate > 0 && rotate < command.indexOf("-i"));
  assert.equal(command[rotate + 1], "1");
  assert.ok(!command.includes("-noautorotate"));
  assert.equal(command[command.indexOf("-map") + 1], "0:v:0");
  assert.ok(command.includes("rawvideo"));
});

test("container averages decoded RGB luma by second including the partial last second", async t => {
  const ctx = await setup(t, "too_short", {
    async *decoder() {
      for (let i = 0; i < 30; i++) yield Buffer.alloc(6, i < 15 ? 0 : 255);
      for (let i = 0; i < 30; i++) yield Buffer.from([255, 0, 0, 0, 255, 0]);
      yield Buffer.from([0, 0, 255, 0, 0, 255]);
    },
  });
  const result = await (await ctx.post()).json();
  assert.deepEqual(result.lumaPerSec, [128, 113, 29]);
  assert.equal(result.reason, "too_short");
});

for (const [kind, error, stdout] of [
  ["exit", Error("private stderr"), ""],
  ["timeout", Object.assign(Error("private stderr"), { killed: true }), ""],
  ["parse", null, "broken JSON"],
  ["nostream", null, '{"streams":[]}'],
]) {
  test("probeErr reports only " + kind + " and preserves a pass", async t => {
    t.mock.method(childProcess, "execFile", (name, args, options, callback) => {
      assert.ok(options.timeout > 0);
      return { stdin: { on() {}, end() { callback(error, stdout, "private stderr"); } } };
    });
    const ctx = await setup(t, "pass", { probeClip: probe });
    const result = await (await ctx.post()).json();
    assert.equal(result.probeErr, kind);
    assert.equal(result.pass, true);
    assert.doesNotMatch(JSON.stringify(result), /private|broken/);
  });
}

test("ffprobe reads a fragmented MediaRecorder-style MP4 with the restricted MOV demuxer", async t => {
  for (const tool of ["ffmpeg", "ffprobe"]) {
    if (childProcess.spawnSync(tool, ["-version"]).error?.code === "ENOENT") return t.skip(tool + " unavailable");
  }
  const dir = mkdtempSync(join(tmpdir(), "live-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "fragmented.mp4");
  const bytes = childProcess.execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=size=320x240:rate=30", "-t", "1",
    "-c:v", "mpeg4", "-g", "10", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1",
  ]);
  assert.ok(bytes.includes("moof"));
  writeFileSync(file, bytes);
  assert.deepEqual(await probe(bytes, file, new AbortController().signal), { srcW: 320, srcH: 240, rotation: 0 });
});

test("exposure ignores the gray padding of a zoomed-out clip", async t => {
  // 1 source pixel and 5 padding pixels per frame; the frame mean is pulled toward 128.
  for (const [source, pad, adjusted] of [[90, 128, 0], [175, 128, 1], [175, 131, 1], [151, 126, 1], [150, 128, 0]]) {
    const ctx = await setup(t, "too_short", {
      async *decoder() {
        for (let i = 0; i < 30; i++) yield Buffer.from([source, source, source, ...Array(15).fill(pad)]);
      },
    });
    const result = await (await ctx.post()).json();
    assert.equal(result.srcLuma, source);
    assert.equal(result.exposure, adjusted, `source ${source} pad ${pad}`);
  }
});

test("exposure stays off when the first second is all padding", async t => {
  const ctx = await setup(t, "too_short", {
    async *decoder() {
      for (let i = 0; i < 30; i++) yield Buffer.alloc(18, 128);
      for (let i = 0; i < 30; i++) yield Buffer.alloc(18, 250);
    },
  });
  const result = await (await ctx.post()).json();
  assert.equal(result.srcLuma, "na");
  assert.equal(result.exposure, 0);
});

test("exposure uses one fixed RGB LUT from the unrounded first second only above 150", async t => {
  for (const [low, high, adjusted] of [[100, 199, 0], [100, 200, 0], [100, 201, 1], [150, 250, 1]]) {
    const sent = [];
    const ctx = await setup(t, "too_short", {
      async *decoder() {
        for (let i = 0; i < 30; i++) yield Buffer.alloc(3, i < 15 ? low : high);
        yield Buffer.from([0, 127, 128, 200, 255, 0]);
        yield Buffer.alloc(3, 250);
      },
      onFrame(frame) { sent.push([...frame]); },
    });
    const result = await (await ctx.post()).json();
    assert.equal(result.exposure, adjusted);
    const mean = (low + high) / 2;
    assert.equal(result.srcLuma, Math.round(mean));
    assert.deepEqual(result.lumaPerSec, [Math.round(mean), 200]);
    assert.equal(sent[0][0], adjusted ? (low === 100 ? 38 : 108) : low);
    assert.deepEqual(sent[30], adjusted ? [0, 76, 77, 178, 255, 0] : [0, 127, 128, 200, 255, 0]);
    assert.equal(sent[31][0], adjusted ? 248 : 250);
  }
});

async function retryClip(t, { early = 2, retry = "pass", elapsed = 0, frames = 375,
  faceSize = "na", framed = "0", defaultZoom = "na", width = 256, height = 192, skip = false } = {}) {
  let sessions = 0, destroyed = 0, now = 0;
  if (elapsed) t.mock.method(performance, "now", () => now);
  const pixels = [];
  const ctx = await setup(t, "pass", {
    async *decoder() {
      // The first frame exercises RGB processing. Reuse a neutral filler for the remaining timestamps.
      yield Buffer.alloc(640 * 480 * 3, 200);
      const filler = Buffer.alloc(640 * 480 * 3, 200);
      for (let i = 1; i < frames; i++) yield filler;
    },
    sdkModule: {
      FrameTransform: {}, PixelFormat: {}, MetricType: {}, decodeMetrics: m => m,
      SmartSpectraSDK: class extends EventEmitter {
        index = 0;
        session = ++sessions;
        useCustomInput() {}
        start() {}
        sendFrame(frame, w, h, stride, format, timestamp) {
          const i = this.index++;
          if (!i) {
            const left = Math.floor((w - width) / 2), top = Math.floor((h - height) / 2);
            const start = top * stride + left * 3;
            const last = start + (height - 1) * stride + (width - 1) * 3;
            pixels.push([frame[start - stride], frame[start - 3], frame[start], frame[last], frame[last + 3], frame[last + stride]]);
          }
          const first = this.session === 1;
          const missing = first ? i < 150 - early : retry === "worse";
          const landmarks = missing ? [] : landmarksFor(i, timestamp, "pass");
          if (!first && retry === "still") landmarks[0].value[0].x = 320;
          this.emit("metrics", { face: { landmarks }, breathing: { rate: first || retry !== "silent" ? [{ value: 1 }] : [] } });
          return true;
        }
        stopAsync() { now += elapsed; }
        destroy() { destroyed++; }
      },
    },
  });
  const result = await (await ctx.post(undefined, undefined, { "X-Face-Size": faceSize, "X-Framed": framed, "X-Default-Zoom": defaultZoom })).json();
  assert.equal(destroyed, sessions);
  assert.equal(sessions, skip || early >= 3 || elapsed || frames === 690 ? 1 : 2);
  assert.deepEqual(pixels[0], Array(6).fill(178));
  if (sessions === 2) assert.deepEqual(pixels[1], [128, 128, 178, 178, 128, 128]);
  return result;
}

test("fallback scales a reported face to 14 percent and limits shrinking", async t => {
  await retryClip(t, { faceSize: "0.35", width: 256, height: 192 });
  await retryClip(t, { faceSize: "0.50", width: 224, height: 168 });
});

test("fallback skips framed clips with a valid source face size", async t => {
  const result = await retryClip(t, { framed: "1", faceSize: "0.35", skip: true });
  assert.equal(result.passUsed, 1);
});

test("fallback halves framed clips with unknown face size", async t => {
  await retryClip(t, { framed: "1", faceSize: "na", width: 320, height: 240 });
});

test("fallback skips pass 2 after default zoom only on framed clips", async t => {
  await retryClip(t, { framed: "1", defaultZoom: "1", skip: true });
  await retryClip(t, { framed: "0", defaultZoom: "1" });
});

test("fallback treats unknown framing as unframed", async t => {
  await retryClip(t, { framed: "na", faceSize: "0.35", width: 256, height: 192 });
  await retryClip(t, { framed: "na", faceSize: "0.20", skip: true });
});

test("fallback clamps scale before resizing", () => {
  // The skip rule normally precludes reaching the upper clamp.
  assert.equal(clampedScale(0.15), 0.8);
  assert.equal(clampedScale(1), 0.35);
});

test("fallback skips reported face sizes at or below 0.20", async t => {
  for (const faceSize of ["0.15", "0.20"]) {
    const result = await retryClip(t, { faceSize, skip: true });
    assert.equal(result.passUsed, 1);
  }
});

test("fallback retries two early landmarks but skips three", async t => {
  const first = await retryClip(t, { early: 3 });
  assert.equal(first.passUsed, 1);
  const better = await retryClip(t);
  assert.equal(better.passUsed, 2);
  assert.equal(better.pass, true);
  assert.equal(better.faceCoverage, 1);
});

test("fallback skips sufficient coverage even with no early landmarks", async t => {
  const first = await retryClip(t, { early: 0, frames: 690 });
  assert.equal(first.passUsed, 1);
  assert.ok(first.faceCoverage >= 0.7);
});

test("fallback keeps the higher coverage first pass", async t => {
  const result = await retryClip(t, { retry: "worse" });
  assert.equal(result.passUsed, 1);
  assert.equal(result.reason, "no_face");
  assert.ok(result.faceCoverage > 0);
});

test("fallback requires its own turn and live signal", async t => {
  for (const [retry, reason] of [["still", "step_missed:turn-left"], ["silent", "no_live_signal"]]) {
    const result = await retryClip(t, { retry });
    assert.equal(result.passUsed, 2);
    assert.equal(result.pass, false);
    assert.equal(result.reason, reason);
  }
});

test("fallback skips retry when the first pass consumed too much of the job budget", async t => {
  const result = await retryClip(t, { elapsed: 40000 });
  assert.equal(result.passUsed, 1);
  assert.equal(result.reason, "no_face");
});
