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

const { Controller, request } = require("../dist/ui/controller.js");
const response = approved => ({ id: request.approval.id, approved });
const sample = pulseBpm => ({ pulseBpm, breathRate: null, ts: Date.now(), validation: "pending", waveform: 0 });

function renderer(t, signal, record) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100 });
  const mock = { start: t.mock.fn(), stop: t.mock.fn() };
  const ui = new Controller({ mock, real: () => signal, record });
  ui.configure({ realAvailable: true });
  return { mock, ui, realStart() { ui.selectReal(true); return ui.start(); } };
}

test("mock is the default even when real is available", async t => {
  const start = t.mock.fn();
  const { ui, mock } = renderer(t, { start });
  await ui.start();
  assert.equal(start.mock.callCount(), 0);
  assert.equal(mock.start.mock.callCount(), 1);
  assert.equal(ui.snapshot().real, false);
  ui.close();
});

test("approval requires a pulse lock of more than two seconds", async t => {
  const { ui, mock } = renderer(t, {});
  await ui.start();
  const emit = mock.start.mock.calls[0].arguments[0];
  emit(sample(72));
  t.mock.timers.tick(2000);
  emit(sample(72));
  ui.answer(response(true));
  assert.equal(ui.snapshot().phase, "waiting");
  t.mock.timers.tick(1);
  emit(sample(72));
  assert.equal(ui.snapshot().phase, "challenge");
  ui.answer(response(true));
  assert.equal(ui.snapshot().phase, "approved");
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

test("30 second cap stops even a pending SDK start", async t => {
  let complete;
  const stop = t.mock.fn();
  const { ui, realStart } = renderer(t, { start: () => new Promise(resolve => { complete = resolve; }), stop });
  const pending = realStart();
  t.mock.timers.tick(29_999);
  assert.equal(stop.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(stop.mock.callCount(), 1);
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
  assert.equal(ui.snapshot().pulse, null);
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
        emit(sample(72));
        t.mock.timers.tick(2001);
        emit(sample(72));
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

test("main config and renderer-bound messages exclude the credential", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sentinel = randomUUID();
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
  const electron = { app: { whenReady: () => Promise.resolve(), on() {} },
    BrowserWindow: class { constructor() { return win; } }, ipcMain };
  let nativeOptions;
  const binding = { bindSmartSpectraIpc() {
    ipcMain.on("smartspectra:attach", ({ ports: [port] }) => {
      port.on("message", ({ data }) => {
        if (data.kind === "configure") nativeOptions = data.options;
        if (data.kind === "start") port.postMessage({ kind: "ack", ok: true });
      });
    });
  } };
  const modules = { electron, "./measurement": measurement, "@smartspectra/node-sdk/main": binding,
    "node:fs": { readFileSync() { throw Error(); } } };
  vm.runInNewContext(readFileSync(require.resolve("../dist/main.js"), "utf8"), {
    require: name => modules[name] ?? require(name), exports: {}, __dirname,
    process: { env: { SMARTSPECTRA_API_KEY: sentinel } },
  });
  await new Promise(resolve => setImmediate(resolve));
  for (const fn of config.values()) messages.push(await fn());
  assert.equal(messages[0].realAvailable, true);
  const port = Object.assign(new EventEmitter(), { postMessage: msg => messages.push(msg) });
  ipcMain.emit("smartspectra:attach", { sender: contents, senderFrame: contents.mainFrame, ports: [port] });
  port.emit("message", { data: { kind: "configure", options: {} } });
  port.emit("message", { data: { kind: "start" } });
  assert.equal(nativeOptions.apiKey === sentinel, true);
  assert.equal(nativeOptions.enableTelemetry, false);
  assert.equal(JSON.stringify(messages).includes(sentinel), false);
  t.mock.timers.tick(30_000);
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
  await ui.start();
  const s = ui.snapshot();
  assert.equal(s.wasReal, false);
  assert.equal(s.stream, null);
  assert.equal(s.status, "");
  assert.equal(s.code, null);
  assert.equal(s.pulse, null);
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
    start: (_, __, opened) => opened({ getVideoTracks: () => [] }), stop() {},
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
