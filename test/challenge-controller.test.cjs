const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Controller } = require("../dist/ui/controller");

async function setup(t, supportsBlinking = true) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  let emit;
  const real = () => ({ supportsBlinking, start(callback) { emit = callback; }, stop() {} });
  const ui = new Controller({ mock: { stop() {} }, real, rng: () => .5 }); // left then blink
  ui.configure({ realAvailable: true });
  ui.selectReal(true);
  ui.start();
  await ui.continueCheck();
  t.after(ui.close);
  function frame(ms, { bpm = 72, code = 0, x = .5, detected = false } = {}) {
    t.mock.timers.tick(ms);
    emit({ pulseBpm: bpm, freshPulse: bpm !== null, breathRate: null, waveform: 0, validationCode: code,
      landmarks: [[x, .4]], blinking: [{ detected, timestamp: Date.now() * 1000 }] });
  }
  return { ui, frame };
}

test("pulse alone cannot verify while challenges are pending", async t => {
  const { ui, frame } = await setup(t);
  frame(0); frame(1000); frame(1000);
  assert.equal(ui.snapshot().phase, "waiting");
  frame(10, { x: .57 }); frame(10);
  frame(10); frame(10, { detected: true }); frame(10); frame(250, { detected: true });
  assert.equal(ui.snapshot().phase, "verified");
});

test("completed challenges wait for two seconds of fresh pulse", async t => {
  const { ui, frame } = await setup(t);
  const empty = { bpm: null };
  frame(0, empty); frame(50, { ...empty, x: .57 }); frame(50, empty);
  frame(10, empty); frame(10, { ...empty, detected: true }); frame(10, empty); frame(250, { ...empty, detected: true });
  assert.equal(ui.snapshot().completed.length, 2);
  assert.equal(ui.snapshot().phase, "waiting");
  frame(10); frame(1000); frame(1000);
  assert.equal(ui.snapshot().phase, "verified");
});

test("a silent step gets one different retry then the challenge failure message", async t => {
  const { ui, frame } = await setup(t);
  frame(0);
  const first = ui.snapshot().challenge;
  t.mock.timers.tick(8000);
  assert.notEqual(ui.snapshot().challenge, first);
  assert.equal(ui.snapshot().retry, true);
  t.mock.timers.tick(8000);
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(ui.snapshot().notice, "Challenge not completed. Start a new check.");
});

for (const [code, gap, preserved] of [[3, 500, true], [17, 1500, true], [3, 1501, false], [1, 500, false]]) {
  test(`turn code ${code} for ${gap} ms ${preserved ? "preserves" : "resets"} the pulse lock`, async t => {
    const { ui, frame } = await setup(t);
    frame(0); frame(1000); frame(0, { code });
    frame(gap, { x: .58 }); frame(100);
    frame(100); frame(100, { detected: true }); frame(100); frame(250, { detected: true });
    assert.equal(ui.snapshot().completed.length, 2);
    assert.equal(ui.snapshot().phase, preserved ? "verified" : "waiting");
  });
}

test("missing blink metric prompts opposite turns and logs the fallback", async t => {
  const { ui, frame } = await setup(t, false);
  frame(0);
  assert.match(ui.snapshot().log.join("\n"), /auto: SDK blinking unavailable/);
  const first = ui.snapshot().challenge;
  frame(50, { x: first === "turn-left" ? .58 : .42 }); frame(50);
  assert.equal(ui.snapshot().challenge, first === "turn-left" ? "turn-right" : "turn-left");
});

test("a completed first step gives the second step its own retry", async t => {
  const { ui, frame } = await setup(t);
  frame(0);
  t.mock.timers.tick(8000);
  assert.equal(ui.snapshot().challenge, "blink-twice");
  frame(10); frame(10, { detected: true }); frame(10); frame(250, { detected: true });
  const second = ui.snapshot().challenge;
  assert.equal(ui.snapshot().retry, false);
  t.mock.timers.tick(8000);
  assert.notEqual(ui.snapshot().challenge, second);
  assert.equal(ui.snapshot().completed.length, 1);
  assert.equal(ui.snapshot().retry, true);
});

