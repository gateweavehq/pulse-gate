export type Action = "close-eyes" | "turn-left" | "turn-right";
export type Plan = [Action, Action, Action];
export interface StepResult {
  action: Action;
  side: "left" | "right" | null;
  cueDelayMs: number;
  reactionMs: number;
}

const L = "turn-left", R = "turn-right", E = "close-eyes";
const plans: Plan[] = [
  [E, L, R], [E, R, L], [L, R, E], [R, L, E], [L, R, L],
  [L, E, R], [L, E, L], [R, E, L], [R, E, R], [R, L, R],
];

const turnPlans = plans.filter(plan => !plan.includes(E));

const random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
export function pickPlan(rng = random, turnsOnly = false): Plan {
  const choices = turnsOnly ? turnPlans : plans;
  return [...choices[Math.floor(rng() * choices.length)]];
}

export const sideOf = (action: Action) => action === E ? null : action === L ? "left" : "right";
export const timing = (action: Action) => action === E
  ? { minDelay: 1000, maxDelay: 4000, minReaction: 250, maxReaction: 1300 }
  : { minDelay: 1000, maxDelay: 5000, minReaction: 200, maxReaction: 2000 };

// Discard the incomplete final bucket so each millisecond has exactly
// the same number of 32-bit inputs. Tests can supply a deterministic RNG.
function draw(count: number, rng?: () => number) {
  if (rng) return Math.floor(rng() * count);
  const limit = 2 ** 32 - 2 ** 32 % count;
  const word = new Uint32Array(1);
  do crypto.getRandomValues(word); while (word[0] >= limit);
  return word[0] % count;
}

export function cueDelay(action: Action, rng?: () => number, slack = Infinity) {
  const { minDelay, maxDelay } = timing(action);
  return minDelay + draw(Math.min(maxDelay - minDelay, slack) + 1, rng);
}

// Local timing for closing the eyes or starting the return to center.
// This local check adds no new biometric or timing fields to the receipt.
export const secondaryWindow = { minReaction: 150, maxReaction: 2000 };
export const secondaryMin = (action: Action) => action === E ? 1000 : 500;
export function secondaryDelay(action: Action, rng?: () => number, slack = Infinity) {
  return secondaryMin(action) + draw(Math.min(5000, slack) + 1, rng);
}

// Reserve the countdown, two full reactions plus 900 ms of motion and
// sampling per step within the measurement window.
export const stepOverheadMs = 4900;
export const STEP_MS = 12_000;
export const COUNTDOWN_MS = 3000;
export const delayCapMs = 3 * (STEP_MS - stepOverheadMs);

export function planDelays(plan: Action[], rng?: () => number, cap = delayCapMs) {
  // A retry may have very little budget left after completed steps.
  // Exclude values that cannot fit even with every other draw at minimum.
  const slack = plan.reduce((left, action) => left - timing(action).minDelay - secondaryMin(action), cap);
  if (slack < 0) throw new RangeError("Insufficient cue budget");
  // Reject whole schedules. Clamping or redrawing only the last delay
  // would bias the distribution toward long first steps.
  for (;;) {
    const draws = plan.map(action => ({
      primary: cueDelay(action, rng, slack), secondary: secondaryDelay(action, rng, slack),
    }));
    if (draws.reduce((sum, pair) => sum + pair.primary + pair.secondary, 0) <= cap) return draws;
  }
}
