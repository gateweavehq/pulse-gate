export type GateState = "consent" | "paused" | "submitting" | "idle" | "waiting" | "verified" | "approved" | "rejected";

export interface SignalSample {
  /** beats per minute, null until locked */
  pulseBpm: number | null;
  /** This event carries a newly measured pulse. */
  freshPulse: boolean;
  pulseStable?: boolean;
  /** SDK validation hint, e.g. "kOk", "kFaceNotFound" */
  validation: string;
  /** numeric SDK validation code, when the SDK reported one */
  validationCode?: number | null;
  /** SDK processing status name, e.g. "kRunning" */
  status?: string;
  /** latest self-tuning action, shown in the debug log */
  note?: string;
  /** latest face landmark points in input-frame pixels or normalized units */
  landmarks?: [number, number][];
  fps?: number;
  frameWidth?: number;
  frameHeight?: number;
  landmarkTimestamp?: number;
  landmarkPacketEnd?: number;
  invalidMesh?: boolean;
  blinking?: { detected: boolean; timestamp: number }[];
  ts: number;
}

export interface ChallengeRequest {
  actionHash: string;
  summary: string;
}

export interface Challenge {
  challengeId: string;
  nonce: string;
  /** e.g. "close-eyes" | "turn-left" | "say-code" */
  prompt: string;
  expiresAt: number;
}

export interface VerifyResult {
  token: string;
  decision: "approved" | "rejected";
}

export interface RealSignal {
  holdCrop?(held: boolean): void;
  start(
    onSample: (sample: SignalSample) => void,
    onError: (detail?: string) => void,
    onStream?: (stream: MediaStream, virtual?: boolean) => void,
    allowVirtualCamera?: boolean,
  ): Promise<void>;
  stopProcessing?(): void;
  stop(): void;
}

export type ProposalStatus = "pending" | "approved" | "redeemed" | "expired" | "rejected";
export interface PresenceResult {
  method: "smartspectra";
  liveSignal: boolean;
  challenge: import("./presencePlan").StepResult[];
  completedAt: number;
  attention: "ok" | "low";
}
export interface StagingProposal {
  approverName?: string;
  requirePresence?: boolean;
  id: string; tool: string; summary: string; digest?: string; approvalUrl: string; expiresAt: number;
  args?: { amountMinor: number; recipient: string; currency: "EUR" };
}

declare global {
  interface Window {
    pulsegate: {
      config(): Promise<{ debug?: boolean; allowVirtualCamera?: boolean; realAvailable: boolean; record?: boolean; staging?: boolean }>;
      pending(): Promise<StagingProposal[]>;
      status(id: string): Promise<{ status: ProposalStatus; approverName?: string }>;
      watchStatus(id: string, update: (status: ProposalStatus) => void): () => void;
      startPresence(id: string, turnsOnly?: boolean): Promise<{ nonce: string; expiresAt?: number; plan: import("./presencePlan").Plan; approverName?: string } | { limited: boolean }>;
      finishPresence(input: { id: string; nonce: string; result: PresenceResult }): Promise<{ expiresAt: number }>;
      openApproval(id: string): Promise<void>;
      saveRecording?(session: string, name: string, bytes: Uint8Array): Promise<void>;
    };
    createRealSignal?: () => RealSignal;
  }
}
