import type { SignalSample } from "./types";

export const instructions = {
  "blink-twice": "Blink twice",
  "turn-left": "Turn your head slightly to your left, then face forward",
  "turn-right": "Turn your head slightly to your right, then face forward",
};
export type Action = keyof typeof instructions;
type Plan = [Action, Action];
const normalPlans: Plan[] = [
  ["blink-twice", "turn-left"], ["blink-twice", "turn-right"],
  ["turn-left", "blink-twice"], ["turn-right", "blink-twice"],
];
const turnPlans: Plan[] = [["turn-left", "turn-right"], ["turn-right", "turn-left"]];
const random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

export function pickPlan(blinks: boolean, rng = random, previous?: Plan, step = 0): Plan {
  const plans = blinks ? normalPlans : turnPlans;
  if (!previous) return [...plans[Math.floor(rng() * plans.length)]];
  const eligible = plans.filter(plan => plan[step] !== previous[step] && (!step || plan[0] === previous[0]));
  if (eligible.length) return [...eligible[Math.floor(rng() * eligible.length)]];
  // After a completed turn there may only be one possible replacement.
  const opposite = previous[0] === "turn-left" ? "turn-right" : "turn-left";
  return [previous[0], blinks ? opposite : previous[0]];
}

function centre(s: Partial<SignalSample>) {
  const points = s.landmarks;
  if (!points?.length) return;
  const width = points.every(([x, y]) => x <= 1.5 && y <= 1.5) ? 1 : s.frameWidth;
  if (width && width > 0) return 1 - points.reduce((sum, [x]) => sum + x, 0) / points.length / width;
}

export function detectAction(action: Action, initial: Partial<SignalSample>, clock = Date.now) {
  const prompted = clock() * 1000;
  let baseline = centre(initial);
  let outbound = false;
  let latest = prompted;
  let detected: boolean | undefined;
  let firstOnset: number | undefined;
  return (sample: Partial<SignalSample>) => {
    if (action !== "blink-twice") {
      const x = centre(sample);
      if (x === undefined) return false;
      baseline ??= x;
      const delta = (x - baseline) * (action === "turn-left" ? -1 : 1);
      if (outbound && Math.abs(delta) <= 0.03 + Number.EPSILON) return true;
      if (delta >= 0.06 - Number.EPSILON) outbound = true;
      return false;
    }
    for (const blink of sample.blinking ?? []) {
      if (!Number.isSafeInteger(blink.timestamp) || blink.timestamp <= latest) continue;
      latest = blink.timestamp;
      const onset = detected === false && blink.detected;
      detected = blink.detected;
      if (!onset) continue;
      if (firstOnset !== undefined && latest - firstOnset >= 250_000) return true;
      firstOnset ??= latest;
    }
    return false;
  };
}
