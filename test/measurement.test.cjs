const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");
const measurement = require("../dist/measurement.js");

test("missing key never selects real or loads the SDK", () => {
  let loaded = false;
  assert.equal(measurement.prepareRealMeasurement("", () => { loaded = true; }), false);
  assert.equal(loaded, false);
});

test("missing SDK or native library leaves real unavailable", () => {
  assert.equal(measurement.prepareRealMeasurement(randomUUID(), () => { throw Error(); }), false);
});

const { Controller, request, measurementDeadline } = require("../dist/ui/controller.js");
const response = approved => ({ id: request.approval.id, approved });
const sample = pulseBpm => ({ pulseBpm, freshPulse: pulseBpm !== null, breathRate: null, ts: Date.now(), validation: "kOk", validationCode: 0, waveform: 0 });

const { mesh, preview } = require("./eye-frames.cjs");
function actionFrame(ms, bpm) {
  const closed = ms >= 1320 && ms < 2640;
  const x = ms >= 3960 && ms < 4800 ? .6 : ms >= 6120 && ms < 6960 ? .4 : .5;
  return { ...sample(bpm), fps: 25, landmarkTimestamp: Date.now() * 1000, frameWidth: 640,
    landmarks: mesh(closed ? .2 : 1, undefined, x) };
}
function continuousPulse(t, emit, bpm = 72) {
  for (let ms = -3000; ms <= 6960; ms += 40) {
    if (ms > -3000) t.mock.timers.tick(40);
    emit(actionFrame(ms, bpm));
  }
}

function renderer(t, signal, record) {
  t.mock.getter(performance, "timeOrigin", () => 0);
  t.mock.method(performance, "now", () => Date.now());
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100 });
  const mock = { start: t.mock.fn(), stop: t.mock.fn() };
  const ui = new Controller({ mock, rng: () => 0, real: () => signal, record });
  ui.configure({ realAvailable: true });
  return { mock, ui, realStart() { ui.selectReal(true); ui.start(); return ui.continueCheck(); } };
}

test("mock is the default even when real is available", async t => {
  const start = t.mock.fn();
  const { ui, mock } = renderer(t, { start });
  ui.start();
  await ui.continueCheck();
  assert.equal(start.mock.callCount(), 0);
  assert.equal(mock.start.mock.callCount(), 1);
  assert.equal(ui.snapshot().real, false);
  ui.close();
});

test("mock unlocks and stops after two continuous seconds of pulse", async t => {
  const { ui, mock } = renderer(t, {});
  ui.start();
  await ui.continueCheck();
  const emit = mock.start.mock.calls[0].arguments[0];
  emit(sample(72));
  t.mock.timers.tick(3000);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  emit(sample(null));
  emit(sample(73));
  t.mock.timers.tick(1000);
  emit(sample(73));
  t.mock.timers.tick(999);
  emit(sample(73));
  ui.answer(response(true));
  assert.equal(ui.snapshot().phase, "waiting");
  t.mock.timers.tick(1);
  emit(sample(73));
  assert.equal(ui.snapshot().phase, "verified");
  assert.equal(mock.stop.mock.callCount(), 1);
  ui.answer(response(true));
  assert.equal(ui.snapshot().phase, "approved");
});

