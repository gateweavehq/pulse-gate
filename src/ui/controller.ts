import { GlassesWindow } from "../glasses";
import { Tone } from "./tone";
import type { GateState, RealSignal, SignalSample, StagingProposal } from "../types";
import { ClosureTracker, EyeStep, eyeRatios, faceHeight, STEP_MS, COUNTDOWN_MS, TurnStep, pickPlan, type Action } from "../liveness";
import { planDelays, delayCapMs, stepOverheadMs, sideOf, type StepResult, type Plan } from "../presencePlan";
import { SESSION_MS } from "../session";
import { HINTS } from "./guidance";

export interface ApprovalRequest { approval: { id: string }; input: { summary: string } }
export interface ApprovalResponse { id: string; approved: boolean }
export const request: ApprovalRequest = { approval: { id: "local-transfer" }, input: { summary: "Agent wants to send €240" } };

interface Recording {
  id: string;
  sample(s: SignalSample): void;
  stop(log: readonly string[], resolution: string, fps: number | null): void;
}
interface Sources {
  presence?: Pick<Window["pulsegate"], "startPresence" | "finishPresence">;
  rng?: () => number;
  mock: Pick<RealSignal, "stop"> & { start(callback: (s: SignalSample) => void): void };
  real?: () => RealSignal;
  record?: (stream: MediaStream, started: number) => Recording | undefined;
}

const failures = {
  anticipated_turn: "You turned too soon. Wait for the tone.",
  wrong_side: "Wrong way. Follow the arrow.",
  too_slow: "That took too long. Move at the tone.",
  early_return: "Hold your turn until the second tone.",
  closed_early: "Keep your eyes open until the first tone.",
  reopened_early: "Keep your eyes closed until the second tone.",
  reopened_late: "Open your eyes at the second tone.",
  face_lost: "We lost sight of your face. Center it in the frame.",
  low_fps: "The camera is sending too few frames. Close other apps that use the camera.",
  low_light: "Too dark. Turn on a light facing you.",
};
type Failure = keyof typeof failures;

const turnsKey = "pulsegate.turnsOnly";
function savedTurnsOnly() {
  try {
    const value = globalThis.localStorage?.getItem(turnsKey);
    if (value === "1" || value === "0") return value === "1";
  } catch { /* session only */ }
  return undefined;
}

const initial = (turnsOnly = false) => ({
  turnsOnly, offerTurns: false,
  glassesHint: false,
  stableAt: null as number | null,
  attention: "ok" as "ok" | "low", retryAt: 0,
  phase: "idle" as GateState, real: false, available: false, unavailable: true,
  remaining: 0, budget: 0, notice: "", error: false, starting: false, elapsed: 0, recordEnabled: false,
  stream: null as MediaStream | null, code: null as number | null, status: "",
  resolution: "", fps: null as number | null, lastData: null as number | null,
  landmarks: undefined as SignalSample["landmarks"],
  challenge: null as Action | "turn" | null, completed: [] as StepResult[], promptedAt: 0,
  retryMessage: "", virtual: false, turnNow: false, closing: false, holding: false, turned: false, reason: null as Failure | null,
  approverName: "", dim: false, previewOnly: false, countdown: 0, openEyes: false, returning: false, fallback: false, timedOut: false,
  log: [] as string[], wasReal: false,
});
export type Snapshot = ReturnType<typeof initial>;
export const running = (s: Snapshot) => s.phase === "waiting";

export const measurementDeadline = (started: number, firstGood: number) =>
  Math.min(started + SESSION_MS, firstGood + COUNTDOWN_MS + 3 * STEP_MS);

const dark = "Too dark for the camera. Turn on a light facing you, then try again.";
const cameraFailure = (code: number | null) => code === 5 ? "low_light" : "low_fps";
export const cameraHint = (code: number | null) => failures[cameraFailure(code)];
const tooLong = "Took too long. Start a new check.";

