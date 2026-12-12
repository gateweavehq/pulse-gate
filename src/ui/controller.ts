import type { GateState, RealSignal, SignalSample } from "../types";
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
  mock: Pick<RealSignal, "stop"> & { start(callback: (s: SignalSample) => void): void };
  real?: () => RealSignal;
  record?: (stream: MediaStream, started: number) => Recording | undefined;
}

const initial = () => ({
  phase: "idle" as GateState, real: false, available: false, unavailable: true,
  notice: "", error: false, starting: false, elapsed: 0, pulse: null as number | null,
  stream: null as MediaStream | null, code: null as number | null, status: "",
  resolution: "", fps: null as number | null, lastData: null as number | null,
  breath: null as number | null, landmarks: undefined as SignalSample["landmarks"],
  wave: Array<number>(160).fill(0), log: [] as string[], wasReal: false,
});
export type Snapshot = ReturnType<typeof initial>;
export const running = (s: Snapshot) => s.phase === "waiting" || s.phase === "challenge";

export class Controller {
  private state = initial();
  private listeners = new Set<() => void>();
  private active?: RealSignal;
  private session?: symbol;
  private started = 0;
  private locked?: number;
  private deadline?: ReturnType<typeof setTimeout>;
  private clock?: ReturnType<typeof setInterval>;
  private lastNote?: string;
  private detachPreview?: () => void;
  private recordEnabled = false;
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
    this.update({ log: [entry, ...this.state.log].slice(0, 12) });
  }
  configure(config: { realAvailable: boolean; record?: boolean }) {
    const available = config.realAvailable && !!this.sources.real;
    this.recordEnabled = !!config.record;
    this.update({ real: this.state.real && available, available, unavailable: !available });
  }
  selectReal(real: boolean) {
    if (!running(this.state)) this.update({ real: real && this.state.available, error: false, notice: "" });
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
  private onSample(s: SignalSample) {
    const now = Date.now();
    const code = s.validationCode ?? null;
    if (s.note && s.note !== this.lastNote) {
      this.lastNote = s.note;
      this.log(`auto: ${s.note}`);
    }
    if (s.status && this.state.status !== s.status) this.log(`SDK ${s.status}`);
    if (code !== null && code !== this.state.code) this.log(`${s.validation}: ${HINTS[code] ?? code}`);
    if (this.state.pulse === null && s.pulseBpm !== null) this.log(`First pulse ${Math.round(s.pulseBpm)} bpm`);
    if (this.state.breath === null && s.breathRate !== null) this.log(`First breathing ${s.breathRate.toFixed(1)} /min`);
    this.recording?.sample(s);
    if (s.pulseBpm === null) this.locked = undefined;
    else this.locked ??= now;
    const ready = this.locked !== undefined && now - this.locked > 2000;
    this.update({ phase: ready ? "challenge" : this.state.phase, pulse: s.pulseBpm,
      breath: s.breathRate, wave: [...this.state.wave.slice(1), s.waveform], code,
      status: s.status ?? this.state.status, landmarks: s.landmarks, lastData: now - this.started });
  }
  async start() {
    if (running(this.state)) return;
    const { available, unavailable, real } = this.state;
    const session = this.session = Symbol();
    this.started = Date.now();
    this.lastNote = undefined;
    this.locked = undefined;
    this.update({ ...initial(), phase: "waiting", available, unavailable, real, wasReal: real, starting: real });
    this.log(real ? "Real check started" : "Mock check started");
    this.clock = setInterval(() => this.update({ elapsed: Date.now() - this.started }), 250);
    const sample = (s: SignalSample) => { if (this.session === session) this.onSample(s); };
    if (!real) {
      this.sources.mock.start(sample);
      return;
    }
    const end = (failed: boolean, detail?: string) => {
      if (this.session !== session) return;
      this.finish(detail || (failed ? "Measurement unavailable" : "30-second window ended"));
      this.update({ phase: "idle", real: false, unavailable: failed, pulse: null, error: failed,
        notice: failed ? "Real measurement unavailable. Start a new check to simulate." : "The 30-second measurement window ended." });
    };
    this.deadline = setTimeout(() => end(false), 30_000);
    try {
      this.active = this.sources.real!();
      await this.active.start(sample, detail => end(true, detail), stream => {
        if (this.session !== session) return;
        const settings = stream.getVideoTracks()[0]?.getSettings();
        const resolution = settings ? `${settings.width ?? "?"} × ${settings.height ?? "?"} @ ${settings.frameRate?.toFixed(0) ?? "?"} fps requested` : "";
        this.update({ stream, resolution });
        this.log(`Camera opened ${resolution}`);
        if (this.recordEnabled) {
          this.recording = this.sources.record?.(stream, this.started);
          if (this.recording) this.log(`Recording to folder ${this.recording.id}`);
        }
      });
      if (this.session === session) this.update({ starting: false });
    } catch { end(true); }
  }
  private finish(reason: string) {
    if (!this.session) return;
    this.session = undefined;
    clearTimeout(this.deadline);
    clearInterval(this.clock);
    this.log(reason);
    try {
      this.recording?.stop(this.state.log, this.state.resolution, this.state.fps);
    } catch {
      this.log("Recording could not be finalized");
    }
    this.recording = undefined;
    this.detachPreview?.();
    this.active?.stop();
    this.active = undefined;
    this.sources.mock.stop();
    this.update({ stream: null, starting: false, elapsed: Date.now() - this.started });
  }
  answer = (response: ApprovalResponse) => {
    if (response.id !== request.approval.id || (response.approved && this.state.phase !== "challenge")) return;
    if (this.state.phase === "approved" || this.state.phase === "rejected") return;
    this.finish(response.approved ? "Approved" : "Rejected");
    this.update({ phase: response.approved ? "approved" : "rejected", real: false, error: false, notice: "" });
  };
  close = () => {
    if (!this.session) return;
    this.finish("Window closed");
    this.update({ phase: "idle", real: false, pulse: null });
  };
}
