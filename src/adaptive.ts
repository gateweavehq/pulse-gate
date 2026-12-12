// Self-tuning: watches the SDK's validation codes during a check and adjusts the
// capture, then remembers what worked per camera so the next check starts there.
// Pure decision logic is separate from the browser calls so it can be tested.

export interface Tuning { gain: number; minFps: number }
export const DEFAULT_TUNING: Tuning = { gain: 1, minFps: 0 };

const TOO_DARK = 5, TOO_BRIGHT = 6, LOW_FPS = 11;
/** A code must persist this long before the tuner reacts, and reactions are spaced by it too. */
export const SETTLE_MS = 1500;

export interface Step { tuning: Tuning; note: string }

/** Decide the next adjustment for a code that has persisted, or nothing. */
export function nextStep(code: number, tuning: Tuning): Step | undefined {
  if (code === TOO_DARK && tuning.gain < 2.5) {
    const gain = round(Math.min(2.5, tuning.gain + 0.2));
    return { tuning: { ...tuning, gain }, note: `too dark: brightness gain ${gain}` };
  }
  if (code === TOO_BRIGHT && tuning.gain > 0.6) {
    const gain = round(Math.max(0.6, tuning.gain - 0.2));
    return { tuning: { ...tuning, gain }, note: `too bright: brightness gain ${gain}` };
  }
  if (code === LOW_FPS && tuning.minFps < 24) {
    // A frame-rate floor shortens exposure; raise the gain a little to compensate.
    const gain = round(Math.min(2.5, tuning.gain + 0.2));
    return { tuning: { minFps: 24, gain }, note: `low frame rate: asking the camera for 24+ fps, gain ${gain}` };
  }
  return undefined;
}

const round = (value: number) => Math.round(value * 100) / 100;

export function loadTuning(camera: string): Tuning {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(`pulsegate.tuning.${camera}`) ?? "null");
    if (saved && typeof saved.gain === "number" && typeof saved.minFps === "number") {
      return { gain: Math.min(2.5, Math.max(0.6, saved.gain)), minFps: saved.minFps >= 24 ? 24 : 0 };
    }
  } catch { /* fall through */ }
  return { ...DEFAULT_TUNING };
}

export function saveTuning(camera: string, tuning: Tuning): void {
  try {
    globalThis.localStorage?.setItem(`pulsegate.tuning.${camera}`, JSON.stringify(tuning));
  } catch { /* storage unavailable */ }
}

/** Tracks how long the current code has held and applies steps through the given hooks. */
export function createTuner(start: Tuning, apply: (tuning: Tuning, note: string) => void, now = () => Date.now()) {
  let tuning = { ...start };
  let code: number | null = null;
  let since = 0;
  let lastStep = 0;
  return {
    get tuning() { return tuning; },
    observe(next: number | null) {
      const t = now();
      if (next !== code) {
        code = next;
        since = t;
        return;
      }
      if (code === null || t - since < SETTLE_MS || t - lastStep < SETTLE_MS) return;
      const step = nextStep(code, tuning);
      if (!step) return;
      tuning = step.tuning;
      lastStep = t;
      apply(tuning, step.note);
    },
  };
}