export class Controller {
  private tone = new Tone();
  private retries = 0;
  private faceRestarted = false;
  private state: Snapshot;
  private turnsChoiceMade: boolean;
  private listeners = new Set<() => void>();
  private active?: RealSignal;
  private session?: symbol;
  private proposal?: Pick<StagingProposal, "id" | "requirePresence">;
  private reviewedAt = 0;
  private needsReview = false;
  private nonce?: string;
  private missingSince?: number;
  private closure = new ClosureTracker();
  private eyes = new EyeStep();
  private lastMesh = -Infinity;
  private delay = 0;
  private schedule: ReturnType<typeof planDelays> = [];
  private stepBudget = STEP_MS;
  private allowVirtualCamera = false;
  private invalidSince?: number;
  private eyeDue?: number;
  private dimSince?: number;
  private dimTimer?: ReturnType<typeof setTimeout>;
  private cap?: ReturnType<typeof setTimeout>;
  private capAt = Infinity;
  private sdkStarted = 0;
  private preflight = false;
  private previewTimer?: ReturnType<typeof setTimeout>;
  private captures: number[] = [];
  private forwardAfter = -Infinity;
  private previewSource?: RealSignal;
  private debug = false;
  private eyeTimer?: ReturnType<typeof setTimeout>;
  private missingTimer?: ReturnType<typeof setTimeout>;
  private started = 0;
  private firstGood?: number;
  private endsAt = 0;
  private plan?: Plan;
  private detect?: TurnStep;
  private stepTimer?: ReturnType<typeof setTimeout>;
  private latestFrame: Pick<SignalSample, "landmarks" | "frameWidth"> = {};
  private recordingLog: string[] = [];
  private pulseReady = false;
  private pulseSince?: number;
  private lastPulseAt?: number;
  private deadline?: ReturnType<typeof setTimeout>;
  private clock?: ReturnType<typeof setInterval>;
  private lastNote?: string;
  private preview?: HTMLVideoElement;
  private glasses?: GlassesWindow;
  private detachPreview?: () => void;
  private recording?: Recording;

