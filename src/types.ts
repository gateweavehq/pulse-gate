export type GateState = "idle" | "waiting" | "challenge" | "approved" | "rejected";

export interface SignalSample {
  /** beats per minute, null until locked */
  pulseBpm: number | null;
  /** breaths per minute, null until locked */
  breathRate: number | null;
  /** normalized pulse waveform point, -1..1 */
  waveform: number;
  /** SDK validation hint, e.g. "kOk", "kFaceNotFound" */
  validation: string;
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
  start(onSample: (sample: SignalSample) => void, onError: () => void): Promise<void>;
  stop(): void;
}

declare global {
  interface Window {
    pulsegate: { config(): Promise<{ realAvailable: boolean }> };
    createRealSignal?: () => RealSignal;
  }
}
