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

async function renderer(t, signal) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const elements = {};
  const element = id => elements[id] ??= {
    disabled: false, checked: false,
    toggleAttribute(name, value) { this[name] = value; },
    addEventListener(event, fn) { this[event] = fn; },
    getContext: () => ({ clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} }),
  };
  const window = {
    addEventListener(event, fn) { this[event] = fn; },
    createRealSignal: () => signal,
    pulsegate: { config: async () => ({ realAvailable: true }) },
  };
  const context = vm.createContext({ window, document: { getElementById: element },
    setTimeout, clearTimeout, setInterval, clearInterval });
  for (const name of ["mockSignal", "renderer"]) {
    vm.runInContext(readFileSync(require.resolve(`../dist/${name}.js`), "utf8"), context);
  }
  await new Promise(resolve => setImmediate(resolve));
  return { element, window, realStart() {
    element("real").checked = true;
    return element("start").click();
  } };
}

test("mock is the default even when real is available", async t => {
  const start = t.mock.fn();
  const ui = await renderer(t, { start });
  await ui.element("start").click();
  assert.equal(start.mock.callCount(), 0);
  assert.match(ui.element("mode").textContent, /Mock/);
});

test("real startup failure stops SDK and returns to explicit mock mode", async t => {
  const stop = t.mock.fn();
  const ui = await renderer(t, { async start() { throw Error(); }, stop });
  await ui.realStart();
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(ui.element("real").checked, false);
  assert.match(ui.element("mode").textContent, /Mock · real measurement unavailable/);
});

test("30 second cap stops even a pending SDK start", async t => {
  let complete;
  const stop = t.mock.fn();
  const ui = await renderer(t, { start: () => new Promise(resolve => { complete = resolve; }), stop });
  const pending = ui.realStart();
  t.mock.timers.tick(29_999);
  assert.equal(stop.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(stop.mock.callCount(), 1);
  complete();
  await pending;
  assert.match(ui.element("mode").textContent, /Mock/);
});

for (const exit of ["close", "approve", "reject", "error"]) {
  test(`${exit} tears down the real check exactly once`, async t => {
    let fail;
    const stop = t.mock.fn();
    const ui = await renderer(t, { async start(_, onError) { fail = onError; }, stop });
    await ui.realStart();
    if (exit === "close") ui.window.pagehide();
    else if (exit === "error") fail();
    else ui.element(exit).click();
    assert.equal(stop.mock.callCount(), 1);
    t.mock.timers.tick(30_000);
    assert.equal(stop.mock.callCount(), 1);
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