test("the measurement window ends 39 seconds after the first good frame at 10 seconds", async t => {
  const signal = { start: t.mock.fn(), stop: t.mock.fn() };
  const { ui, realStart } = renderer(t, signal);
  await realStart();
  const emit = signal.start.mock.calls[0].arguments[0];
  t.mock.timers.tick(10_000);
  continuousPulse(t, emit, null);
  t.mock.timers.tick(19_040);
  emit(sample(null));
  assert.equal(ui.snapshot().phase, "waiting");
  assert.equal(ui.snapshot().remaining, 10_000);
  t.mock.timers.tick(9999);
  assert.equal(signal.stop.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(signal.stop.mock.callCount(), 1);
});

test("a hypothetical first good frame at 20 seconds is capped at 45 seconds", () => {
  const started = 5000;
  assert.equal(measurementDeadline(started, started + 20_000), started + 45_000);
});

test("verification releases the camera and recording once and ignores late SDK samples", async t => {
  const track = { stop: t.mock.fn() };
  const stream = { getVideoTracks: () => [Object.assign(track, { getSettings: () => ({}) })] };
  const recording = { id: "local", sample: t.mock.fn(), stop: t.mock.fn() };
  const signal = { start: t.mock.fn((_, __, opened) => opened(stream)), stop: t.mock.fn(() => track.stop()) };
  const { ui, realStart } = renderer(t, signal, () => recording);
  ui.configure({ realAvailable: true, record: true });
  await realStart();
  const emit = signal.start.mock.calls[0].arguments[0];
  const video = { play: async () => {} };
  ui.attachPreview(video, stream);
  continuousPulse(t, emit);
  assert.equal(ui.snapshot().phase, "verified");
  for (const stop of [track.stop, recording.stop, signal.stop]) assert.equal(stop.mock.callCount(), 1);
  assert.equal(video.srcObject, stream);
  ui.releasePreview();
  assert.equal(video.srcObject, null);
  const before = ui.snapshot();
  emit(sample(98));
  assert.equal(ui.snapshot(), before);
  assert.equal(recording.sample.mock.callCount(), 250);
  const events = recording.stop.mock.calls[0].arguments[0].slice().reverse().join("\n");
  assert.match(events, /Step 1 of 3: close-eyes.*Completed close-eyes in 2.6s.*Step 2 of 3: turn.*Completed turn-left in 2.2s.*Step 3 of 3: turn/s);
  ui.answer(response(true));
  assert.equal(ui.snapshot().phase, "approved");
  assert.equal(signal.stop.mock.callCount(), 1);
});

test("Approve expires after 60 seconds in verified", async t => {
  const { ui, mock } = renderer(t, {});
  ui.start();
  await ui.continueCheck();
  const emit = mock.start.mock.calls[0].arguments[0];
  for (let i = 0; i <= 9; i++) {
    if (i) t.mock.timers.tick(1000);
    emit(sample(72));
  }
  t.mock.timers.tick(59_999);
  assert.equal(ui.snapshot().phase, "verified");
  t.mock.timers.tick(1);
  ui.answer(response(true));
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(ui.snapshot().notice, "Live check expired. Start a new check.");
  ui.answer(response(false));
  assert.equal(ui.snapshot().phase, "rejected");
});

test("real startup failure stops SDK and returns to explicit mock mode", async t => {
  const stop = t.mock.fn();
  const { ui, realStart } = renderer(t, { async start() { throw Error(); }, stop });
  await realStart();
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(ui.snapshot().real, false);
  assert.equal(ui.snapshot().unavailable, true);
  assert.equal(ui.snapshot().error, true);
});

test("no good frame by 15 seconds ends pending startup and ignores a frame at 20 seconds", async t => {
  let complete, emit;
  const stop = t.mock.fn();
  const { ui, realStart } = renderer(t, { start: onSample => new Promise(resolve => { complete = resolve; emit = onSample; }), stop });
  const pending = realStart();
  t.mock.timers.tick(14_999);
  assert.equal(stop.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(stop.mock.callCount(), 1);
  assert.match(ui.snapshot().notice, /clear view/);
  t.mock.timers.tick(5000);
  emit(sample(77));
  complete();
  await pending;
  assert.equal(ui.snapshot().real, false);
  assert.equal(ui.snapshot().phase, "idle");
});

test("reject during startup ignores a late stream, error and sample", async t => {
  let late;
  const stop = t.mock.fn();
  const { ui, realStart } = renderer(t, { stop, start(emit, fail, stream) {
    return new Promise(resolve => { late = () => { stream({}); emit(sample(90)); fail(); resolve(); }; });
  } });
  const pending = realStart();
  ui.answer(response(false));
  late();
  await pending;
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(ui.snapshot().phase, "rejected");
  assert.equal(ui.snapshot().stableAt, null);
  assert.equal(ui.snapshot().stream, null);
});

for (const exit of ["close", "approve", "reject", "error"]) {
  test(`${exit} tears down the real check exactly once`, async t => {
    let fail, emit;
    const stop = t.mock.fn();
    const { ui, realStart } = renderer(t, { async start(onSample, onError) { emit = onSample; fail = onError; }, stop });
    await realStart();
    if (exit === "close") ui.close();
    else if (exit === "error") fail();
    else {
      if (exit === "approve") {
        continuousPulse(t, emit);
      }
      ui.answer(response(exit === "approve"));
    }
    assert.equal(stop.mock.callCount(), 1);
    t.mock.timers.tick(30_000);
    assert.equal(stop.mock.callCount(), 1);
  });
}

for (const enabled of [false, true]) {
  test(`recording with opt-in set to ${enabled}`, async t => {
    const recording = { id: "test", sample: t.mock.fn(), stop: t.mock.fn() };
    const record = t.mock.fn(() => recording);
    const { ui, realStart } = renderer(t, { stop() {}, async start(emit, _, stream) {
      stream({ getVideoTracks: () => [] });
      emit(sample(70));
    } }, record);
    ui.configure({ realAvailable: true, record: enabled });
    await realStart();
    ui.close();
    for (const fn of [record, recording.sample, recording.stop]) assert.equal(fn.mock.callCount(), Number(enabled));
  });
}

test("Windows chrome removes the menu, main keeps the key private and enforces a 45-second backstop", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sentinel = randomUUID();
  const agentKey = randomUUID();
  const proposalId = randomUUID();
  const stagingOrigin = "https://staging.test";
  const approvalUrl = stagingOrigin + "/#approve=" + proposalId;
  const pending = { id: proposalId, tool: "payments.send", args: { currency: "EUR", amountMinor: 1, recipient: "v@example.com" },
    expiresAt: Date.now() + 300000, summary: "Test payment", digest: "a".repeat(64), approvalUrl };
  const foreign = { ...pending, id: randomUUID(), approvalUrl: "https://foreign.test/" };
  const wrongPath = { ...pending, id: randomUUID(), approvalUrl: stagingOrigin + "/other/" };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers.authorization, "Bearer " + agentKey);
    if (url.endsWith("/pending")) return Response.json([pending, foreign, wrongPath, { ...pending, digest: "" }]);
    assert.deepEqual(JSON.parse(options.body), { id: proposalId, observeOnly: true });
    return Response.json({ status: "approved", token: "private-receipt" });
  });
  const ipcMain = new EventEmitter();
  const config = new Map();
  const messages = [];
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: {}, ipc: { handle: (name, fn) => config.set(name, fn) },
    setWindowOpenHandler() {}, session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} },
    send: (...args) => messages.push(args),
  });
  const win = Object.assign(new EventEmitter(), { webContents: contents,
    loadURL(url) { contents.mainFrame.url = url; }, destroy: t.mock.fn() });
  const menu = t.mock.fn();
  let windowOptions;
  const openExternal = t.mock.fn(async () => {});
  const electron = { shell: { openExternal }, Menu: { setApplicationMenu: menu }, app: { whenReady: () => Promise.resolve(), on() {} },
    BrowserWindow: function BrowserWindow(options) { assert.equal(menu.mock.callCount(), 1); assert.equal(menu.mock.calls[0].arguments[0], null); windowOptions = options; return win; }, ipcMain };
  let nativeOptions;
  const binding = { bindSmartSpectraIpc() {
    ipcMain.on("smartspectra:attach", ({ ports: [port] }) => {
      port.on("message", ({ data }) => {
        if (data.kind === "configure") nativeOptions = data.options;
        if (data.kind === "start") port.postMessage({ kind: "ack", ok: true });
      });
    });
  } };
  const modules = { electron, "./staging": require("../dist/staging"), "./measurement": measurement, "./videoWriter": require("../dist/videoWriter.js"), "./presenceHandoff": require("../dist/presenceHandoff"), "@smartspectra/node-sdk/main": binding,
    "node:fs": { readFileSync() { throw Error(); } } };
  vm.runInNewContext(readFileSync(require.resolve("../dist/main.js"), "utf8"), {
    require: name => modules[name] ?? require(name), exports: {}, __dirname,
    process: { platform: "win32", env: { SMARTSPECTRA_API_KEY: sentinel, PULSEGATE_STAGING_URL: stagingOrigin, PULSEGATE_AGENT_KEY: agentKey } },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(windowOptions.titleBarStyle, "hidden");
  assert.deepEqual({ ...windowOptions.titleBarOverlay }, { color: "#f7f5f1", symbolColor: "#1d1b18", height: 40 });
  assert.equal(windowOptions.webPreferences.devTools, false);
  const event = { senderFrame: contents.mainFrame };
  messages.push(await config.get("pulsegate:config")());
  const list = await config.get("pulsegate:pending")(event);
  assert.deepEqual(list, [pending]);
  messages.push(list, await config.get("pulsegate:status")(event, proposalId));
  const originalSocket = globalThis.WebSocket;
  let socket;
  globalThis.WebSocket = class {
    constructor() { socket = this; }
    close() {}
  };
  t.after(() => { globalThis.WebSocket = originalSocket; });
  await config.get("pulsegate:watch")(event, proposalId);
  socket.onmessage({ data: JSON.stringify({ type: "cf_agent_state", state: { status: "approved", token: "private-receipt" } }) });
  assert.deepEqual(messages.at(-1), ["pulsegate:status", proposalId, "approved"]);
  await config.get("pulsegate:watch")(event, null);
  const open = id => config.get("pulsegate:openApproval")(event, id);
  for (const invalid of [foreign.id, wrongPath.id, "invalid"]) await assert.rejects(open(invalid));
  await open(proposalId);
  assert.equal(openExternal.mock.callCount(), 1);
  assert.equal(openExternal.mock.calls[0].arguments[0], approvalUrl);
  assert.equal(JSON.stringify(messages).includes(agentKey), false);
  assert.equal(JSON.stringify(messages).includes("private-receipt"), false);
  t.after(() => win.emit("closed"));
  assert.equal(messages[0].realAvailable, true);
  const port = Object.assign(new EventEmitter(), { postMessage: msg => messages.push(msg) });
  ipcMain.emit("smartspectra:attach", { sender: contents, senderFrame: contents.mainFrame, ports: [port] });
  port.emit("message", { data: { kind: "configure", options: {} } });
  port.emit("message", { data: { kind: "start" } });
  assert.equal(nativeOptions.apiKey === sentinel, true);
  assert.equal(nativeOptions.enableTelemetry, false);
  assert.equal(JSON.stringify(messages).includes(sentinel), false);
  t.mock.timers.tick(44_999);
  assert.equal(win.destroy.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(win.destroy.mock.callCount(), 1);
});

test("camera permission granted after teardown releases tracks without starting SDK", async t => {
  let grant;
  const release = t.mock.fn();
  const start = t.mock.fn();
  const destroy = t.mock.fn();
  const window = {};
  const fake = {
    SmartSpectraSDK: class { on() {} start = start; destroy = destroy; },
    MetricType: { PULSE_RATE: 15, BREATHING_RATE: 2 },
  };
  vm.runInNewContext(readFileSync(require.resolve("../dist/smartspectra.js"), "utf8"), {
    window, exports: {}, require: name => name.endsWith("/renderer") ? fake : {},
    navigator: { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = resolve; }) } },
  });
  const signal = window.createRealSignal();
  const pending = signal.start(() => {}, () => {});
  signal.stop();
  grant({ getTracks: () => [{ stop: release }] });
  await pending;
  assert.equal(release.mock.callCount(), 1);
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(start.mock.callCount(), 0);
});

