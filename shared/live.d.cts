import type { ProposalStatus } from "../src/types";
export function openLive(origin: string, key: string, id: string): WebSocket;
export function liveStatus(data: unknown): ProposalStatus | undefined;
