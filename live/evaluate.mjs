import { TurnStep } from "./steps.mjs";

export function failure(reason, frames = 0, faceCoverage = 0) {
  return { pass: false, reason, steps: [], liveSignal: false, faceCoverage, frames };
}

// The tones belong to the video timeline. Use the last known position at
// each tone so the first frame after a gap can already show motion.
function detect(action, cue, samples) {
  const step = new TurnStep(action, 0, {}, cue.start, false, 0);
  const tones = [cue.first, cue.second];
  let previous;
  for (const s of samples) {
    if (s.ms < cue.start) continue;
    if (s.ms > cue.end) break;
    if (s.ms >= tones[0]) {
      const tone = tones.shift();
      const limit = tone === cue.first ? 1500 : 2000;
      if (!previous || s.ms - tone > limit) break;
      const state = step.observe(previous, tone, true);
      if (state !== (tone === cue.first ? "cue" : "return")) break;
    }
    const state = step.observe(s, s.ms, false);
    if (step.reactionMs > 1500) break;
    if (state === "done") return step.reactionMs;
    if (state && state !== "hold") break;
    previous = s;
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
        const landmarks = value.map((p) => [p.x, p.y]);
        if (landmarks.every((p) => p.every(Number.isFinite))) {
          faces.set(i, { landmarks, frameWidth: 640, frameHeight: 480, ms: (i * 1000) / 30 });
        }
      }
    },
    result(frames) {
      const [cue] = cues;
      const [action] = plan;
      const samples = [];
      let outside = 0, visible = 0;
      for (let i = 0; i < frames; i++) {
        const sample = faces.get(i);
        if (sample) samples.push(sample);
        const ms = (i * 1000) / 30;
        if (ms >= cue.first && ms < cue.end) continue;
        outside++;
        if (sample) visible++;
      }
      const faceCoverage = outside ? visible / outside : 0;
      if ((frames * 1000) / 30 < duration - 500) return failure("too_short", frames, faceCoverage);
      if (plan.length !== 1 || !["turn-left", "turn-right"].includes(action)) {
        return failure("processing_error", frames, faceCoverage);
      }
      const reactionMs = detect(action, cue, samples) ?? null;
      const steps = [{ action, detected: reactionMs !== null, reactionMs }];
      const reason = faceCoverage < 0.6 ? "no_face"
        : reactionMs === null ? "step_missed:" + action
        : !liveSignal ? "no_live_signal" : null;
      return { pass: reason === null, reason, steps, liveSignal, faceCoverage, frames };
    },
  };
}
