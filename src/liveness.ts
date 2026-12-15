import type { SignalSample } from "./types";

export const instructions = {
  "close-eyes": "Close your eyes. Open them when you hear the tone.",
  "turn-left": "Turn your head slightly to your left, then face forward",
  "turn-right": "Turn your head slightly to your right, then face forward",
};
export type Action = keyof typeof instructions;
export const STEP_MS = 12_000;

type Plan = [Action, Action];
const normalPlans: Plan[] = [
  ["close-eyes", "turn-left"], ["close-eyes", "turn-right"],
  ["turn-left", "close-eyes"], ["turn-right", "close-eyes"],
];
const random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

export function pickPlan(rng = random): Plan {
  return [...normalPlans[Math.floor(rng() * normalPlans.length)]];
}

function centre(s: Partial<SignalSample>) {
  const points = s.landmarks;
  if (!points?.length) return;
  const width = points.every(([x, y]) => x <= 1.5 && y <= 1.5) ? 1 : s.frameWidth;
  if (width && width > 0) return 1 - points.reduce((sum, [x]) => sum + x, 0) / points.length / width;
}

export function detectTurn(action: Exclude<Action, "close-eyes">, initial: Partial<SignalSample>, returning?: () => void) {
  let baseline = centre(initial);
  let outbound = false;
  return (sample: Partial<SignalSample>) => {
    const x = centre(sample);
    if (x === undefined) return false;
    baseline ??= x;
    const delta = (x - baseline) * (action === "turn-left" ? -1 : 1);
    if (outbound && Math.abs(delta) <= 0.03 + Number.EPSILON) return true;
    if (!outbound && delta >= 0.06 - Number.EPSILON) {
      outbound = true;
      returning?.();
    }
    return false;
  };
}

type Pair = [number, number];
// MediaPipe contours in image order. The SDK does not promise a mesh layout.
// Check the positions along the corner axis before trusting the indices.
export function eyeRatios(s: Partial<SignalSample>): Pair | undefined {
  const points = s.landmarks;
  if (!points || s.invalidMesh || points.length < 388) return;
  const normalized = points.every(([x, y]) => x <= 1.5 && y <= 1.5);
  const width = normalized ? s.frameWidth : 1;
  const height = normalized ? s.frameHeight : 1;
  if (!width || !height) return;
  const ratio = (indices: number[]) => {
    const eye = indices.map(i => points[i]);
    if (eye.some(p => !p || !p.every(Number.isFinite))) return;
    const [a, b, c, d, e, f] = eye.map(([x, y]) => [x * width, y * height] as Pair);
    const distance = (p: Pair, q: Pair) => Math.hypot(p[0] - q[0], p[1] - q[1]);
    const span = distance(a, d);
    const along = ([x, y]: Pair) => ((x - a[0]) * (d[0] - a[0]) + (y - a[1]) * (d[1] - a[1])) / span ** 2;
    if (!(span > 0 && along(b) > 0 && along(b) < along(c) && along(c) < 1 &&
          along(f) > 0 && along(f) < along(e) && along(e) < 1)) return;
    const value = (distance(b, f) + distance(c, e)) / (2 * span);
    if (value < 1) return value;
  };
  const left = ratio([33, 160, 158, 133, 153, 144]);
  const right = ratio([362, 385, 387, 263, 373, 380]);
  if (left !== undefined && right !== undefined) return [left, right];
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return (values[middle] + values[(values.length - 1) >> 1]) / 2;
}

export class EyeStep {
  private frames: Pair[] = [];
  private baseline?: Pair;
  private since?: number;
  private last?: number;
  longestMs = 0;
  cued = false;
  reopened = false;

  get ready() { return !!this.baseline; }

  calibrate(pair: Pair) {
    if (!this.ready && pair.every(v => v > 0)) this.frames.push(pair);
  }

  begin() {
    if (!this.ready && this.frames.length >= 10) {
      this.baseline = [median(this.frames.map(p => p[0])), median(this.frames.map(p => p[1]))];
      this.frames = [];
    }
  }

  observe(pair: Pair, ms: number) {
    if (!this.baseline) {
      this.calibrate(pair);
      this.begin();
      return;
    }
    const l = pair[0] / this.baseline[0], r = pair[1] / this.baseline[1];
    // Require uninterrupted evidence to earn the cue. Once latched, only
    // crossing the higher threshold with both eyes can finish the step.
    if (this.last !== undefined && ms - this.last > 350) this.since = undefined;
    this.last = ms;
    if (l < .55 && r < .55) {
      this.since ??= ms;
      const duration = ms - this.since;
      this.longestMs = Math.max(this.longestMs, duration);
      if (duration >= 700) this.cued = true;
    } else {
      this.since = undefined;
      if (this.cued && l > .8 && r > .8) this.reopened = true;
    }
  }
}

// The SDK reports a detection state, not eye position. Ignore ordinary short
// runs entirely and never bridge missing frames or extrapolate a final state.
export class ClosureTracker {
  private last = 0;
  private start?: number;
  private total = 0;
  sustained = false;

  excludeThrough(timestamp: number) {
    this.start = undefined;
    this.last = Math.max(this.last, timestamp);
  }

  observe({ timestamp, detected }: NonNullable<SignalSample["blinking"]>[number]) {
    if (timestamp <= this.last) return;
    if (!detected || timestamp - this.last > 500_000) this.start = undefined;
    if (detected) {
      this.start ??= timestamp;
      const run = timestamp - this.start;
      if (run >= 1_500_000) this.sustained = true;
      // Credit the whole run once it exceeds the short-blink allowance.
      if (run > 500_000) this.total += this.last - this.start <= 500_000 ? run : timestamp - this.last;
    }
    this.last = timestamp;
  }

  low(elapsedMs: number) {
    return this.sustained || this.total > elapsedMs * 1000 * 0.6;
  }
}
