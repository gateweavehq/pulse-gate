export type GateState = "idle" | "waiting" | "verified" | "approved" | "rejected";

export interface SignalSample {
  /** beats per minute, null until locked */
  pulseBpm: number | null;
  /** This event carries a newly measured pulse. */
  freshPulse: boolean;
  /** breaths per minute, null until locked */
  breathRate: number | null;
  /** normalized pulse waveform point, -1..1 */
  waveform: number;
  /** SDK validation hint, e.g. "kOk", "kFaceNotFound" */
  validation: string;
  /** numeric SDK validation code, when the SDK reported one */
  validationCode?: number | null;
  /** SDK processing status name, e.g. "kRunning" */
  status?: string;
  /** latest self-tuning action, shown in the debug log */
  note?: string;
  /** latest face landmark points in input-frame pixels */
  landmarks?: [number, number][];
  ts: number;
}

export interface ChallengeRequest {
  actionHash: string;
  summary: string;
}

export interface Challenge {
  challengeId: string;
  nonce: string;
  /** e.g. "blink-twice" | "turn-left" | "say-code" */
  prompt: string;
  expiresAt: number;
}

export interface VerifyResult {
  token: string;
  decision: "approved" | "rejected";
}

export interface RealSignal {
  start(
    onSample: (sample: SignalSample) => void,
    onError: (detail?: string) => void,
    onStream?: (stream: MediaStream) => void,
  ): Promise<void>;
  stop(): void;
}

declare global {
  interface Window {
    pulsegate: {
      config(): Promise<{ realAvailable: boolean; record?: boolean }>;
      saveRecording?(session: string, name: string, bytes: Uint8Array): Promise<void>;
    };
    createRealSignal?: () => RealSignal;
  }
}