const { MockSignal } = require("../dist/mockSignal");

function simulated(t, transform) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  const signal = new MockSignal();
  const ui = new Controller({ mock: {
    start: emit => signal.start(sample => emit(transform({ ...sample, landmarks: [[.5, .4]] }))),
    stop: () => signal.stop(),
  } });
  t.after(ui.close);
  return ui;
}

test("photo with face and no pulse never completes even with both mock steps", async t => {
  const ui = simulated(t, s => ({ ...s, pulseBpm: null, freshPulse: false, waveform: 0, validationCode: 0 }));
  let verified = false;
  ui.subscribe(() => { if (ui.snapshot().phase === "verified") verified = true; });
  ui.start();
  await ui.continueCheck();
  for (let i = 0; i < 320; i++) t.mock.timers.tick(100);
  assert.equal(ui.snapshot().completed.length, 2);
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(verified, false);
});

test("1.5 seconds without a face shows the attention brake and enforces a ten-second pause", async t => {
  const ui = simulated(t, s => s.ts < 11000 ? s : { ...s, landmarks: undefined, validationCode: 1 });
  ui.start();
  await ui.continueCheck();
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1500);
  const state = ui.snapshot();
  assert.equal(state.attention, "low");
  assert.equal(state.phase, "paused");
  assert.equal(state.notice, "Not now: take a second look");
  const { createElement } = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const { App } = require("../dist/ui/App");
  const html = renderToStaticMarkup(createElement(App, { controller: ui }));
  assert.match(html, /Not now: take a second look/);
  assert.match(html, /Defer/);
  assert.match(html, /Re-check/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, ""), /stress|fatigue|tired|health|heart|medical|diagnos/i);
  t.mock.timers.tick(state.retryAt - Date.now() - 1);
  ui.start();
  await ui.continueCheck();
  assert.equal(ui.snapshot().phase, "paused");
  t.mock.timers.tick(1);
  ui.start();
  await ui.continueCheck();
  assert.equal(ui.snapshot().phase, "waiting");
});

test("2999 ms review pauses before camera or nonce and mock cannot attest", async t => {
  const ui = simulated(t, s => s);
  ui.review({ id: "payment", requirePresence: true });
  t.mock.timers.tick(2999);
  ui.start();
  await ui.continueCheck();
  assert.equal(ui.snapshot().attention, "low");
  t.mock.timers.tick(10000);
  ui.start();
  await ui.continueCheck();
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(ui.snapshot().error, true);
});

test("real check waits for acceptance and sends only completed steps and presence fields", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  const id = crypto.randomUUID(), nonce = crypto.randomUUID();
  let emit, resolve, sent;
  const ui = new Controller({ rng: () => 0, mock: new MockSignal(),
    real: () => ({ start(callback) { emit = callback; }, stop() {} }),
    presence: {
      async startPresence(value) { assert.equal(value, id); return { nonce }; },
      finishPresence(value) { sent = value; return new Promise(done => { resolve = done; }); },
    },
  });
  t.after(ui.close);
  ui.configure({ realAvailable: true });
  ui.review({ id, requirePresence: true });
  ui.selectReal(true);
  t.mock.timers.tick(3000);
  ui.start();
  await ui.continueCheck();
  for (let i = 0; i < 8; i++) {
    if (i) t.mock.timers.tick(300);
    emit({ pulseBpm: 72, freshPulse: true, breathRate: null, waveform: .3, validationCode: 0,
      landmarks: [[i === 5 ? .6 : .5, .4]], blinking: [{ timestamp: Date.now() * 1000, detected: i === 2 || i === 4 }] });
  }
  assert.equal(ui.snapshot().phase, "submitting");
  assert.deepEqual(sent, { id, nonce, result: { method: "smartspectra", attention: "ok", completedAt: 15100,
    liveSignal: true, challenge: [{ action: "blink-twice", duration: 1200 }, { action: "turn-left", duration: 600 }] } });
  resolve({ expiresAt: Date.now() + 45000 });
  await Promise.resolve();
  assert.equal(ui.snapshot().phase, "verified");
  assert.equal(ui.snapshot().remaining, 45000);
});

