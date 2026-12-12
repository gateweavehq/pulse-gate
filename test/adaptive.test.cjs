const assert = require("node:assert/strict");
const { test } = require("node:test");
const { nextStep, createTuner, DEFAULT_TUNING, SETTLE_MS } = require("../dist/adaptive.js");

test("too dark raises the gain in steps up to 2.5, too bright lowers it to 0.6", () => {
  assert.equal(nextStep(5, DEFAULT_TUNING).tuning.gain, 1.2);
  assert.equal(nextStep(5, { gain: 2.5, minFps: 0 }), undefined);
  assert.equal(nextStep(6, DEFAULT_TUNING).tuning.gain, 0.8);
  assert.equal(nextStep(6, { gain: 0.6, minFps: 0 }), undefined);
});

test("low frame rate asks for 24 fps once and compensates the gain", () => {
  const step = nextStep(11, DEFAULT_TUNING);
  assert.deepEqual(step.tuning, { gain: 1.2, minFps: 24 });
  assert.equal(nextStep(11, step.tuning), undefined);
});

test("position and motion codes are left to auto-framing", () => {
  for (const code of [0, 1, 3, 7, 12, 15]) assert.equal(nextStep(code, DEFAULT_TUNING), undefined);
});

test("the tuner waits for a code to persist and spaces its steps", () => {
  let t = 0;
  const applied = [];
  const tuner = createTuner(DEFAULT_TUNING, (tuning) => applied.push(tuning.gain), () => t);
  tuner.observe(5);
  t = SETTLE_MS - 1; tuner.observe(5);
  assert.equal(applied.length, 0, "not before it settles");
  t = SETTLE_MS; tuner.observe(5);
  assert.deepEqual(applied, [1.2]);
  t = SETTLE_MS + 100; tuner.observe(5);
  assert.deepEqual(applied, [1.2], "spaced");
  t = 2 * SETTLE_MS; tuner.observe(5);
  assert.deepEqual(applied, [1.2, 1.4]);
  tuner.observe(0); t = 5 * SETTLE_MS; tuner.observe(0);
  assert.deepEqual(applied, [1.2, 1.4], "a good frame changes nothing");
});