  constructor(private sources: Sources) {
    const preference = savedTurnsOnly();
    this.state = initial(preference);
    this.turnsChoiceMade = preference !== undefined;
  }
  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  private update(patch: Partial<Snapshot>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  private log(message: string) {
    const entry = `${((Date.now() - this.started) / 1000).toFixed(1)}s  ${message}`;
    if (this.state.recordEnabled) this.recordingLog.push(entry);
    this.update({ log: [entry, ...this.state.log].slice(0, 12) });
  }
  configure(config: { realAvailable: boolean; record?: boolean; debug?: boolean; allowVirtualCamera?: boolean }) {
    this.debug = config.debug === true;
    this.allowVirtualCamera = this.debug && config.allowVirtualCamera === true;
    const available = config.realAvailable && !!this.sources.real;
    this.update({ recordEnabled: !!config.record, real: this.state.real && available, available, unavailable: !available });
  }
  review(proposal: Pick<StagingProposal, "id" | "requirePresence">, highValue = !!proposal.requirePresence) {
    this.close();
    this.update({ offerTurns: false });
    this.proposal = proposal;
    this.reviewedAt = Date.now();
    this.needsReview = highValue;
  }
  private pause() {
    this.finish("Attention pause");
    const retryAt = Date.now() + 10_000;
    this.update({ phase: "paused", attention: "low", retryAt, remaining: 10_000,
      notice: "Not now: take a second look", error: false });
    this.clock = setInterval(() => {
      const remaining = Math.max(0, retryAt - Date.now());
      if (!remaining) clearInterval(this.clock);
      this.update({ remaining });
    }, 250);
  }
  setTurnsOnly(turnsOnly: boolean) {
    this.turnsChoiceMade = true;
    try { globalThis.localStorage?.setItem(turnsKey, turnsOnly ? "1" : "0"); } catch { /* session only */ }
    this.update({ turnsOnly, offerTurns: false });
  }
  switchToTurns = () => {
    const real = this.state.real;
    this.close();
    this.setTurnsOnly(true);
    this.selectReal(real);
    this.start();
  };
  selectReal(real: boolean) {
    if (this.state.phase === "idle" || this.state.phase === "approved" || this.state.phase === "rejected") {
      if (this.state.previewOnly) this.close();
      this.update({ real: real && this.state.available, error: false, notice: "" });
    }
  }
  attachPreview(video: HTMLVideoElement, stream: MediaStream) {
    if (stream !== this.state.stream) return;
    this.detachPreview?.();
    this.preview = video;
    video.srcObject = stream;
    void video.play().catch(() => {});
    let frame: number | undefined;
    let frames = 0;
    let since = performance.now();
    let mediaStart: number | undefined;
    const tick = (now: number, metadata?: VideoFrameCallbackMetadata) => {
      if (!this.session || this.detachPreview !== detach) return;
      // Use presented media time where available so a requested 30 fps
      // track cannot qualify a camera actually delivering 17 fps.
      if (metadata && mediaStart === undefined) {
        mediaStart = metadata.mediaTime;
        frames = 0;
      } else frames++;
      const elapsed = metadata && mediaStart !== undefined ? (metadata.mediaTime - mediaStart) * 1000 : now - since;
      if (elapsed >= 1000 && !this.captures.length) {
        this.update({ fps: Math.round(100_000 * frames / elapsed) / 100 });
        this.checkPreflight();
        if (this.state.dim && this.session) this.pauseForLight(this.state.code, Date.now());
        frames = 0;
        since = now;
        mediaStart = metadata?.mediaTime;
      }
      if (this.detachPreview === detach) frame = video.requestVideoFrameCallback(tick);
    };
    const detach = () => {
      if (this.detachPreview !== detach) return;
      this.detachPreview = undefined;
      if (frame !== undefined) video.cancelVideoFrameCallback(frame);
      this.preview = undefined;
      video.srcObject = null;
    };
    this.detachPreview = detach;
    frame = video.requestVideoFrameCallback?.(tick);
    return detach;
  }
  private failStep(reason: Failure, notice = failures[reason]) {
    this.update({ reason });
    this.failCheck(notice);
  }
  private timingMiss(reason: Exclude<Failure, "face_lost" | "low_light" | "low_fps">) {
    if (this.state.challenge === "close-eyes") this.update({ offerTurns: true });
    const pauseMs = 1500;
    if (this.retries >= 3 || Date.now() + pauseMs >= this.capAt) return this.failStep(reason);
    clearTimeout(this.stepTimer);
    clearTimeout(this.eyeTimer);
    this.eyeDue = undefined;
    this.detect = undefined;
    if (this.state.challenge === "close-eyes") this.closure.excludeThrough(Date.now() * 1000);
    this.update({ reason, retryMessage: failures[reason], challenge: null, turnNow: false,
      closing: false, openEyes: false, holding: false, turned: false, returning: false });
    // Use spare session time for retries without moving either hard deadline.
    this.setWindow(this.capAt);
    this.stepTimer = setTimeout(() => this.prompt(false, true), pauseMs);
  }
  private lostFace = () => {
    if (!this.state.challenge) return this.pause();
    if (this.faceRestarted || this.retries >= 3 || this.state.turnNow || this.state.closing) return this.failStep("face_lost");
    this.faceRestarted = true;
    this.missingSince = Date.now();
    clearTimeout(this.missingTimer);
    this.latestFrame = {};
    this.prompt(false, true);
    this.update({ reason: "face_lost", holding: true });
    this.missingTimer = setTimeout(this.lostFace, 1001);
  };
  private failCheck(notice: string, previewOnly = false) {
    this.finish(notice, previewOnly ? "live" : "off");
    if (previewOnly) {
      this.previewTimer = setTimeout(() => {
        this.releasePreview();
        this.update({ previewOnly: false, notice: "Camera turned off. Press Start check to try again." });
      }, SESSION_MS);
    }
    this.update({ phase: "idle", challenge: null, remaining: 0, dim: false, notice, previewOnly, error: true, timedOut: true });
  }
  private beginPreflight() {
    if (this.cap !== undefined || !this.state.real) return;
    this.sdkStarted = Date.now();
    this.capAt = this.sdkStarted + SESSION_MS;
    this.cap = setTimeout(() => this.failCheck(tooLong), SESSION_MS);
    this.preflight = true;
    this.setWindow(Date.now() + 6000);
  }
  private setWindow(end: number) {
    this.endsAt = Math.min(this.capAt, end);
    clearTimeout(this.deadline);
    const remaining = this.endsAt - Date.now();
    this.deadline = setTimeout(this.expireMeasurement, remaining);
    this.update({ budget: remaining, remaining });
  }
  private checkPreflight() {
    if (!this.preflight || this.state.code !== 0 || !this.state.landmarks?.length || (this.state.fps ?? 0) < 24) return;
    if (Date.now() >= this.endsAt) return this.expireMeasurement();
    this.preflight = false;
    if (!this.proposal?.requirePresence) return this.beginCountdown();
    this.setWindow(this.capAt);
    void this.requestNonce(this.session!, this.proposal.id);
  }
  private async requestNonce(session: symbol, id: string) {
    try {
      const result = await this.sources.presence!.startPresence(id, this.state.turnsOnly);
      if ("limited" in result) {
        if (this.session === session) {
          this.failCheck(result.limited ? "Too many live checks. Wait two minutes, then try again."
            : "PulseGate is busy. Try again in a moment.");
        }
        return;
      }
      if (this.session !== session) return this.abandon(id, result.nonce, []);
      this.nonce = result.nonce;
      if (result.expiresAt !== undefined && result.expiresAt < this.capAt) {
        this.capAt = result.expiresAt;
        clearTimeout(this.cap);
        this.cap = setTimeout(() => this.failCheck(tooLong), this.capAt - Date.now());
      }
      if (result.plan?.length !== 3) return this.presenceFailed(session);
      this.plan = result.plan;
      this.update({ approverName: result.approverName ?? "" });
      if (Date.now() >= this.capAt) return this.failCheck(tooLong);
      this.beginCountdown();
    } catch { this.presenceFailed(session); }
  }
  chooseTurnsOnly = (value: boolean) => {
    if (!this.state.glassesHint) return;
    this.setTurnsOnly(value);
    this.update({ glassesHint: false });
  };
  private beginCountdown() {
    this.glasses = this.state.real && !this.state.turnsOnly && !this.turnsChoiceMade ? new GlassesWindow() : undefined;
    this.firstGood = Date.now();
    this.setWindow(measurementDeadline(this.state.real ? this.sdkStarted : this.started, this.firstGood));
    this.countdown();
  }
  private expireMeasurement = () => {
    if (Date.now() >= this.capAt) return this.failCheck(tooLong);
    if (this.preflight) {
      const { code, fps, stream, landmarks } = this.state;
      if (!landmarks?.length || code === 1) return this.failStep("face_lost", "Can't see a face. Center your face in the frame.");
      if (code === 5) return this.failCheck(dark, !!stream);
      if (code === 11 || (fps ?? 0) < 24) {
        this.update({ reason: "low_fps" });
        return this.failCheck(`The camera is sending too few frames (${Math.round(fps ?? 0)} fps). Turn on a light facing you, or close other apps that use the camera.`, !!stream);
      }
      return this.failCheck("Center your face in the frame.");
    }
    if (this.state.dim) return this.failStep(cameraFailure(this.state.code));
    if (this.state.challenge) return this.timeoutStep();
    const notice = this.firstGood === undefined ? "Couldn't get a clear view. Start a new check."
      : "The measurement window ended. Start a new check.";
    if (this.closure.low(Date.now() - this.started)) return this.pause();
    this.finish(notice);
    this.update({ phase: "idle", real: false, remaining: 0, notice });
  };
  private expireDecision = () => {
    clearInterval(this.clock);
    clearTimeout(this.deadline);
    this.releasePreview();
    this.update({ phase: "idle", real: false, remaining: 0,
      notice: "Live check expired. Start a new check." });
  };
  releasePreview = () => {
    clearTimeout(this.previewTimer);
    this.previewSource?.stop();
    this.previewSource = undefined;
    this.detachPreview?.();
    if (this.state.stream) this.update({ stream: null });
  };
  private verify = () => {
    if (Date.now() >= this.endsAt) return this.expireMeasurement();
    if (this.closure.low(Date.now() - this.started)) return this.pause();
    const nonce = this.nonce;
    this.nonce = undefined;
    this.finish("Live presence signal detected", "still");
    if (this.proposal?.requirePresence) {
      const session = Symbol();
      this.session = session;
      this.releasePreview();
      this.update({ phase: "submitting" });
      const completedAt = Date.now();
      void this.sources.presence!.finishPresence({ id: this.proposal.id, nonce: nonce!, result: {
        method: "smartspectra", liveSignal: true, challenge: this.state.completed, completedAt, attention: this.state.attention,
      } }).then(({ expiresAt }) => {
        if (this.session !== session) return;
        this.session = undefined;
        this.openDecision(expiresAt);
      }).catch(() => this.presenceFailed(session));
      return;
    }
    this.openDecision(Date.now() + 60_000);
  };
  private presenceFailed(session: symbol) {
    if (this.session !== session) return;
    this.close();
    this.update({ error: true, notice: "Live check unavailable. Check the companion link and try again." });
  }
  private openDecision(expiresAt: number) {
    const remaining = expiresAt - Date.now();
    if (!(remaining > 0)) return this.expireDecision();
    this.endsAt = expiresAt;
    this.deadline = setTimeout(this.expireDecision, remaining);
    this.clock = setInterval(() => this.update({ remaining: Math.max(0, this.endsAt - Date.now()) }), 250);
    this.update({ phase: "verified", remaining });
  }
  private countdown = () => {
    const remaining = COUNTDOWN_MS - (Date.now() - this.firstGood!);
    if (remaining <= 0) return this.prompt();
    this.update({ countdown: Math.ceil(remaining / 1000) });
    this.stepTimer = setTimeout(this.countdown, Math.min(1000, remaining));
  };
  private prompt(fallback = false, restart = false) {
    if (Date.now() >= this.capAt) return this.failCheck(tooLong);
    if (restart) this.retries++;
    const step = this.state.completed.length;
    this.glasses = undefined;
    this.plan ??= pickPlan(this.sources.rng, this.state.turnsOnly);
    this.invalidSince = undefined;
    this.eyeDue = undefined;
    clearTimeout(this.eyeTimer);
    if (this.state.challenge === "close-eyes") this.closure.excludeThrough(Date.now() * 1000);
    if (fallback) {
      if (this.nonce) {
        if (!this.faceRestarted && !this.state.closing) return this.lostFace();
        return this.failStep("face_lost", "We couldn’t see your eyes clearly. Start a new check.");
      }
      this.log("Eye step unavailable. Switching to a turn.");
      const other = this.plan[step ? step - 1 : 1];
      this.plan[step] = other === "turn-left" ? "turn-right" : "turn-left";
      if (step === 1) this.plan[2] = other;
    }
    const challenge = this.plan[step];
    if (!this.schedule.length || restart || fallback) {
      const prefix = this.schedule.slice(0, step);
      const remaining = prefix.reduce((cap, pair) => cap - pair.primary - pair.secondary, delayCapMs);
      this.schedule = prefix.concat(planDelays(this.plan.slice(step), this.sources.rng, remaining));
    }
    this.delay = this.schedule[step].primary;
    const extraDelay = this.schedule[step].secondary;
    // Long pairs of draws can use spare time within the check deadline.
    this.stepBudget = Math.max(STEP_MS, this.delay + extraDelay + stepOverheadMs);
    this.active?.holdCrop?.(challenge !== "close-eyes");
    this.detect = challenge === "close-eyes" ? undefined :
      new TurnStep(challenge, this.delay, restart ? {} : this.latestFrame, step && !restart ? this.lastMesh / 1000 : undefined,
        !!this.plan[step + 1]?.startsWith("turn-"), extraDelay);
    const cue = challenge === "close-eyes" ? challenge : "turn";
    this.update({ challenge: cue, retryMessage: "", promptedAt: Date.now() - this.started, countdown: 0,
      returning: false, turnNow: false, closing: false, holding: false, turned: false, reason: null, openEyes: false, fallback });
    this.log(`Step ${step + 1} of 3: ${cue}`);
    clearTimeout(this.stepTimer);
    if (this.state.real && challenge === "close-eyes") {
      this.eyes.begin(this.delay, extraDelay);
      this.eyeDue = Date.now() + 3000;
      this.armEyeTimer();
    }
    if (this.state.real) {
      this.stepTimer = setTimeout(() => this.timeoutStep(), this.stepBudget);
    } else {
      // Keep the two-second simulation, including a tone for each eye cue.
      if (challenge === "close-eyes") {
        this.eyeTimer = setTimeout(() => {
          this.tone.play(0, performance.now());
          this.update({ closing: true });
        }, 500);
      }
      this.stepTimer = setTimeout(() => {
        this.tone.play(0, performance.now());
        this.update(challenge === "close-eyes" ? { openEyes: true } : { challenge, turnNow: true });
        this.stepTimer = setTimeout(() => this.completeStep(1000), 1000);
      }, 1000);
    }
  }
  private armEyeTimer() {
    clearTimeout(this.eyeTimer);
    if (this.eyeDue !== undefined) {
      this.eyeTimer = setTimeout(() => this.eyes.cued ? this.timeoutStep() : this.prompt(true), this.eyeDue - Date.now());
    }
  }
  private pauseForLight(code: number | null, now: number) {
    if (this.dimSince === undefined) {
      if (code !== 11 && code !== 5 && (this.state.fps ?? 24) >= 24) return false;
      this.dimSince = now;
      this.eyes.gap();
      this.pulseReady = false;
      this.lastPulseAt = this.pulseSince = undefined;
      clearTimeout(this.stepTimer);
      clearTimeout(this.eyeTimer);
      this.dimTimer = setTimeout(() => this.failStep(cameraFailure(this.state.code)), 5000);
      this.update({ dim: true });
      // Suspend the normal measurement deadline, but leave the SDK cap armed.
      clearTimeout(this.deadline);
    }
    const delay = now - this.dimSince;
    if (delay >= 5000) {
      this.failStep(cameraFailure(this.state.code));
      return true;
    }
    if (code !== 0 || (this.state.fps ?? 0) < 24) return true;
    clearTimeout(this.dimTimer);
    this.dimSince = undefined;
    this.invalidSince = undefined;
    this.update({ dim: false, promptedAt: this.state.promptedAt + delay });
    this.stepTimer = setTimeout(() => this.timeoutStep(), this.stepBudget - (now - this.started - this.state.promptedAt));
    if (this.eyeDue !== undefined) {
      this.eyeDue += delay;
      this.armEyeTimer();
    }
    this.setWindow(this.endsAt + delay);
    return false;
  }
  private timeoutStep() {
    const { challenge } = this.state;
    const { ready, longestMs, reopened, cued } = this.eyes;
    if (this.debug) console.debug(`presence step failed: ${challenge} timeout (baseline=${ready}, longestMs=${Math.round(longestMs)}, reopened=${reopened})`);
    if (this.closure.low(Date.now() - this.started)) return this.pause();
    if (this.missingSince !== undefined) return this.lostFace();
    this.timingMiss(challenge === "close-eyes" && cued ? "reopened_late" : "too_slow");
  }
  private completeStep(reactionMs: number) {
    const { challenge, completed, promptedAt } = this.state;
    if (!challenge || challenge === "turn") return;
    clearTimeout(this.stepTimer);
    clearTimeout(this.eyeTimer);
    this.log(`Completed ${challenge} in ${((Date.now() - this.started - promptedAt) / 1000).toFixed(1)}s`);
    this.detect = undefined;
    this.update({ challenge: null, offerTurns: false, turnNow: false, completed: [...completed, { action: challenge, side: sideOf(challenge), cueDelayMs: this.delay, reactionMs }] });
    if (this.state.completed.length < 3) this.prompt();
    else {
      this.active?.holdCrop?.(false);
      this.checkVerification();
    }
  }
  private checkVerification() {
    if (this.missingSince === undefined && this.pulseReady && this.state.completed.length === 3 &&
        this.lastPulseAt !== undefined && Date.now() - this.lastPulseAt <= 1500) this.verify();
  }
  private onSample(s: SignalSample) {
    const arrival = performance.now();
    const now = Date.now();
    const code = s.validationCode ?? null;
    if (now >= this.capAt || (!this.state.dim && now >= this.endsAt)) return this.expireMeasurement();
    const eyeStep = this.state.challenge === "close-eyes";
    if (eyeStep || (this.state.real && this.firstGood === undefined)) {
      // Discard delayed BLINKING packets too, including across step boundaries.
      this.closure.excludeThrough(now * 1000);
    } else {
      for (const b of s.blinking ?? []) {
        if (typeof b.detected === "boolean" && Number.isSafeInteger(b.timestamp) &&
            b.timestamp >= this.started * 1000 && b.timestamp <= now * 1000) this.closure.observe(b);
      }
    }
    if (this.closure.sustained) return this.pause();
    const detector = this.detect;
    const turn = !!this.state.challenge && this.state.challenge !== "close-eyes";
    if (s.note && s.note !== this.lastNote) {
      this.lastNote = s.note;
      this.log(`auto: ${s.note}`);
    }
    if (s.status && this.state.status !== s.status) this.log(`SDK ${s.status}`);
    if (code !== null && code !== this.state.code) this.log(`${s.validation}: ${HINTS[code] ?? code}`);
    this.recording?.sample(s);
    const stableAt = s.freshPulse ? (s.pulseStable === false ? null : now - this.started) : this.state.stableAt;
    const stamp = s.landmarkTimestamp;
    const packetEnd = stamp !== undefined && (s.landmarkPacketEnd === undefined || stamp >= s.landmarkPacketEnd);
    if (this.state.real && packetEnd && Number.isSafeInteger(stamp)) this.tone.observe(stamp / 1000, arrival);
    let fps = s.fps ?? this.state.fps;
    // SDK capture times are microseconds. Count distinct frames, even in a batched packet.
    if (s.fps === undefined && stamp !== undefined && Number.isSafeInteger(stamp) &&
        stamp > (this.captures.at(-1) ?? -Infinity)) {
      this.captures.push(stamp);
      while (this.captures.length > 2 && stamp - this.captures[1] >= 1_000_000) this.captures.shift();
      const span = stamp - this.captures[0];
      fps = span >= 1_000_000 ? Math.round(100_000_000 * (this.captures.length - 1) / span) / 100 : null;
    }
    if (code === 17) this.forwardAfter = now + 500;
    this.update({ stableAt, code, fps,
      status: s.status ?? this.state.status, landmarks: s.landmarks, lastData: now - this.started });
    if (this.state.real && this.firstGood === undefined) {
      if (code !== null) this.beginPreflight();
      this.checkPreflight();
      if (this.firstGood === undefined) return;
    } else if (!this.state.real && this.firstGood === undefined && code === 0) this.beginCountdown();
    if (this.missingSince !== undefined && now - this.missingSince > 1000) return this.lostFace();
    if (code === 1 || s.landmarks?.length === 0) {
      if (this.missingSince === undefined) {
        this.missingSince = now;
        clearTimeout(this.missingTimer);
        this.missingTimer = setTimeout(this.lostFace, 1001);
      }
    } else if (code === 0 || s.landmarks?.length) {
      clearTimeout(this.missingTimer);
      if (this.state.reason === "face_lost") this.update({ holding: false, reason: null });
      this.missingSince = undefined;
    }
    if (this.missingSince !== undefined) {
      this.eyes.gap();
      this.pulseReady = false;
      this.lastPulseAt = this.pulseSince = undefined;
      return;
    }
    if (this.state.real && this.state.challenge && this.pauseForLight(code, now)) return;
    const turnGrace = turn && (code === 3 || code === 4 || (code !== null && code >= 13 && code <= 17));
    if ((code !== 0 && !turnGrace) || s.pulseBpm === null || (this.lastPulseAt !== undefined && now - this.lastPulseAt > 1500)) {
      this.pulseReady = false;
      this.pulseSince = undefined;
      this.lastPulseAt = undefined;
    }
    if (code === 0 && s.freshPulse && s.pulseBpm !== null) {
      this.lastPulseAt = now;
      this.pulseSince ??= now;
      if (now - this.pulseSince >= 2000) this.pulseReady = true;
    }
    if (this.state.challenge && now - this.started - this.state.promptedAt >= this.stepBudget) return this.timeoutStep();
    if (eyeStep && code !== 0) this.eyes.gap();
    if (this.state.real && s.landmarks && stamp !== undefined && Number.isSafeInteger(stamp) && stamp > this.lastMesh) {
      this.lastMesh = stamp;
      this.latestFrame = { landmarks: s.landmarks, frameWidth: s.frameWidth };
      // Only the newest capture in a packet can coincide with an audible cue.
      const play = (ms: number) => this.tone.play(ms, arrival, this.debug);
      const pair = code === 0 ? eyeRatios(s) : undefined;
      if (pair && this.glasses && this.state.countdown) {
        // Only the latest mesh in a batch corresponds to the current preview.
        this.glasses.observe(pair, packetEnd && this.preview ? this.glasses.previewEdge(this.preview, s) : undefined);
        if (this.glasses.scores().likelyGlasses) {
          this.glasses = undefined;
          this.update({ glassesHint: true });
        }
      }
      if (eyeStep) {
        if (!pair) {
          this.eyes.gap();
          this.invalidSince ??= now;
          if (!this.eyes.cued && now - this.invalidSince >= 1000) this.prompt(true);
          return;
        }
        this.invalidSince = undefined;
        this.eyes.observe(pair, stamp / 1000, faceHeight(s), packetEnd, play);
        if (this.eyes.failure) return this.timingMiss(this.eyes.failure);
        if (this.eyes.closing && !this.state.closing) this.update({ glassesHint: false, closing: true });
        if (this.eyes.ready && !this.state.openEyes) {
          this.eyeDue = undefined;
          clearTimeout(this.eyeTimer);
          if (this.eyes.cued) {
            // Wall-clock backstop for a stalled stream. SDK frames decide validity.
            this.eyeDue = now + 3000;
            this.armEyeTimer();
            this.update({ openEyes: true });
          }
        }
        if (this.eyes.reopened) return this.completeStep(this.eyes.reactionMs!);
      } else if ((this.state.countdown || turn) && pair && now >= this.forwardAfter) this.eyes.calibrate(pair, faceHeight(s));
      if (detector && (code === 0 || turnGrace)) {
        const result = detector.observe(s, stamp / 1000, packetEnd, play);
        const holding = detector.holding || detector.relaxed;
        if (this.state.holding !== holding) this.update({ holding });
        switch (result) {
          case undefined: break;
          case "hold": this.update({ turned: true }); break;
          case "anticipated_turn": case "too_slow": case "wrong_side": case "early_return":
            return this.timingMiss(result);
          case "cue":
            this.update({ glassesHint: false, challenge: detector.action, turnNow: true, reason: null });
            break;
          case "return": this.update({ returning: true }); break;
          case "done": return this.completeStep(detector.reactionMs!);
        }
      }
    }
    this.checkVerification();
  }
  start() {
    if (this.session || this.state.phase === "verified" || Date.now() < this.state.retryAt) return;
    clearInterval(this.clock);
    this.releasePreview();
    this.update({ phase: "consent", previewOnly: false, completed: [], challenge: null, timedOut: false, error: false, notice: "" });
  }
  async continueCheck() {
    if (this.state.phase !== "consent") return;
    if (this.needsReview && Date.now() - this.reviewedAt < 3000) return this.pause();
    const { available, unavailable, real, recordEnabled } = this.state;
    const session = Symbol();
    this.session = session;
    if (this.proposal?.requirePresence && (!real || !this.sources.presence)) return this.presenceFailed(session);
    this.tone.prepare();
    this.started = Date.now();
    this.closure = new ClosureTracker();
    this.eyes = new EyeStep();
    this.lastMesh = -Infinity;
    this.captures = [];
    this.forwardAfter = -Infinity;
    this.latestFrame = {};
    this.capAt = Infinity;
    this.dimSince = undefined;
    this.lastNote = undefined;
    this.firstGood = undefined;
    this.plan = undefined;
    this.schedule = [];
    this.retries = 0;
    this.faceRestarted = false;
    this.detect = undefined;
    this.pulseReady = false;
    this.recordingLog = [];
    this.endsAt = this.started + 15_000;
    this.deadline = setTimeout(this.expireMeasurement, 15_000);
    this.update({ ...initial(this.state.turnsOnly), phase: "waiting", budget: 15_000, remaining: 15_000, available, unavailable, real, recordEnabled, wasReal: real, starting: real });
    this.log(real ? "Real check started" : "Mock check started");
    this.clock = setInterval(() => this.update({ elapsed: Date.now() - this.started, remaining: Math.max(0, this.endsAt - Date.now()) }), 250);
    const sample = (s: SignalSample) => { if (this.session === session) this.onSample(s); };
    if (!real) {
      this.sources.mock.start(sample);
      return;
    }
    const fail = (detail?: string) => {
      if (this.session !== session) return;
      if (detail === "virtual-camera") return this.failCheck("This camera looks like a virtual camera. Use your computer's built-in or USB camera.");
      if (this.state.dim) return this.failStep(cameraFailure(this.state.code));
      if (this.preflight && (this.state.code === 5 || this.state.code === 11 || (this.state.fps ?? 24) < 24)) return this.expireMeasurement();
      this.finish("Measurement unavailable");
      this.update({ phase: "idle", real: false, unavailable: true, error: true,
        notice: this.proposal?.requirePresence ? "Camera unavailable. Try again or dismiss this request."
          : "Real measurement unavailable. Start a new check to simulate." });
    };
    try {
      this.active = this.sources.real!();
      await this.active.start(sample, fail, (stream, virtual = false) => {
        if (this.session !== session) return;
        this.beginPreflight();
        const settings = stream.getVideoTracks()[0]?.getSettings();
        const resolution = settings ? `${settings.width ?? "?"} × ${settings.height ?? "?"} @ ${settings.frameRate?.toFixed(0) ?? "?"} fps requested` : "";
        this.update({ stream, resolution, virtual });
        this.log(`Camera opened ${resolution}`);
        if (this.state.recordEnabled) {
          this.recording = this.sources.record?.(stream, this.started);
          if (this.recording) this.log(`Recording to folder ${this.recording.id}`);
        }
      }, this.allowVirtualCamera);
      if (this.session === session) this.update({ starting: false });
    } catch { fail(); }
  }
  private abandon(id: string, nonce: string, challenge: Snapshot["completed"]) {
    // A low result spends the nonce. The server also blocks older passes at issuance.
    void this.sources.presence!.finishPresence({ id, nonce, result: {
      method: "smartspectra", liveSignal: false, attention: "low", challenge, completedAt: Date.now(),
    } }).catch(() => {});
  }
  private finish(reason: string, preview: "off" | "still" | "live" = "off") {
    if (!this.session) return;
    this.session = undefined;
    this.glasses = undefined;
    this.tone.close();
    clearTimeout(this.cap);
    this.cap = undefined;
    clearTimeout(this.dimTimer);
    this.preflight = false;
    this.detect = undefined;
    if (this.nonce) {
      this.abandon(this.proposal!.id, this.nonce, this.state.completed);
      this.nonce = undefined;
    }
    clearTimeout(this.missingTimer);
    this.missingSince = undefined;
    clearTimeout(this.stepTimer);
    clearTimeout(this.eyeTimer);
    clearTimeout(this.deadline);
    clearInterval(this.clock);
    this.lastPulseAt = undefined;
    this.pulseSince = undefined;
    this.log(reason);
    try {
      this.recording?.stop([...this.recordingLog].reverse(), this.state.resolution, this.state.fps);
    } catch {
      this.log("Recording could not be finalized");
    }
    this.recording = undefined;
    if (preview === "off") this.releasePreview();
    if (preview === "live" && this.active?.stopProcessing) {
      this.active.stopProcessing();
      this.previewSource = this.active;
    } else this.active?.stop();
    this.active = undefined;
    this.sources.mock.stop();
    this.update({ glassesHint: false, starting: false, elapsed: Date.now() - this.started });
  }
  answer = (response: ApprovalResponse) => {
    if (this.state.phase === "verified" && Date.now() >= this.endsAt) this.expireDecision();
    if (response.id !== request.approval.id || (response.approved && this.state.phase !== "verified")) return;
    if (this.state.phase === "approved" || this.state.phase === "rejected") return;
    this.clearDecision();
    this.finish(response.approved ? "Approved" : "Rejected");
    if (this.state.previewOnly) this.close();
    this.update({ phase: response.approved ? "approved" : "rejected", real: false, error: false, notice: "" });
  };
  private clearDecision() {
    if (this.state.phase !== "verified" && this.state.phase !== "paused") return;
    clearTimeout(this.deadline);
    clearInterval(this.clock);
    this.releasePreview();
  }
  close = () => {
    if (this.state.previewOnly) {
      this.releasePreview();
      this.update({ previewOnly: false, notice: "", error: false, timedOut: false });
    }
    if (this.state.phase === "consent") {
      this.update({ phase: "idle", notice: "" });
      return;
    }
    if (!this.session && this.state.phase !== "verified" && this.state.phase !== "paused") return;
    this.clearDecision();
    this.finish("Check cancelled");
    this.releasePreview();
    this.update({ phase: "idle", real: false, retryAt: 0, notice: "" });
  };
}