test("verified destroys the SDK and stops its input track before preview detach", async t => {
  const track = { getSettings: () => ({width: 640, height: 480}), stop: t.mock.fn() };
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  const events = new EventEmitter();
  const sdk = {
    on: events.on.bind(events), useMediaStream: t.mock.fn(), start: t.mock.fn(), destroy: t.mock.fn(), requestInsight: t.mock.fn(),
  };
  const window = {};
  vm.runInNewContext(readFileSync(require.resolve("../dist/smartspectra.js"), "utf8"), {
    window, exports: {}, navigator: { mediaDevices: { getUserMedia: async () => stream } },
    require: name => {
      if (name.endsWith("/renderer")) return { SmartSpectraSDK: function SmartSpectraSDK(options) { assert.equal(options.enableTelemetry, false); assert.deepEqual([...options.requestedMetrics], [15, 11, 12]); return sdk; },
        MetricType: { PULSE_RATE: 15, FACE_LANDMARKS: 11, ARTERIAL_PRESSURE_TRACE: 16, BLINKING: 12 }, ValidationCode: { kOk: 0 } };
      if (name.endsWith("/messages")) return { decodeMetrics: packet => packet };
      return {};
    },
  });
  const { ui, realStart } = renderer(t, window.createRealSignal());
  await realStart();
  const video = { play: async () => {} };
  preview(ui, 30, video);
  events.emit("validationStatus", 0);
  sdkPreflight(t, events);
  continuousPulse(t, s => events.emit("metrics", metrics(s)));
  assert.equal(ui.snapshot().phase, "verified");
  assert.equal(track.stop.mock.callCount(), 1);
  assert.equal(sdk.destroy.mock.callCount(), 1);
  assert.equal(sdk.requestInsight.mock.callCount(), 0);
  assert.equal(video.srcObject, stream);
  const verified = ui.snapshot();
  events.emit("metrics", new Uint8Array());
  assert.equal(ui.snapshot(), verified);
  ui.answer(response(false));
  assert.equal(video.srcObject, null);
  for (const method of [sdk.start, sdk.useMediaStream, sdk.destroy]) assert.equal(method.mock.callCount(), 1);
});

