import { median, TurnStep } from "./steps.mjs";

export function failure(reason, frames = 0, stats = { faceCoverage: 0, covered: 0, total: 0, perSec: [] }) {
  return { pass: false, reason, steps: [], liveSignal: false, ...stats, frames };
}

// Match TurnStep's horizontal coordinate for both pixel and normalized landmarks.
function position(points) {
  const width = points.every(({ x, y }) => x <= 1.5 && y <= 1.5) ? 1 : 640;
  return points.reduce((sum, point) => sum + point.x, 0) / points.length / width;
}

function detect(action, cue, samples) {
  const before = samples.filter(s => s.ms >= cue.start && s.ms < cue.first);
  const recent = before.filter(s => s.ms >= cue.first - 500);
  if (!recent.length) return;

  // Check anticipation separately so an early turn cannot become the new baseline.
  const initial = median(before.filter(s => s.ms < before[0].ms + 500).map(s => s.x));
  const direction = action === "turn-left" ? 1 : -1;
  if (before.some(s => (s.x - initial) * direction >= 0.05 - Number.EPSILON)) return;
  const baseline = median(recent.map(s => s.x));
  if (Math.abs(recent.at(-1).x - baseline) > 0.04 + Number.EPSILON) return;

  // Start the shared step at the scheduled tone with the smoothed position.
  const step = new TurnStep(action, 0, {}, cue.first, false, 0);
  let previous = { landmarks: [[baseline, 0]] };
  step.observe(previous, cue.first, true);
  let returning = false;
  for (const s of samples) {
    if (s.ms < cue.first) continue;
    if (s.ms > cue.end) break;
    // The randomized tone can fall between two 30 fps frames.
    if (s.ms - cue.first < 1000 / 30) {
      if (Math.abs(s.x - baseline) > 0.04 + Number.EPSILON) return;
      continue;
    }
    if (!returning && s.ms >= cue.second) {
      // A gap can hide the return. Require visible motion from the last known hold.
      if (step.observe(previous, cue.second, true) !== "return") return;
      returning = true;
    }
    const sample = { landmarks: [[s.x, 0]] };
    const state = step.observe(sample, s.ms, false);
    if (state === "done") return step.reactionMs;
    if (state && state !== "hold") return;
    previous = sample;
  }
}

export function collector({ plan, cues, duration }, origin) {
  const faces = new Map();
  let liveSignal = false;
  const valid = (r) => Number.isFinite(r.value) && r.value > 0;
  const frame = (t) => Math.round(((Number(t) - origin) * 30) / 1e6);
  return {
    add(m) {
      liveSignal ||= !!(m.cardio?.pulseRate?.some((r) => r.stable && valid(r)) || m.breathing?.rate?.some(valid));
      for (const { timestamp, value } of m.face?.landmarks ?? []) {
        const i = frame(timestamp);
        if (!value?.length || faces.has(i)) continue;
        if (value.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))) {
          faces.set(i, { x: position(value), ms: (i * 1000) / 30 });
        }
      }
    },
    result(frames) {
      const [cue] = cues;
      const [action] = plan;
      const samples = [];
      const bins = new Set();
      const coveredBins = new Set();
      const perSec = Array(Math.ceil(frames / 30)).fill(0);
      for (let i = 0; i < frames; i++) {
        const sample = faces.get(i);
        if (sample) {
          samples.push(sample);
          perSec[Math.floor(i / 30)]++;
        }
        const ms = (i * 1000) / 30;
        if (ms >= cue.first && ms < cue.end) continue;
        // Remove the turn interval before binning the remaining timeline.
        const bin = Math.floor((ms < cue.first ? ms : ms - (cue.end - cue.first)) / 250);
        bins.add(bin);
        if (sample) coveredBins.add(bin);
      }
      const total = bins.size, covered = coveredBins.size;
      const faceCoverage = total ? covered / total : 0;
      const stats = { faceCoverage, covered, total, perSec };
      if ((frames * 1000) / 30 < duration - 500) return failure("too_short", frames, stats);
      if (plan.length !== 1 || !["turn-left", "turn-right"].includes(action)) {
        return failure("processing_error", frames, stats);
      }
      const reactionMs = detect(action, cue, samples) ?? null;
      const steps = [{ action, detected: reactionMs !== null, reactionMs }];
      const reason = faceCoverage < 0.7 ? "no_face"
        : reactionMs === null ? "step_missed:" + action
        : !liveSignal ? "no_live_signal" : null;
      return { pass: reason === null, reason, steps, liveSignal, ...stats, frames };
    },
  };
}
