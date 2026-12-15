import { secondaryWindow, timing, type Action } from "./presencePlan";
import type { SignalSample } from "./types";

export const instructions = {
  turn: "Hold still. Wait for the tone.",
  "close-eyes": "Close your eyes at the tone, open them at the next tone.",
  "turn-left": "Turn left at the tone",
  "turn-right": "Turn right at the tone",
};
export { pickPlan, type Action } from "./presencePlan";
export const STEP_MS = 12_000;
export const COUNTDOWN_MS = 3000;

function centre(s: Partial<SignalSample>) {
  const points = s.landmarks;
  if (!points?.length) return;
  const width = points.every(([x, y]) => x <= 1.5 && y <= 1.5) ? 1 : s.frameWidth;
  if (width && width > 0) return 1 - points.reduce((sum, [x]) => sum + x, 0) / points.length / width;
}

// The controller plays immediately on the last capture of a packet and
// returns the output start on the SDK clock. Simulators can use zero latency.
type Play = (ms: number) => number;
const immediate: Play = ms => ms;

export class TurnStep {
  private baseline?: number;
  private start?: number;
  private cue?: number;
  private history: { ms: number; x: number }[] = [];
  private driftSince?: number;
  private driftDeadline?: number;
  private dipSince?: number;
  private reached?: number;
  private settling: number[] = [];
  private settled?: number;
  private returnFrom = 0;
  relaxed = false;
  get awaitingReturn() { return this.returnCue !== undefined && !this.movingBack; }
  private returnCue?: number;
  private movingBack = false;
  reactionMs?: number;
  get holding() { return this.driftSince !== undefined; }

  constructor(readonly action: Exclude<Action, "close-eyes">, private delay: number,
    initial: Partial<SignalSample>, start: number | undefined, private nextIsTurn: boolean,
    private returnDelay: number) {
    this.baseline = centre(initial);
    this.start = start;
  }

  observe(sample: Partial<SignalSample>, ms: number, packetEnd: boolean, play = immediate) {
    const x = centre(sample);
    if (x === undefined) return;
    this.baseline ??= x;
    this.start ??= ms;
    const delta = (x - this.baseline) * (this.action === "turn-left" ? -1 : 1);
    if (this.cue === undefined) {
      if (delta >= .03 - Number.EPSILON) return "anticipated_turn";
      this.history.push({ ms, x });
      while (this.history[0].ms < ms - 500) this.history.shift();
      if ((Math.abs(delta) > .02 + Number.EPSILON || this.holding) && ms < (this.driftDeadline ?? Infinity)) {
        this.driftSince ??= ms;
        this.driftDeadline ??= ms + 3000;
        const positions = this.history.map(point => point.x);
        const settled = ms - this.driftSince >= 500 && Math.max(...positions) - Math.min(...positions) <= .02;
        if (!settled) return;
      }
      this.driftSince = undefined;
      this.baseline = median(this.history.map(point => point.x));
      if (packetEnd && ms - this.start >= this.delay) {
        this.cue = play(ms);
        return "cue";
      }
      return;
    }
    if (this.reached !== undefined) {
      if (this.returnCue === undefined) {
        const held = ms - this.reached;
        if (held < 300) this.settling.push(delta);
        else this.settled ??= median(this.settling);
        const reference = this.settled ?? .06;
        if (delta < reference / 2 - 1e-12) return "early_return";
        this.relaxed = reference - delta > .03 + 1e-12;
        if (packetEnd && held >= this.returnDelay) {
          // Require fresh motion after the tone, even after a relaxed hold.
          this.returnFrom = delta;
          this.relaxed = false;
          this.returnCue = play(ms);
          return "return";
        }
        return;
      }
      if (!this.movingBack) {
        const elapsed = ms - this.returnCue;
        if (elapsed > secondaryWindow.maxReaction) return "too_slow";
        if (this.returnFrom - delta < .015 - 1e-12) return;
        if (elapsed < secondaryWindow.minReaction) return "early_return";
        this.movingBack = true;
      }
      if (Math.abs(delta) <= (this.nextIsTurn ? .012 : .03) + Number.EPSILON) return "done";
      return;
    }
    if (delta < -.06 - Number.EPSILON) return "wrong_side";
    const reaction = ms - this.cue;
    const { minReaction, maxReaction } = timing(this.action);
    if (this.reactionMs === undefined) {
      if (reaction > maxReaction) return "too_slow";
      if (delta < .015 - Number.EPSILON) return;
      if (reaction < minReaction) return "anticipated_turn";
      this.reactionMs = Math.floor(reaction);
    }
    if (this.dipSince !== undefined && ms - this.dipSince > 300) return "too_slow";
    if (delta < .015) this.dipSince ??= ms;
    else this.dipSince = undefined;
    if (delta >= .06 - Number.EPSILON) {
      this.reached = ms;
      this.settling.push(delta);
      return "hold";
    }
  }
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

// Perpendicular distance from the outer eye line to the chin, in eye spans.
// Uniform scale and roll cancel out, while pitching a flat image shrinks it.
export function faceHeight(s: Partial<SignalSample>) {
  const points = s.landmarks;
  if (!points?.[33] || !points[152] || !points[263]) return NaN;
  const normalized = points.every(([x, y]) => x <= 1.5 && y <= 1.5);
  const aspect = normalized ? (s.frameHeight ?? 0) / (s.frameWidth ?? 0) : 1;
  const [x, y] = points[33];
  const dx = points[263][0] - x, dy = (points[263][1] - y) * aspect;
  return Math.abs(dx * (points[152][1] - y) * aspect - dy * (points[152][0] - x)) / (dx * dx + dy * dy);
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return (values[middle] + values[(values.length - 1) >> 1]) / 2;
}

export class EyeStep {
  private frames: Pair[] = [];
  private baseline?: Pair;
  private heights: number[] = [];
  private height = 0;
  private jitter = false;
  private since?: number;
  private last?: number;
  longestMs = 0;
  private delay = 0;
  private cue?: number;
  reactionMs?: number;
  failure?: "reopened_early" | "reopened_late" | "too_slow" | "closed_early";
  private start?: number;
  private closeDelay = 0;
  private closeCue?: number;
  get closing() { return this.closeCue !== undefined; }
  get cued() { return this.cue !== undefined; }
  reopened = false;

