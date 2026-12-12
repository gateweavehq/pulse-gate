import type { ProposalStatus } from "../src/types";
export function openLive(origin: string, key: string, id: string, binding?: "approval-live" | "approver"): WebSocket;
export function liveStatus(data: unknown): ProposalStatus | undefined;
export function liveState(data: unknown): { pending?: unknown } | undefined;
