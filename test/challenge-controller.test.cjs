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
  await ui.start();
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
  await ui.start();
  for (let i = 0; i < 320; i++) t.mock.timers.tick(100);
  assert.equal(ui.snapshot().completed.length, 2);
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(verified, false);
});

test("1.5 seconds without a face shows the attention brake and enforces a ten-second pause", async t => {
  const ui = simulated(t, s => s.ts < 11000 ? s : { ...s, landmarks: undefined, validationCode: 1 });
  await ui.start();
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
  await ui.start();
  assert.equal(ui.snapshot().phase, "paused");
  t.mock.timers.tick(1);
  await ui.start();
  assert.equal(ui.snapshot().phase, "waiting");
});

test("2999 ms review pauses before camera or nonce and mock cannot attest", async t => {
  const ui = simulated(t, s => s);
  ui.review({ id: "payment", requirePresence: true });
  t.mock.timers.tick(2999);
  await ui.start();
  assert.equal(ui.snapshot().attention, "low");
  t.mock.timers.tick(10000);
  await ui.start();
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
  await ui.start();
  for (let i = 0; i < 8; i++) {
    if (i) t.mock.timers.tick(300);
    emit({ pulseBpm: 72, freshPulse: true, breathRate: null, waveform: .3, validationCode: 0,
      landmarks: [[i === 5 ? .6 : .5, .4]], blinking: [{ timestamp: Date.now() * 1000, detected: i === 2 || i === 4 }] });
  }
  assert.equal(ui.snapshot().phase, "submitting");
  assert.deepEqual(sent, { id, nonce, result: { method: "smartspectra", attention: "ok", completedAt: 15100,
    pulseDetected: true, challenge: [{ action: "blink-twice", duration: 1200 }, { action: "turn-left", duration: 600 }] } });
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