test("self-tuning notes appear once per change with the auto prefix", async t => {
  const signal = { start: t.mock.fn(), stop() {} };
  const { ui, realStart } = renderer(t, signal);
  await realStart();
  const emit = signal.start.mock.calls[0].arguments[0];
  for (const note of ["Raising gain", "Raising gain", "Holding gain"]) emit({ ...sample(null), note });
  assert.deepEqual(ui.snapshot().log.filter(line => line.includes("auto: ")), [
    "0.0s  auto: Holding gain", "0.0s  auto: Raising gain",
  ]);
  ui.close();
});

test("stopping a real check cancels the latest video frame callback", async t => {
  const stream = { getVideoTracks: () => [] };
  const { ui, realStart } = renderer(t, { start: (_, __, opened) => opened(stream), stop() {} });
  await realStart();
  let handle = 0;
  const video = {
    play: async () => {},
    requestVideoFrameCallback: t.mock.fn(() => ++handle),
    cancelVideoFrameCallback: t.mock.fn(),
  };
  const detach = ui.attachPreview(video, stream);
  video.requestVideoFrameCallback.mock.calls[0].arguments[0](performance.now() + 1010);
  assert.equal(handle, 2);
  ui.close();
  assert.deepEqual(video.cancelVideoFrameCallback.mock.calls.map(call => call.arguments), [[2]]);
  assert.equal(video.srcObject, null);
  detach();
  assert.equal(video.cancelVideoFrameCallback.mock.callCount(), 1);
});

