const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pickPlan, TurnStep } = require("../dist/liveness");

const { mesh } = require("./eye-frames.cjs");
const { eyeRatios, EyeStep } = require("../dist/liveness");

test("EAR pairs upper and lower lids in pixels and normalized frames", () => {
  const landmarks = mesh();
  assert.deepEqual(eyeRatios({ landmarks }), [1/3, 1/4]);
  const normalized = landmarks.map(([x,y]) => [x/640, y/480]);
  assert.deepEqual(eyeRatios({ landmarks: normalized, frameWidth: 640, frameHeight: 480 }), [1/3, 1/4]);
  [landmarks[158], landmarks[160]] = [landmarks[160], landmarks[158]];
  assert.equal(eyeRatios({ landmarks }), undefined);
});

test("ten distinct open frames establish independent medians and reopening requires both eyes", () => {
  const step = new EyeStep();
  for (let i = 0; i < 9; i++) step.calibrate([.3, .2], 1);
  assert.equal(step.ready, false);
  step.calibrate([.9, .8], 1);
  step.begin(800);
  assert.equal(step.ready, false);
  step.calibrate([.3,.2], 1);
  step.begin(800);
  assert.equal(step.ready, true);
  for (let i = 0; i <= 25; i++) step.observe([.16, .1], 333 + i * 33, 1);
  assert.equal(step.cued, true);
  step.observe([.25, .15], 1300, 1);
  assert.equal(step.reopened, false);
  step.observe([.25, .17], 1458, 1);
  assert.equal(step.reopened, true);
});

for (const side of ["left", "right"]) {
  for (const width of [1, 800]) {
    test(`turn ${side} requires return to baseline (${width === 1 ? "normalised" : "pixels"})`, () => {
      const sign = side === "left" ? 1 : -1;
      const frame = dx => ({ frameWidth: 800, landmarks: [[(.4 + dx) * width, .5 * width], [(.6 + dx) * width, .4 * width]] });
      const turn = new TurnStep("turn-" + side, 600, frame(0), 0);
      assert.equal(turn.observe(frame(0), 600, true), "cue");
      assert.equal(turn.observe(frame(sign * .059), 750, true), undefined);
      assert.equal(turn.observe(frame(sign * .06), 950, true), "return");
      assert.equal(turn.observe(frame(sign * .031), 1000, true), undefined);
      assert.equal(turn.observe(frame(sign * .03), 1100, true), "done");
      assert.equal(turn.reactionMs, 150);
    });
  }
}

test("three-step plans cover all ten valid sequences", () => {
  const plans = new Set();
  for (let i = 0; i < 100; i++) {
    const plan = pickPlan(() => i / 100);
    assert.equal(plan.length, 3);
    assert.ok(plan.filter(x => x === "close-eyes").length <= 1);
    assert.ok(plan[0] !== plan[1] && plan[1] !== plan[2]);
    plans.add(plan.join());
  }
  assert.equal(plans.size, 10);
});

function calibrated() {
  const step = new EyeStep();
  for (let i = 0; i < 10; i++) step.calibrate([.3, .3], 1);
  step.begin(1000);
  return step;
}

test("reopening before the tone resets the entire hold", () => {
  const step = calibrated();
  for (let ms = 0; ms <= 900; ms += 100) step.observe([.1,.1], ms, 1);
  step.observe([.3,.3], 1000, 1);
  assert.ok(step.early && !step.cued && !step.reopened);
  for (let ms = 1100; ms <= 2000; ms += 100) step.observe([.1,.1], ms, 1);
  assert.equal(step.cued, false);
  step.observe([.1,.1], 2100, 1);
  assert.equal(step.cued, true);
});

test("reopening passes only at 300 through 2500 ms after the tone", () => {
  for (const ms of [1, 299, 300, 2500, 2501]) {
    const step = calibrated();
    for (let t = 0; t <= 1000; t += 100) step.observe([.1,.1], t, 1);
    step.observe([.3,.3], 1000 + ms, 1);
    if (ms < 300) step.observe([.3,.3], 1500, 1);
    assert.equal(step.reopened, ms >= 300 && ms <= 2500);
  }
});

test("turn onset requires 150 through 2000 ms after the cue", () => {
  const frame = x => ({ landmarks: [[x,.5]] });
  for (const ms of [-100, 0, 149, 150, 2000, 2001]) {
    const turn = new TurnStep("turn-left", 1000, frame(.5), 0);
    if (ms >= 0) assert.equal(turn.observe(frame(.5), 1000, true), "cue");
    assert.equal(turn.observe(frame(.52), 1000 + ms, true), ms >= 150 && ms <= 2000 ? undefined : "invalid");
  }
});

test("three full steps and countdown fit the 45 second SDK cap", () => {
  const { COUNTDOWN_MS, STEP_MS } = require("../dist/liveness");
  const { SESSION_MS } = require("../dist/session");
  const { measurementDeadline } = require("../dist/ui/controller");
  const total = COUNTDOWN_MS + STEP_MS * pickPlan().length;
  assert.equal(SESSION_MS, 45000);
  assert.equal(measurementDeadline(0, 6000), 6000 + total);
  assert.ok(total <= SESSION_MS);
});

test("adjacent samples from ten short blinks never count as sustained closure", () => {
  const { ClosureTracker } = require("../dist/liveness");
  const tracker = new ClosureTracker();
  for (let ms = 0; ms < 5000; ms += 50) {
    tracker.observe({ timestamp: (1000 + ms) * 1000, detected: ms % 500 <= 300 });
  }
  assert.equal(tracker.low(5000), false);
});

test("only continuous runs contribute to the strict 60 percent threshold", () => {
  const { ClosureTracker } = require("../dist/liveness");
  const tracker = new ClosureTracker();
  for (const start of [1000, 2500]) {
    for (let ms = 0; ms <= 900; ms += 50) tracker.observe({ timestamp: (start + ms) * 1000, detected: true });
  }
  assert.equal(tracker.sustained, false);
  assert.equal(tracker.low(3000), false);
  assert.equal(tracker.low(2999), true);
});

test("cryptographic draws span both inclusive cue delay ranges", t => {
  const { cueDelay } = require("../dist/presencePlan");
  const values = [0, 0xffffffff, 0, 0xffffffff];
  t.mock.method(crypto, "getRandomValues", array => array.fill(values.shift()));
  assert.deepEqual([cueDelay("close-eyes"), cueDelay("close-eyes")], [800, 2000]);
  assert.deepEqual([cueDelay("turn-left"), cueDelay("turn-right")], [600, 1800]);
  assert.equal(values.length, 0);
});

test("the return from one turn must settle before a consecutive turn", () => {
  const frame = x => ({ landmarks: [[x,.5]] });
  const turn = new TurnStep("turn-left", 600, frame(.5), 0, true);
  assert.equal(turn.observe(frame(.5), 600, true), "cue");
  assert.equal(turn.observe(frame(.58), 950, true), "return");
  assert.equal(turn.observe(frame(.525), 1100, true), undefined);
  assert.equal(turn.observe(frame(.505), 1200, true), "done");
});
