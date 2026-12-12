const { test } = require("node:test");
const assert = require("node:assert/strict");
const { pickPlan, detectAction } = require("../dist/liveness");

function blinkDetector() {
  const detect = detectAction("blink-twice", {}, () => 1000);
  return (detected, ms) => detect({ blinking: [{ timestamp: (1000 + ms) * 1000, detected }] });
}

test("a repeated blink packet cannot count as a second onset", () => {
  let now = 1000;
  const detect = detectAction("blink-twice", {}, () => now);
  const packet = { blinking: [{ timestamp: 1010000, detected: false }, { timestamp: 1020000, detected: true }] };
  now += 30;
  assert.equal(detect(packet), false);
  now += 300;
  assert.equal(detect(packet), false);
  assert.equal(detect({ blinking: [{ timestamp: 1305000, detected: false }, { timestamp: 1320000, detected: true }] }), true);
});

test("blink onsets need an observed open state and a 250 ms gap after the prompt", () => {
  const blink = blinkDetector();
  blink(false, -20);
  blink(true, -10);
  blink(true, 1);
  blink(false, 10);
  assert.equal(blink(true, 20), false);
  blink(false, 100);
  assert.equal(blink(true, 269), false);
  blink(false, 269.5);
  assert.equal(blink(true, 270), true);
});

for (const side of ["left", "right"]) {
  for (const width of [1, 800]) {
    test(`turn ${side} requires return to baseline (${width === 1 ? "normalised" : "pixels"})`, () => {
      const sign = side === "left" ? 1 : -1;
      const frame = dx => ({ frameWidth: 800, landmarks: [[(.4 + dx) * width, .5 * width], [(.6 + dx) * width, .4 * width]] });
      const detect = detectAction("turn-" + side, frame(0));
      for (const dx of [-.08, 0, .059, 0, .06, .031]) assert.equal(detect(frame(sign * dx)), false);
      assert.equal(detect(frame(sign * .03)), true);
    });
  }
}

test("random choices cover both orders and both turn directions with one turn per plan", () => {
  const plans = new Set();
  for (const n of [0, .25, .5, .75, .9999]) {
    const plan = pickPlan(true, () => n);
    assert.equal(new Set(plan).size, 2);
    assert.equal(plan.filter(x => x.startsWith("turn-")).length, 1);
    plans.add(plan.join());
  }
  assert.equal(plans.size, 4);
});