test("mock start clears the previous real check's diagnostics", async t => {
  const { ui, realStart } = renderer(t, { start(emit, _, opened) {
    opened({ getVideoTracks: () => [{ getSettings: () => ({ width: 640, height: 480 }) }] });
    emit({ ...sample(71), status: "kRunning", validationCode: 0, landmarks: [[10, 20]] });
  }, stop() {} });
  await realStart();
  assert.equal(ui.snapshot().status, "kRunning");
  ui.answer(response(false));
  ui.start();
  await ui.continueCheck();
  const s = ui.snapshot();
  assert.equal(s.wasReal, false);
  assert.equal(s.stream, null);
  assert.equal(s.status, "");
  assert.equal(s.code, null);
  assert.equal(s.stableAt, null);
  assert.equal(s.lastData, null);
  assert.equal(s.landmarks, undefined);
  assert.equal(s.resolution, "");
  assert.deepEqual(s.log, ["0.0s  Mock check started"]);
  ui.close();
});

test("recording appends chunks in order and continues after a rejected chunk", async t => {
  const { recordStream } = require("../dist/ui/recording.js");
  const recordings = [];
  const writes = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  class Recorder {
    constructor() { recordings.push(this); }
    start(slice) { this.slice = slice; this.state = "recording"; }
    emit(value) { this.ondataavailable({ data: new Blob([value]) }); }
    stop() { this.state = "inactive"; this.emit("final"); }
  }
  const globals = {
    MediaRecorder: Recorder,
    document: { createElement: tag => tag === "video" ? { play: async () => {} } : { getContext: () => null } },
    window: { pulsegate: { async saveRecording(id, name, bytes) {
      const data = new TextDecoder().decode(bytes);
      writes.push({ id, name, data });
      if (data === "first") await pending;
      if (data === "rejected") throw Error("disk write failed");
    } } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    globalThis[key] = value;
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const { ui, realStart } = renderer(t, {
    start(emit, _, opened) {
      opened({ getVideoTracks: () => [] });
      emit({ ...sample(73), trace: [99], arterialPressureTrace: [99] });
    }, stop() {},
  }, recordStream);
  ui.configure({ realAvailable: true, record: true });
  await realStart();
  const first = recordings[0];
  assert.equal(first.slice, 1000);
  for (const data of ["first", "rejected", "third"]) first.emit(data);
  await flush();
  assert.deepEqual(writes.map(w => w.data), ["first"]);
  ui.close();
  assert.equal(first.state, "inactive");
  assert.equal(writes[1].name, "log.json");
  const id = writes[0].id;
  assert.equal(JSON.parse(writes[1].data).id, id);
  assert.deepEqual(JSON.parse(writes[1].data).samples, [{ t: 0, code: 0, liveSignal: true }]);
  await realStart();
  recordings[1].emit("new session");
  await flush();
  assert.equal(writes[2].data, "new session");
  assert.notEqual(writes[2].id, id);
  release();
  await flush();
  assert.deepEqual(writes.filter(w => w.id === id && w.name === "video.webm").map(w => w.data),
    ["first", "rejected", "third", "final"]);
  ui.close();
  await flush();
});

// Provide one second of distinct SDK captures before countdown calibration.
function sdkPreflight(t, events) {
  t.mock.timers.tick(1000);
  events.emit("metrics", { face: { landmarks: Array.from({ length: 26 }, (_, i) => ({
    timestamp: i * 40000, value: [{ x: 1, y: 1 }],
  })) } });
}

function metrics(s) {
  return { cardio: { pulseRate: s.pulseBpm ? [{ value: s.pulseBpm, timestamp: s.ts * 1000 }] : [] },
    face: { blinking: s.blinking, landmarks: [{ timestamp: Date.now() * 1000, value: s.landmarks.map(([x, y]) => ({ x, y })) }] } };
}

function cameraSession(t, { saved, useStream, track = {} } = {}) {
  const events = new EventEmitter();
  const calls = [];
  const physical = { getSettings: () => ({}), stop: () => calls.push("camera.stop"), ...track };
  const stream = { getTracks: () => [physical], getVideoTracks: () => [physical] };
  const canvas = { stream, holdCrop() {}, update() {}, setGain() {}, setCode() {}, stop: () => calls.push("canvas.stop") };
  let grant;
  const sdk = { on: events.on.bind(events), start: () => calls.push("start"), destroy: () => calls.push("destroy"),
    useMediaStream() { calls.push("useMediaStream"); useStream?.(); } };
  const modules = {
    "@smartspectra/node-sdk/renderer": { SmartSpectraSDK: function SmartSpectraSDK() { return sdk; },
      MetricType: { BLINKING: 12 }, ValidationCode: { kOk: 0, kNoFaceFound: 1 } },
    "@smartspectra/node-sdk/messages": { decodeMetrics: packet => packet },
    "./adaptive": { ...require("../dist/adaptive"), loadTuning: () => saved ?? { gain: 1, minFps: 0 } },
    "./autoframe": { createAutoFrame: () => canvas },
  };
  const window = {};
  vm.runInNewContext(readFileSync(require.resolve("../dist/smartspectra.js"), "utf8"), {
    window, exports: {}, require: name => modules[name],
    navigator: { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = resolve; }) } },
  });
  const { ui, realStart } = renderer(t, window.createRealSignal());
  const pending = realStart();
  const open = async () => {
    grant(stream);
    await pending;
    if (ui.snapshot().stream) preview(ui);
  };
  let pulseTs = 0;
  const pulse = timestamp => {
    if (timestamp === undefined) pulseTs += 300_000;
    events.emit("metrics", { cardio: { pulseRate: [{ value: 72, timestamp: timestamp ?? pulseTs }] } });
  };
  const code = value => events.emit("validationStatus", value);
  return { calls, events, open, pulse, code, ui };
}

