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