  get ready() { return !!this.baseline; }

  calibrate(pair: Pair, height: number) {
    if (!this.ready && Number.isFinite(height) && height > 0 && pair.every(v => v >= .15 && v <= .5)) {
      this.frames.push(pair);
      this.heights.push(height);
    }
  }

  begin(delay: number, closeDelay: number) {
    this.gap();
    this.start = this.closeCue = this.cue = this.last = undefined;
    this.failure = undefined;
    this.reopened = false;
    this.longestMs = 0;
    this.reactionMs = undefined;
    this.closeDelay = closeDelay;
    this.delay = delay;
    if (!this.ready && this.frames.length >= 10) {
      this.baseline = [median(this.frames.map(p => p[0])), median(this.frames.map(p => p[1]))];
      this.height = median(this.heights);
      this.heights = [];
      this.frames = [];
    }
  }

  gap() {
    this.since = undefined;
    this.jitter = false;
  }

  observe(pair: Pair, ms: number, height: number, packetEnd = true, play = immediate) {
    if (!this.baseline || !Number.isFinite(height) || height < .85 * this.height) return this.gap();
    const l = pair[0] / this.baseline[0], r = pair[1] / this.baseline[1];
    this.start ??= ms;
    if (this.closeCue === undefined) {
      if (packetEnd && ms - this.start >= this.closeDelay) {
        if (l < .55 && r < .55) this.failure = "closed_early";
        else this.closeCue = play(ms);
      }
      return;
    }
    if (this.failure) return;
    if (this.cue !== undefined) {
      const reaction = ms - this.cue;
      const { minReaction, maxReaction } = timing("close-eyes");
      if (reaction > maxReaction) this.failure = "reopened_late";
      else if (l > .8 && r > .8) {
        if (reaction < minReaction) {
          this.failure = "reopened_early";
          return;
        }
        this.reopened = true;
        this.reactionMs = Math.floor(reaction);
      }
      return;
    }
    // Require uninterrupted evidence to earn the cue. Once latched, only
    // crossing the higher threshold with both eyes can finish the step.
    if (this.last !== undefined && ms - this.last > 350) this.gap();
    this.last = ms;
    if (this.since === undefined && ms - this.closeCue > secondaryWindow.maxReaction) {
      this.failure = "too_slow";
      return;
    }
    if (l < .55 && r < .55) {
      if (this.since === undefined && ms - this.closeCue < secondaryWindow.minReaction) {
        this.failure = "closed_early";
        return;
      }
      this.since ??= ms;
      const duration = ms - this.since;
      this.longestMs = Math.max(this.longestMs, duration);
      if (packetEnd && duration >= this.delay) this.cue = play(ms);
    } else if (this.since !== undefined && !this.jitter && l <= .8 && r <= .8) {
      // Allow one marginal frame per run, never repeated oscillation.
      this.jitter = true;
    } else {
      if (this.since !== undefined && (l > .8 || r > .8)) this.failure = "reopened_early";
      this.gap();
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