test("one pulse followed by validation and status for three seconds cannot verify", async t => {
  const s = cameraSession(t);
  await s.open();
  s.code(0);
  sdkPreflight(t, s.events);
  continuousPulse(t, sample => s.events.emit("metrics", metrics(sample)), null);
  assert.equal(s.ui.snapshot().completed.length, 3);
  s.pulse();
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(300);
    s.code(0);
    s.events.emit("processingStatus", 0);
    s.events.emit("metrics", {});
  }
  assert.equal(s.ui.snapshot().phase, "waiting");
  s.ui.close();
});

test("the same pulse measurement repeated in later packets cannot verify", async t => {
  const s = cameraSession(t);
  await s.open();
  s.code(0);
  sdkPreflight(t, s.events);
  continuousPulse(t, sample => s.events.emit("metrics", metrics(sample)), null);
  assert.equal(s.ui.snapshot().completed.length, 3);
  s.pulse(1_000_000);
  for (let i = 0; i < 10; i++) { t.mock.timers.tick(300); s.code(0); s.pulse(1_000_000); }
  assert.equal(s.ui.snapshot().phase, "waiting");
  s.ui.close();
});

test("a pulse measurement without a timestamp is not counted as fresh", async t => {
  const s = cameraSession(t);
  await s.open();
  s.code(0);
  sdkPreflight(t, s.events);
  continuousPulse(t, sample => s.events.emit("metrics", metrics(sample)), null);
  assert.equal(s.ui.snapshot().completed.length, 3);
  for (let i = 0; i < 10; i++) { s.events.emit("metrics", { cardio: { pulseRate: [{ value: 72 }] } }); t.mock.timers.tick(300); s.code(0); }
  assert.equal(s.ui.snapshot().phase, "waiting");
  s.ui.close();
});

