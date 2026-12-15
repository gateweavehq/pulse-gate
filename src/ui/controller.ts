import type { GateState, RealSignal, SignalSample, StagingProposal } from "../types";
import { ClosureTracker, EyeStep, eyeRatios, STEP_MS, detectTurn, pickPlan, type Action } from "../liveness";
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

const initial = () => ({
  stableAt: null as number | null,
  attention: "ok" as "ok" | "low", retryAt: 0,
  phase: "idle" as GateState, real: false, available: false, unavailable: true,
  remaining: 0, budget: 0, notice: "", error: false, starting: false, elapsed: 0, recordEnabled: false,
  stream: null as MediaStream | null, code: null as number | null, status: "",
  resolution: "", fps: null as number | null, lastData: null as number | null,
  landmarks: undefined as SignalSample["landmarks"],
  challenge: null as Action | null, completed: [] as { action: Action; duration: number }[], promptedAt: 0,
  countdown: 0, openEyes: false, returning: false, fallback: false, timedOut: false,
  log: [] as string[], wasReal: false,
});
export type Snapshot = ReturnType<typeof initial>;
export const running = (s: Snapshot) => s.phase === "waiting";

export const measurementDeadline = (started: number, firstGood: number) =>
  Math.min(started + 45_000, firstGood + 30_000);

export class Controller {
  private state = initial();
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
  private lastMesh = 0;
  private cueAt?: number;
  private unusableMesh = false;
  private debug = false;
  private eyeTimer?: ReturnType<typeof setTimeout>;
  private missingTimer?: ReturnType<typeof setTimeout>;
  private started = 0;
  private firstGood?: number;
  private endsAt = 0;
  private plan?: [Action, Action];
  private detect?: ReturnType<typeof detectTurn>;
  private stepTimer?: ReturnType<typeof setTimeout>;
  private latestFrame: Pick<SignalSample, "landmarks" | "frameWidth"> = {};
  private recordingLog: string[] = [];
  private pulseReady = false;
  private pulseSince?: number;
  private lastPulseAt?: number;
  private deadline?: ReturnType<typeof setTimeout>;
  private clock?: ReturnType<typeof setInterval>;
  private lastNote?: string;
  private detachPreview?: () => void;
  private recording?: Recording;

