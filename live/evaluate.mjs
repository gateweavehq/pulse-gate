import { ClosureTracker, EyeStep, eyeRatios, faceHeight, TurnStep } from "./steps.mjs";

export function failure(reason) {
  return { pass: false, reason, steps: [], liveSignal: false, faceCoverage: 0 };
}

// Replay the recorder's two fixed tones. Gate the companion's play callback
// until a tone has actually sounded, then use its exact video time, even
// when the following mesh arrives a few frames late.
function detect(action, cue, samples, next) {
  const eyes = action === "close-eyes";
  const step = eyes ? new EyeStep() : new TurnStep(action, 0, {}, cue.start, next && next !== "close-eyes", 0);
  if (eyes) {
    for (const s of samples) {
      if (s.ms >= cue.start) break;
      const pair = eyeRatios(s);
      if (pair) step.calibrate(pair, faceHeight(s));
    }
    step.begin(0, 0);
  }
  const tones = [cue.first, cue.second];
  const play = () => tones.shift();
  for (const s of samples) {
    if (s.ms < cue.start) continue;
    if (s.ms > cue.end) break;
    const due = s.ms >= tones[0];
    if (due && s.ms - tones[0] > 150) break;
    if (eyes) {
      const pair = eyeRatios(s);
      if (!pair) {
        step.gap();
        continue;
      }
      step.observe(pair, s.ms, faceHeight(s), due, play);
      if (step.failure) break;
      if (step.reopened) return step.reactionMs;
    } else {
      const state = step.observe(s, s.ms, due, play);
      if (state === "done") return step.reactionMs;
      if (state && !["cue", "hold", "return"].includes(state)) break;
    }
  }
}

export function collector({ plan, cues, duration }, origin) {
  const faces = new Map();
  const blinks = new Map();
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
      for (const b of m.face?.blinking ?? []) blinks.set(frame(b.timestamp), b.detected);
    },
    result(frames) {
      if ((frames * 1000) / 30 < duration - 500) return failure("too_short");
      const samples = [];
      const closure = new ClosureTracker();
      const eye = cues[plan.indexOf("close-eyes")];
      for (let i = 0; i < frames; i++) {
        if (faces.has(i)) samples.push(faces.get(i));
        const ms = (i * 1000) / 30;
        const timestamp = origin + Math.round(ms * 1000);
        if (eye && ms >= eye.start && ms <= eye.end) closure.excludeThrough(timestamp);
        else if (blinks.has(i)) closure.observe({ timestamp, detected: blinks.get(i) });
      }
      const faceCoverage = samples.length / frames;
      const steps = plan.map((action, i) => {
        const reactionMs = detect(action, cues[i], samples, plan[i + 1]) ?? null;
        return { action, detected: reactionMs !== null, reactionMs };
      });
      const missed = steps.find((s) => !s.detected);
      const reason =
        faceCoverage < 0.8
          ? "no_face"
          : missed
            ? "step_missed:" + missed.action
            : !liveSignal || closure.low((frames * 1000) / 30)
              ? "no_live_signal"
              : null;
      return { pass: reason === null, reason, steps, liveSignal, faceCoverage };
    },
  };
}