test("losing the face restarts the two seconds of fresh pulse", async t => {
  const s = cameraSession(t);
  await s.open();
  s.code(0);
  sdkPreflight(t, s.events);
  continuousPulse(t, sample => s.events.emit("metrics", metrics(sample)), null);
  assert.equal(s.ui.snapshot().completed.length, 3);
  s.pulse();
  for (let i = 0; i < 5; i++) { t.mock.timers.tick(300); s.pulse(); }
  s.code(1);
  t.mock.timers.tick(500);
  s.pulse();
  s.code(0);
  s.pulse();
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(300); s.pulse(); }
  assert.equal(s.ui.snapshot().phase, "waiting");
  t.mock.timers.tick(300);
  s.pulse();
  assert.equal(s.ui.snapshot().phase, "verified");
  s.ui.close();
});

test("two seconds without pulse resets the lock despite good validation", async t => {
  const s = cameraSession(t);
  await s.open();
  s.code(0);
  sdkPreflight(t, s.events);
  continuousPulse(t, sample => s.events.emit("metrics", metrics(sample)), null);
  assert.equal(s.ui.snapshot().completed.length, 3);
  s.pulse();
  t.mock.timers.tick(1000);
  s.pulse();
  t.mock.timers.tick(2000);
  assert.equal(s.ui.snapshot().phase, "waiting");
  s.pulse();
  assert.equal(s.ui.snapshot().phase, "waiting");
  s.ui.close();
});

test("saved settings after an overdue grant tear down before preview or SDK startup", async t => {
  const s = cameraSession(t, { saved: { gain: 1.2, minFps: 24 } });
  // The grant runs after the deadline but before the timeout callback has a turn.
  t.mock.timers.setTime(Date.now() + 15001);
  await s.open();
  assert.equal(s.ui.snapshot().phase, "idle");
  assert.deepEqual(s.calls, ["canvas.stop", "camera.stop", "destroy"]);
  assert.ok(!s.ui.snapshot().log.some(entry => entry.includes("Camera opened")));
});

test("synchronous teardown in useMediaStream prevents SDK start", async t => {
  const s = cameraSession(t, { useStream: () => s.ui.close() });
  await s.open();
  assert.deepEqual(s.calls, ["useMediaStream", "canvas.stop", "camera.stop", "destroy"]);
});

for (const fpsFirst of [false, true]) {
  test(`physical camera merges the fps floor and manual modes (fps first: ${fpsFirst})`, async t => {
    const applied = [];
    const track = {
      applyConstraints: async set => { applied.push(structuredClone(set)); },
      getCapabilities: () => ({ exposureMode: ["manual"], whiteBalanceMode: ["manual"] }),
    };
    const s = cameraSession(t, { saved: fpsFirst ? { gain: 1, minFps: 24 } : undefined, track });
    await s.open();
    s.code(0);
    if (!fpsFirst) {
      s.code(11);
      t.mock.timers.tick(1500);
      s.code(11);
    }
    await new Promise(resolve => setImmediate(resolve));
    const frameRate = { min: 24, ideal: 30 };
    const advanced = [{ exposureMode: "manual" }, { whiteBalanceMode: "manual" }];
    assert.deepEqual(applied, [fpsFirst ? { frameRate } : { advanced }, { advanced, frameRate }]);
    s.ui.close();
  });
}

function videoDirectory(t) {
  const fs = require("node:fs");
  const path = require("node:path");
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "pulsegate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = fs.realpathSync(fs.mkdirSync(path.join(root, "session"), { recursive: true }));
  const write = require("../dist/videoWriter").createVideoWriter(0);
  return { fs, root, dir, file: path.join(dir, "video.webm"), write: data => write(dir, Buffer.from(data)) };
}

test("video chunks use exclusive creation then append without recreating a missing file", t => {
  const { fs, file, write } = videoDirectory(t);
  fs.writeFileSync(file, "existing");
  assert.throws(() => write("first"), { code: "EEXIST" });
  assert.equal(fs.readFileSync(file, "utf8"), "existing");
  fs.unlinkSync(file);
  write("first");
  write("second");
  assert.equal(fs.readFileSync(file, "utf8"), "firstsecond");
  fs.unlinkSync(file);
  assert.throws(() => write("third"), { code: "ENOENT" });
});

