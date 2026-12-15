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
  step.begin(1000, 1000);
  assert.equal(step.ready, false);
  step.calibrate([.3,.2], 1);
  step.begin(1000, 1000);
  assert.equal(step.ready, true);
  step.observe([.3,.2], -1200, 1);
  step.observe([.3,.2], -200, 1);
  for (let i = 0; i <= 31; i++) step.observe([.16, .1], 333 + i * 33, 1);
  assert.equal(step.cued, true);
  step.observe([.25, .15], 1600, 1);
  assert.equal(step.reopened, false);
  step.observe([.25, .17], 1650, 1);
  assert.equal(step.reopened, true);
});

for (const side of ["left", "right"]) {
  for (const width of [1, 800]) {
    test(`turn ${side} requires return to baseline (${width === 1 ? "normalised" : "pixels"})`, () => {
      const sign = side === "left" ? 1 : -1;
      const frame = dx => ({ frameWidth: 800, landmarks: [[(.4 + dx) * width, .5 * width], [(.6 + dx) * width, .4 * width]] });
      const turn = new TurnStep("turn-" + side, 1000, frame(0), 0, false, 500);
      assert.equal(turn.observe(frame(0), 1000, true), "cue");
      assert.equal(turn.observe(frame(sign * .059), 1200, true), undefined);
      assert.equal(turn.observe(frame(sign * .06), 1400, true), "hold");
      assert.equal(turn.observe(frame(sign * .06), 1900, true), "return");
      assert.equal(turn.observe(frame(sign * .031), 2100, true), undefined);
      assert.equal(turn.observe(frame(sign * .03), 2200, true), "done");
      assert.equal(turn.reactionMs, 200);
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
  step.begin(1000, 1000);
  step.observe([.3,.3], -1300, 1);
  step.observe([.3,.3], -300, 1);
  return step;
}

test("reopening before the tone cannot be repaired by a second hold", () => {
  const step = calibrated();
  for (let ms = 0; ms <= 900; ms += 100) step.observe([.1,.1], ms, 1);
  step.observe([.3,.3], 1000, 1);
  assert.equal(step.failure, "reopened_early");
  for (let ms = 1100; ms <= 2200; ms += 100) step.observe([.1,.1], ms, 1);
  assert.equal(step.cued, false);
});

test("reopening passes only at 250 through 1300 ms after playback", () => {
  for (const ms of [1, 249, 250, 1300, 1301]) {
    const step = calibrated();
    for (let t = 0; t <= 1000; t += 100) step.observe([.1,.1], t, 1, true, frame => frame + 180);
    step.observe([.3,.3], 1180 + ms, 1);
    assert.equal(step.reopened, ms >= 250 && ms <= 1300);
    assert.equal(step.failure, ms < 250 ? "reopened_early" : ms > 1300 ? "reopened_late" : undefined);
  }
});

const frame = x => ({ landmarks: [[.5 + x,.5]] });
const left = () => new TurnStep("turn-left", 1000, frame(0), 0, false, 500);
test("turn onset requires 200 through 2000 ms after playback", () => {
  for (const ms of [-100, 0, 150, 199, 200, 1900, 2000, 2001, 2100]) {
    const turn = left();
    assert.equal(turn.observe(frame(0), 1000, false), undefined);
    assert.equal(turn.observe(frame(0), 1033, true, time => time + 180), "cue");
    assert.equal(turn.observe(frame(.02), 1213 + ms, true), ms < 200 ? "anticipated_turn" : ms > 2000 ? "too_slow" : undefined);
  }
});

test("median follows slow drift and only requested motion anticipates", () => {
  const turn = left();
  for (let ms = 0; ms < 1000; ms += 50) assert.equal(turn.observe(frame(ms * .00004), ms, true), undefined);
  assert.equal(turn.observe(frame(.04), 1000, true), "cue");
  assert.equal(turn.observe(frame(.04), 1100, true), undefined);
  assert.equal(left().observe(frame(.03), 800, true), "anticipated_turn");
  for (const drift of [.025, -.08]) {
    const waiting = left();
    assert.equal(waiting.observe(frame(drift), 1000, true), undefined);
    assert.ok(waiting.holding);
    assert.equal(waiting.observe(frame(drift), 1550, true), "cue");
  }
});

test("wrong-side threshold and 300 ms onset hysteresis", () => {
  for (const gap of [300, 301]) {
    const turn = left();
    turn.observe(frame(0), 1000, true);
    assert.equal(turn.observe(frame(-.06), 1100, true), undefined);
    turn.observe(frame(.02), 1250, true);
    turn.observe(frame(.009), 1300, true);
    assert.equal(turn.observe(frame(.07), 1300 + gap, true), gap === 300 ? "hold" : "too_slow");
  }
  const turn = left();
  turn.observe(frame(0), 1000, true);
  assert.equal(turn.observe(frame(-.061), 1250, true), "wrong_side");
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
  const { cueDelay, secondaryDelay } = require("../dist/presencePlan");
  const values = [0, 0xffffffff, 3000, 0, 4000, 0, 5000, 0, 5000];
  t.mock.method(crypto, "getRandomValues", array => array.fill(values.shift()));
  assert.deepEqual([cueDelay("close-eyes"), cueDelay("close-eyes")], [1000, 4000]);
  assert.deepEqual([cueDelay("turn-left"), cueDelay("turn-right")], [1000, 5000]);
  assert.deepEqual([secondaryDelay("close-eyes"), secondaryDelay("close-eyes")], [1000, 6000]);
  assert.deepEqual([secondaryDelay("turn-left"), secondaryDelay("turn-right")], [500, 5500]);
  assert.equal(values.length, 0);
});

test("the return from one turn must settle before a consecutive turn", () => {
  const frame = x => ({ landmarks: [[x,.5]] });
  const turn = new TurnStep("turn-left", 1000, frame(.5), 0, true, 500);
  assert.equal(turn.observe(frame(.5), 1000, true), "cue");
  assert.equal(turn.observe(frame(.58), 1250, true), "hold");
  assert.equal(turn.observe(frame(.58), 1750, true), "return");
  assert.equal(turn.observe(frame(.525), 2000, true), undefined);
  assert.equal(turn.observe(frame(.505), 2100, true), "done");
});

// Fixed 30 fps clips from the review. No pose or frame time depends on a cue.
function turnClip(delay, returnDelay, start = 2100, right = false, hold = 1500) {
  const pose = x => ({ frameWidth: 640, landmarks: [[(.5 + x) * 640, 200], [(.5 + x) * 640 + 10, 220]] });
  const turn = new TurnStep(right ? "turn-right" : "turn-left", delay, pose(0), 0, false, returnDelay);
  for (let ms = 0; ms < 12000; ms += 33) {
    let x = Math.max(0, Math.min(.08, (ms - start) / 33 * .01));
    if (ms > start + hold) x = Math.max(0, .08 - (ms - start - hold) / 33 * .01);
    const result = turn.observe(pose(right ? -x : x), ms, true);
    if (result === "done") return "pass";
    if (result && !["cue", "hold", "return"].includes(result)) return "fail";
  }
  return "fail";
}
function eyeClip(delay, closeDelay, start = 500) {
  const step = new EyeStep();
  for (let i = 0; i < 10; i++) step.calibrate([.3,.3], 1);
  step.begin(delay, closeDelay);
  for (let ms = 0; ms < 12000; ms += 33) {
    const closed = ms >= start && ms < start + 2500;
    step.observe(closed ? [.05,.05] : [.3,.3], ms, 1, true);
    if (step.failure) return "fail";
    if (step.reopened) return "pass";
  }
  return "fail";
}

test("measure fixed clip acceptance with up to three retries on the matched plan", t => {
  const { planDelays, delayCapMs } = require("../dist/presencePlan");
  assert.equal(turnClip(1600, 900), "pass");
  assert.equal(eyeClip(2000, 2100, 2500), "pass");
  let seed = 12345;
  const rng = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  // Pin the seeded counts so any further increase is visible. See DESIGN.md
  // for the impact of the wider windows on the previous replay targets.
  for (const [name, count, middle, maxTurn, maxMiddle, maxInitial, maxTotal] of [
    ["review", 500, "close-eyes", 21, 0, 0, 0],
    ["retimed", 20000, "close-eyes", 3170, 2199, 44, 609],
    ["all-turn", 20000, "turn-right", 3155, 3112, 56, 818],
  ]) {
    let turns = 0, middles = 0, plans = 0;
    const review = name === "review";
    const plan = ["turn-left", middle, middle === "close-eyes" ? "turn-right" : "turn-left"];
    const play = (action, { primary, secondary }) => action === "close-eyes"
      ? eyeClip(primary, secondary, review ? 500 : 2500)
      : turnClip(primary, secondary, review ? 2100 : 3200, action === "turn-right", review ? 1500 : 2300);
    let recovered = 0;
    for (let i = 0; i < count; i++) {
      const schedule = planDelays(plan, rng);
      const results = plan.map((action, step) => play(action, schedule[step]));
      turns += Number(results[0] === "pass");
      middles += Number(results[1] === "pass");
      let miss = results.findIndex(result => result !== "pass");
      if (miss === -1) {
        plans++;
        continue;
      }
      // Conservative model: restart the clip on every miss and ignore the SDK cap.
      for (let retry = 0; retry < 3; retry++) {
        const remaining = schedule.slice(0, miss).reduce((cap, pair) => cap - pair.primary - pair.secondary, delayCapMs);
        const suffix = plan.slice(miss);
        schedule.splice(miss, suffix.length, ...planDelays(suffix, rng, remaining));
        while (miss < plan.length && play(plan[miss], schedule[miss]) === "pass") miss++;
        if (miss === plan.length) {
          recovered++;
          break;
        }
      }
    }
    t.diagnostic(`${name} /${count}: turn ${turns}, ${middle} ${middles}, matched plan ${plans} + ${recovered} after retries`);
    assert.ok(turns <= maxTurn && middles <= maxMiddle);
    assert.ok(plans <= maxInitial && plans + recovered <= maxTotal);
    if (!review) assert.ok(recovered > 0);
  }
});

test("reject a whole over-budget schedule including both full reaction windows", () => {
  const { planDelays, delayCapMs, stepOverheadMs } = require("../dist/presencePlan");
  const { COUNTDOWN_MS } = require("../dist/liveness");
  const draws = [...Array(6).fill(.99999), ...Array(6).fill(0)];
  const plan = ["turn-left", "close-eyes", "turn-right"];
  assert.deepEqual(planDelays(plan, () => draws.shift()), [
    { primary: 1000, secondary: 500 }, { primary: 1000, secondary: 1000 }, { primary: 1000, secondary: 500 },
  ]);
  assert.equal(draws.length, 0);
  assert.equal(COUNTDOWN_MS + delayCapMs + 3 * stepOverheadMs, 39000);
  for (let i = 0; i < 1000; i++) {
    const schedule = planDelays(pickPlan());
    assert.ok(schedule.reduce((sum, pair) => sum + pair.primary + pair.secondary, 0) <= delayCapMs);
  }
});

test("secondary responses accept 150 through 2000 ms inclusive", () => {
  for (const ms of [149, 150, 751, 2000, 2001]) {
    const eye = calibrated();
    eye.observe([.1,.1], ms - 300, 1);
    assert.equal(eye.failure, ms < 150 ? "closed_early" : ms > 2000 ? "too_slow" : undefined);
    const turn = left();
    turn.observe(frame(0), 1000, true);
    turn.observe(frame(.08), 1250, true);
    turn.observe(frame(.08), 1750, true);
    assert.equal(turn.observe(frame(0), 1750 + ms, true),
      ms < 150 ? "early_return" : ms > 2000 ? "too_slow" : "done");
  }
});

test("hold uses the first 300 ms median and fails only past halfway", () => {
  for (const final of [.05, .049]) {
    const turn = left();
    turn.observe(frame(0), 1000, true);
    assert.equal(turn.observe(frame(.06), 1250, true), "hold");
    for (const [ms, x] of [[1300,.14],[1350,.10],[1400,.10],[1500,.10],[1600,.16],[1650,.07]]) {
      assert.equal(turn.observe(frame(x), ms, true), undefined);
    }
    assert.equal(turn.observe(frame(final), 1700, true), final < .05 ? "early_return" : undefined);
    if (final === .05) {
      assert.equal(turn.observe(frame(final), 1750, true), "return");
      assert.equal(turn.observe(frame(final), 1800, true), undefined);
      assert.equal(turn.observe(frame(0), 2100, true), "done");
    }
  }
});