  constructor(private sources: Sources) {}
  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  private update(patch: Partial<Snapshot>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(fn => fn());
  }
  private log(message: string) {
    const entry = `${((Date.now() - this.started) / 1000).toFixed(1)}s  ${message}`;
    if (this.state.recordEnabled) this.recordingLog.push(entry);
    this.update({ log: [entry, ...this.state.log].slice(0, 12) });
  }
  configure(config: { realAvailable: boolean; record?: boolean; debug?: boolean }) {
    this.debug = config.debug === true;
    const available = config.realAvailable && !!this.sources.real;
    this.update({ recordEnabled: !!config.record, real: this.state.real && available, available, unavailable: !available });
  }
  review(proposal: Pick<StagingProposal, "id" | "requirePresence">, highValue = !!proposal.requirePresence) {
    this.close();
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
  selectReal(real: boolean) {
    if (this.state.phase === "idle" || this.state.phase === "approved" || this.state.phase === "rejected") {
      this.update({ real: real && this.state.available, error: false, notice: "" });
    }
  }
  attachPreview(video: HTMLVideoElement, stream: MediaStream) {
    if (stream !== this.state.stream) return;
    this.detachPreview?.();
    video.srcObject = stream;
    void video.play().catch(() => {});
    let frame: number | undefined;
    let frames = 0;
    let since = performance.now();
    const tick = (now: number) => {
      if (!this.session) return;
      frames++;
      if (now - since >= 1000) {
        this.update({ fps: Math.round(1000 * frames / (now - since)) });
        frames = 0;
        since = now;
      }
      if (this.detachPreview === detach) frame = video.requestVideoFrameCallback(tick);
    };
    const detach = () => {
      if (this.detachPreview !== detach) return;
      this.detachPreview = undefined;
      if (frame !== undefined) video.cancelVideoFrameCallback(frame);
      video.srcObject = null;
    };
    this.detachPreview = detach;
    frame = video.requestVideoFrameCallback?.(tick);
    return detach;
  }
  private expireMeasurement = () => {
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
      notice: "Presence check expired. Start a new check." });
  };
  releasePreview = () => {
    this.detachPreview?.();
    if (this.state.stream) this.update({ stream: null });
  };
  private verify = () => {
    if (Date.now() >= this.endsAt) return this.expireMeasurement();
    if (this.closure.low(Date.now() - this.started)) return this.pause();
    const nonce = this.nonce;
    this.nonce = undefined;
    this.finish("Live presence signal detected", true);
    if (this.proposal?.requirePresence) {
      const session = this.session = Symbol();
      this.releasePreview();
      this.update({ phase: "submitting" });
      const completedAt = Date.now();
      void this.sources.presence!.finishPresence({ id: this.proposal.id, nonce: nonce!, result: {
        method: "smartspectra", liveSignal: true, challenge: this.state.completed, completedAt, attention: this.state.attention,
      } }).then(({ expiresAt }) => {
        if (this.session !== session) return;
        this.session = undefined;
        this.openDecision(Math.min(expiresAt, completedAt + 60_000));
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
    const remaining = 3000 - (Date.now() - this.firstGood!);
    if (remaining <= 0) return this.prompt();
    this.update({ countdown: Math.ceil(remaining / 1000) });
    this.stepTimer = setTimeout(this.countdown, Math.min(1000, remaining));
  };
  private prompt(fallback = false) {
    const step = this.state.completed.length;
    this.plan ??= pickPlan(this.sources.rng);
    if (this.state.real && this.plan[step] === "close-eyes" && this.unusableMesh) fallback = true;
    clearTimeout(this.eyeTimer);
    if (this.state.challenge === "close-eyes") this.closure.excludeThrough(Date.now() * 1000);
    if (fallback) {
      this.log("Eye check unavailable. Switching to a turn.");
      const other = this.plan[1 - step];
      this.plan[step] = other === "turn-left" ? "turn-right" : "turn-left";
    }
    const challenge = this.plan[step];
    this.active?.holdCrop?.(challenge !== "close-eyes");
    this.detect = challenge === "close-eyes" ? undefined :
      detectTurn(challenge, this.latestFrame, () => this.update({ returning: true }));
    this.update({ challenge, promptedAt: Date.now() - this.started, countdown: 0,
      returning: false, openEyes: false, fallback });
    this.log(`Step ${step + 1} of 2: ${challenge}`);
    clearTimeout(this.stepTimer);
    if (this.state.real && challenge === "close-eyes") {
      this.eyes.begin();
      clearTimeout(this.missingTimer);
      this.missingSince = undefined;
      // Also cover a mesh stream that stops just after calibration.
      this.eyeTimer = setTimeout(() => this.prompt(true), 3000);
    }
    if (this.state.real) {
      this.stepTimer = setTimeout(() => this.timeoutStep(), STEP_MS);
    } else {
      // Simulate the intermediate cue as well as completion in camera-free mode.
      this.stepTimer = setTimeout(() => {
        this.update(challenge === "close-eyes" ? { openEyes: true } : { returning: true });
        this.stepTimer = setTimeout(() => this.completeStep(), 1000);
      }, 1000);
    }
  }
  private timeoutStep() {
    const { challenge } = this.state;
    const { ready, longestMs, reopened, cued } = this.eyes;
    if (this.debug) console.debug(`presence step failed: ${challenge} timeout (baseline=${ready}, longestMs=${Math.round(longestMs)}, reopened=${reopened})`);
    if (this.closure.low(Date.now() - this.started)) return this.pause();
    const side = challenge === "turn-left" ? "left" : "right";
    const notice = challenge === "close-eyes" ? (cued
      ? "Open your eyes when you hear the tone."
      : "We couldn't see your eyes close. Close them fully for a moment.")
      : `We didn't see the full turn. Turn your head ${side}, then look back at the camera.`;
    this.finish(notice);
    this.update({ phase: "idle", challenge: null, remaining: 0, notice, error: true, timedOut: true });
  }
  private completeStep() {
    const { challenge, completed, promptedAt } = this.state;
    if (!challenge) return;
    clearTimeout(this.stepTimer);
    clearTimeout(this.eyeTimer);
    const duration = Date.now() - this.started - promptedAt;
    this.log(`Completed ${challenge} in ${(duration / 1000).toFixed(1)}s`);
    this.detect = undefined;
    this.update({ challenge: null, completed: [...completed, { action: challenge, duration }] });
    if (completed.length === 0) this.prompt();
    else {
      this.active?.holdCrop?.(false);
      this.checkVerification();
    }
  }
  private checkVerification() {
    if (this.missingSince === undefined && this.pulseReady && this.state.completed.length === 2 &&
        this.lastPulseAt !== undefined && Date.now() - this.lastPulseAt <= 1500) this.verify();
  }
  private onSample(s: SignalSample) {
    const now = Date.now();
    const code = s.validationCode ?? null;
    if (now >= this.endsAt) return this.expireMeasurement();
    if (this.missingSince !== undefined && now - this.missingSince > 1000) return this.pause();
    const eyeStep = this.state.challenge === "close-eyes";
    if (!eyeStep && (code === 1 || s.landmarks?.length === 0)) {
      if (this.missingSince === undefined) {
        this.missingSince = now;
        this.missingTimer = setTimeout(() => this.pause(), 1001);
      }
    } else if (code === 0 || s.landmarks?.length) {
      clearTimeout(this.missingTimer);
      this.missingSince = undefined;
    }
    if (eyeStep) {
      // Discard delayed BLINKING packets too, including across step boundaries.
      this.closure.excludeThrough(now * 1000);
    } else {
      for (const b of s.blinking ?? []) {
        if (typeof b.detected === "boolean" && Number.isSafeInteger(b.timestamp) &&
            b.timestamp >= this.started * 1000 && b.timestamp <= now * 1000) this.closure.observe(b);
      }
    }
    if (this.closure.sustained) return this.pause();
    this.latestFrame = { landmarks: s.landmarks, frameWidth: s.frameWidth };
    const detector = this.detect;
    const turn = !!this.state.challenge && this.state.challenge !== "close-eyes";
    if (this.firstGood === undefined && code === 0) {
      this.firstGood = now;
      this.countdown();
      this.endsAt = measurementDeadline(this.started, now);
      clearTimeout(this.deadline);
      this.deadline = setTimeout(this.expireMeasurement, this.endsAt - now);
      this.update({ budget: this.endsAt - now, remaining: this.endsAt - now });
    }
    if (s.note && s.note !== this.lastNote) {
      this.lastNote = s.note;
      this.log(`auto: ${s.note}`);
    }
    if (s.status && this.state.status !== s.status) this.log(`SDK ${s.status}`);
    if (code !== null && code !== this.state.code) this.log(`${s.validation}: ${HINTS[code] ?? code}`);
    this.recording?.sample(s);
    const stableAt = s.freshPulse ? (s.pulseStable === false ? null : now - this.started) : this.state.stableAt;
    this.update({ stableAt, code,
      status: s.status ?? this.state.status, landmarks: s.landmarks, lastData: now - this.started });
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
    if (this.state.challenge && now - this.started - this.state.promptedAt >= STEP_MS) return this.timeoutStep();
    if (eyeStep && this.cueAt !== undefined && now - this.cueAt >= 3000) return this.timeoutStep();
    const stamp = s.landmarkTimestamp ?? now * 1000;
    if (this.state.real && code === 0 && s.landmarks && stamp > this.lastMesh) {
      this.lastMesh = stamp;
      const pair = eyeRatios(s);
      this.unusableMesh = !pair;
      if (eyeStep) {
        if (stamp < (this.cueAt ?? (this.started + this.state.promptedAt)) * 1000) return;
        if (!pair) return this.prompt(true);
        this.eyes.observe(pair, stamp / 1000);
        if (this.eyes.ready && this.cueAt === undefined) clearTimeout(this.eyeTimer);
        if (this.eyes.cued && this.cueAt === undefined) {
          this.cueAt = now;
          this.eyeTimer = setTimeout(() => this.timeoutStep(), 3000);
          this.update({ openEyes: true });
        }
        if (this.eyes.reopened) return this.completeStep();
      } else if (this.state.countdown && pair) this.eyes.calibrate(pair);
    }
    if (detector && (code === 0 || turnGrace) && detector(s)) this.completeStep();
    else this.checkVerification();
  }
  start() {
    if (this.session || this.state.phase === "verified" || Date.now() < this.state.retryAt) return;
    clearInterval(this.clock);
    this.update({ phase: "consent", completed: [], challenge: null, timedOut: false, error: false, notice: "" });
  }
  async continueCheck() {
    if (this.state.phase !== "consent") return;
    if (this.needsReview && Date.now() - this.reviewedAt < 3000) return this.pause();
    const { available, unavailable, real, recordEnabled } = this.state;
    const session = this.session = Symbol();
    if (this.proposal?.requirePresence) {
      if (!real || !this.sources.presence) return this.presenceFailed(session);
      this.update({ phase: "submitting", notice: "Preparing live check…", error: false });
      try {
        const id = this.proposal.id;
        const { nonce } = await this.sources.presence.startPresence(id);
        if (this.session !== session) return this.abandon(id, nonce, []);
        this.nonce = nonce;
      } catch { return this.presenceFailed(session); }
    }
    this.started = Date.now();
    this.closure = new ClosureTracker();
    this.eyes = new EyeStep();
    this.lastMesh = 0;
    this.cueAt = undefined;
    this.unusableMesh = false;
    this.lastNote = undefined;
    this.firstGood = undefined;
    this.plan = undefined;
    this.detect = undefined;
    this.pulseReady = false;
    this.recordingLog = [];
    this.endsAt = this.started + 15_000;
    this.deadline = setTimeout(this.expireMeasurement, 15_000);
    this.update({ ...initial(), phase: "waiting", budget: 15_000, remaining: 15_000, available, unavailable, real, recordEnabled, wasReal: real, starting: real });
    this.log(real ? "Real check started" : "Mock check started");
    this.clock = setInterval(() => this.update({ elapsed: Date.now() - this.started, remaining: Math.max(0, this.endsAt - Date.now()) }), 250);
    const sample = (s: SignalSample) => { if (this.session === session) this.onSample(s); };
    if (!real) {
      this.sources.mock.start(sample);
      return;
    }
    const fail = () => {
      if (this.session !== session) return;
      this.finish("Measurement unavailable");
      this.update({ phase: "idle", real: false, unavailable: true, error: true,
        notice: this.proposal?.requirePresence ? "Camera unavailable. Try again or dismiss this request."
          : "Real measurement unavailable. Start a new check to simulate." });
    };
    try {
      this.active = this.sources.real!();
      await this.active.start(sample, fail, stream => {
        if (this.session !== session) return;
        const settings = stream.getVideoTracks()[0]?.getSettings();
        const resolution = settings ? `${settings.width ?? "?"} × ${settings.height ?? "?"} @ ${settings.frameRate?.toFixed(0) ?? "?"} fps requested` : "";
        this.update({ stream, resolution });
        this.log(`Camera opened ${resolution}`);
        if (this.state.recordEnabled) {
          this.recording = this.sources.record?.(stream, this.started);
          if (this.recording) this.log(`Recording to folder ${this.recording.id}`);
        }
      });
      if (this.session === session) this.update({ starting: false });
    } catch { fail(); }
  }
  private abandon(id: string, nonce: string, challenge: Snapshot["completed"]) {
    // A low result spends the nonce. The server also blocks older passes at issuance.
    void this.sources.presence!.finishPresence({ id, nonce, result: {
      method: "smartspectra", liveSignal: false, attention: "low", challenge, completedAt: Date.now(),
    } }).catch(() => {});
  }
  private finish(reason: string, keepPreview = false) {
    if (!this.session) return;
    this.session = undefined;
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
    if (!keepPreview) this.releasePreview();
    this.active?.stop();
    this.active = undefined;
    this.sources.mock.stop();
    this.update({ starting: false, elapsed: Date.now() - this.started });
  }
  answer = (response: ApprovalResponse) => {
    if (this.state.phase === "verified" && Date.now() >= this.endsAt) this.expireDecision();
    if (response.id !== request.approval.id || (response.approved && this.state.phase !== "verified")) return;
    if (this.state.phase === "approved" || this.state.phase === "rejected") return;
    this.clearDecision();
    this.finish(response.approved ? "Approved" : "Rejected");
    this.update({ phase: response.approved ? "approved" : "rejected", real: false, error: false, notice: "" });
  };
  private clearDecision() {
    if (this.state.phase !== "verified" && this.state.phase !== "paused") return;
    clearTimeout(this.deadline);
    clearInterval(this.clock);
    this.releasePreview();
  }
  close = () => {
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
