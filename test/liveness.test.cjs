const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pickPlan, detectTurn } = require("../dist/liveness");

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
  step.begin();
  assert.equal(step.ready, false);
  step.calibrate([.3,.2], 1);
  step.begin();
  assert.equal(step.ready, true);
  for (let i = 0; i <= 22; i++) step.observe([.16, .1], 333 + i * 33, 1);
  assert.equal(step.cued, true);
  step.observe([.25, .15], 1100, 1);
  assert.equal(step.reopened, false);
  step.observe([.25, .17], 1133, 1);
  assert.equal(step.reopened, true);
});

for (const side of ["left", "right"]) {
  for (const width of [1, 800]) {
    test(`turn ${side} requires return to baseline (${width === 1 ? "normalised" : "pixels"})`, () => {
      const sign = side === "left" ? 1 : -1;
      const frame = dx => ({ frameWidth: 800, landmarks: [[(.4 + dx) * width, .5 * width], [(.6 + dx) * width, .4 * width]] });
      const detect = detectTurn("turn-" + side, frame(0));
      for (const dx of [-.08, 0, .059, 0, .06, .031]) assert.equal(detect(frame(sign * dx)), false);
      assert.equal(detect(frame(sign * .03)), true);
    });
  }
}

test("random choices cover both orders and both turn directions with one turn per plan", () => {
  const plans = new Set();
  for (const n of [0, .25, .5, .75, .9999]) {
    const plan = pickPlan(() => n);
    assert.equal(new Set(plan).size, 2);
    assert.equal(plan.filter(x => x.startsWith("turn-")).length, 1);
    assert.ok(plan.includes("close-eyes"));
    plans.add(plan.join());
  }
  assert.equal(plans.size, 4);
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