test("video append without O_NOFOLLOW refuses a substituted symlink", t => {
  const { fs, root, file, write } = videoDirectory(t);
  write("first");
  fs.unlinkSync(file);
  const outside = require("node:path").join(root, "outside");
  fs.writeFileSync(outside, "original");
  try { fs.symlinkSync(outside, file, "file"); } catch (err) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(err.code)) return t.skip(err.code);
    throw err;
  }
  write("second");
  assert.equal(fs.readFileSync(outside, "utf8"), "original");
});

test("unsolicited pressure data cannot supply the signal or reach the display", async t => {
  const s = cameraSession(t);
  await s.open();
  s.code(0);
  const packet = { cardio: { arterialPressureTrace: [
    { timestamp: 100000, value: -.2 }, { timestamp: 133333, value: .4 },
  ] } };
  s.events.emit("metrics", packet);
  s.events.emit("metrics", packet);
  assert.equal(s.ui.snapshot().wave, undefined);
  assert.equal(s.ui.snapshot().stableAt, null);
  s.ui.close();
});

test("SDK packets with a held closure and reopening pass with attention ok", async t => {
  const s = cameraSession(t);
  await s.open();
  t.after(s.ui.close);
  s.code(0);
  sdkPreflight(t, s.events);
  const batch = metrics({ ...sample(null), landmarks: mesh() });
  const points = batch.face.landmarks[0].value;
  batch.face.landmarks = Array.from({ length: 10 }, (_, i) => ({ timestamp: 1001000 + i * 33000, value: points }));
  s.events.emit("metrics", batch);
  for (const n of [3, 2, 1]) {
    assert.equal(s.ui.snapshot().countdown, n);
    assert.equal(s.ui.snapshot().challenge, null);
    t.mock.timers.tick(1000);
  }
  for (let ms = 0; ms <= 6960; ms += 40) {
    if (ms) t.mock.timers.tick(40);
    const packet = metrics({ ...actionFrame(ms, 72),
      blinking: [{ timestamp: { toString: () => String(Date.now() * 1000) }, stable: true,
        detected: ms >= 1320 && ms < 2640 }] });
    packet.face.landmarks[0].timestamp = (ms + 1340) * 1000;
    s.events.emit("metrics", packet);
    if (ms === 2320) assert.equal(s.ui.snapshot().openEyes, true);
    if (ms === 2640) assert.equal(s.ui.snapshot().challenge, "turn");
    if (ms === 4480) assert.equal(s.ui.snapshot().returning, true);
  }
  assert.equal(s.ui.snapshot().attention, "ok");
  assert.equal(s.ui.snapshot().phase, "verified");
});

test("repeated SDK landmarks and status events cannot form a baseline", async t => {
  const s = cameraSession(t);
  await s.open();
  t.after(s.ui.close);
  s.code(0);
  sdkPreflight(t, s.events);
  const packet = metrics({ ...sample(null), landmarks: mesh() });
  packet.face.landmarks[0].timestamp = 1040000;
  for (let i = 0; i < 30; i++) {
    s.events.emit("metrics", packet);
    s.code(0);
    t.mock.timers.tick(100);
  }
  assert.equal(s.ui.snapshot().challenge, "close-eyes");
  // A single new capture cannot calibrate, even with a healthy frame rate.
  packet.face.landmarks[0].timestamp += 33000;
  s.events.emit("metrics", packet);
  t.mock.timers.tick(3000);
  assert.equal(s.ui.snapshot().challenge, "turn");
  assert.equal(s.ui.snapshot().fallback, true);
});

test("batched captures can earn a cue but cannot reopen before it sounds", async t => {
  const s = cameraSession(t);
  await s.open();
  t.after(s.ui.close);
  s.code(0);
  function batch(n, start, aperture) {
    const landmarks = Array.from({ length: n }, (_, i) => ({
      timestamp: (start + i * 40) * 1000,
      value: mesh(aperture(i)).map(([x,y]) => ({ x, y })),
    }));
    s.events.emit("metrics", { face: { landmarks } });
  }
  sdkPreflight(t, s.events);
  batch(75, 1040, () => 1);
  t.mock.timers.tick(3000);
  batch(26, 4040, () => 1);
  batch(25, 5080, i => i < 6 ? 1 : .3);
  assert.equal(s.ui.snapshot().openEyes, false);
  batch(12, 6080, () => .3);
  assert.equal(s.ui.snapshot().openEyes, true);
  assert.equal(s.ui.snapshot().completed.length, 0);
  t.mock.timers.tick(150);
  batch(8, 6560, i => i < 7 ? .3 : 1);
  assert.equal(s.ui.snapshot().completed[0].action, "close-eyes");
});
