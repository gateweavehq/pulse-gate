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

const random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
export function pickPlan(rng = random): Plan {
  return [...plans[Math.floor(rng() * plans.length)]];
}

export const sideOf = (action: Action) => action === E ? null : action === L ? "left" : "right";
export const timing = (action: Action) => action === E
  ? { minDelay: 1000, maxDelay: 4000, minReaction: 250, maxReaction: 1300 }
  : { minDelay: 1000, maxDelay: 5000, minReaction: 200, maxReaction: 1300 };

export function cueDelay(action: Action, rng = random) {
  const { minDelay, maxDelay } = timing(action);
  return minDelay + Math.floor(rng() * (maxDelay - minDelay + 1));
}

// Independent timing for closing the eyes or starting the return to center.
// This local check adds no new biometric or timing fields to the receipt.
export const secondaryWindow = { minReaction: 150, maxReaction: 750 };
export function secondaryDelay(action: Action, rng = random) {
  return (action === E ? 1000 : 500) + Math.floor(rng() * 5001);
}