test("sustained blink detection across most of the check pauses at step timeout", async t => {
  const { ui, frame } = await setup(t);
  for (let i = 0; i < 16; i++) frame(i ? 500 : 0, { detected: true });
  t.mock.timers.tick(500);
  assert.equal(ui.snapshot().phase, "paused");
  assert.equal(ui.snapshot().attention, "low");
});

test("consent gates getUserMedia and nonce on every check and Cancel keeps the request pending", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  const window = {};
  const events = new (require("node:events").EventEmitter)();
  const getUserMedia = t.mock.fn(async () => ({ getVideoTracks: () => [], getTracks: () => [] }));
  require("node:vm").runInNewContext(require("node:fs").readFileSync(require.resolve("../dist/smartspectra"), "utf8"), {
    window, exports: {}, navigator: { mediaDevices: { getUserMedia } },
    require: name => name.endsWith("/renderer") ? {
      MetricType: {}, SmartSpectraSDK: class {
        on = events.on.bind(events);
        useMediaStream() {}
        start() {}
        destroy() { events.removeAllListeners(); }
      },
    } : {},
  });
  const id = crypto.randomUUID();
  const startPresence = t.mock.fn(async () => ({ nonce: crypto.randomUUID() }));
  const finishPresence = t.mock.fn(async () => ({}));
  const ui = new Controller({ mock: new MockSignal(), real: window.createRealSignal, presence: { startPresence, finishPresence } });
  t.after(ui.close);
  ui.configure({ realAvailable: true });
  ui.review({ id, requirePresence: true });
  ui.selectReal(true);
  t.mock.timers.tick(3000);
  function consent(count) {
    ui.start();
    assert.equal(getUserMedia.mock.callCount(), count);
    assert.equal(startPresence.mock.callCount(), count);
    assert.equal(ui.snapshot().phase, "consent");
    const html = require("react-dom/server").renderToStaticMarkup(require("react").createElement(
      require("../dist/ui/App").App, { controller: ui }));
    assert.match(html, /Continue/);
    assert.match(html, /Cancel/);
    const copy = html.match(/id="consent-text">([^<]+)/)[1];
    assert.match(copy, /live presence signal/);
    assert.ok(require("node:fs").readFileSync("staging/assets/app.js", "utf8").includes(copy));
  }
  consent(0);
  ui.close();
  await ui.continueCheck();
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(finishPresence.mock.callCount(), 0);
  consent(0);
  await ui.continueCheck();
  assert.equal(startPresence.mock.calls[0].arguments[0], id);
  assert.equal(getUserMedia.mock.callCount(), 1);
  events.emit("validationStatus", 1);
  t.mock.timers.tick(1001);
  assert.equal(ui.snapshot().phase, "paused");
  const low = finishPresence.mock.calls[0].arguments[0];
  assert.equal(low.result.attention, "low");
  assert.equal(low.result.liveSignal, false);
  assert.equal(low.nonce, (await startPresence.mock.calls[0].result).nonce);
  t.mock.timers.tick(10000);
  consent(1);
  await ui.continueCheck();
  assert.equal(getUserMedia.mock.callCount(), 2);
  ui.close();
  assert.equal(finishPresence.mock.calls[1].arguments[0].result.attention, "low");
  ui.selectReal(true);
  consent(2);
  const pending = ui.continueCheck();
  ui.close();
  await pending;
  assert.equal(getUserMedia.mock.callCount(), 2);
  assert.equal(finishPresence.mock.calls[2].arguments[0].nonce, (await startPresence.mock.calls[2].result).nonce);
});

test("companion and browser UI avoid forbidden wording", () => {
  const forbidden = /\bbpm\b|heart|health|stress|fatigue|tired|medical|diagnos|breathing|pulse\s+(confirmed|verified)/i;
  for (const path of ["src/ui/App.tsx", "src/ui/Camera.tsx", "src/ui/Confirmation.tsx",
    "src/ui/StagingConfirmation.tsx", "src/ui/controller.ts", "staging/assets/app.js"]) {
    const source = require("node:fs").readFileSync(path, "utf8");
    assert.equal(source.match(forbidden)?.[0], undefined, path);
  }
});
