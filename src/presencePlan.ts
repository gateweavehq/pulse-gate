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
  ? { minDelay: 800, maxDelay: 2000, minReaction: 300, maxReaction: 2500 }
  : { minDelay: 600, maxDelay: 1800, minReaction: 150, maxReaction: 2000 };

export function cueDelay(action: Action, rng = random) {
  const { minDelay, maxDelay } = timing(action);
  return minDelay + Math.floor(rng() * (maxDelay - minDelay + 1));
}
