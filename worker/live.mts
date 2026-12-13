/// <reference types="@cloudflare/workers-types" />
import { StagingSocketAgent } from "./staging-socket.mjs";
import type { Connection } from "agents";

export interface LiveState {
  status: "pending" | "approved" | "rejected" | "redeemed" | "expired";
  summary: string;
  expiresAt: number;
  updatedAt: number;
}

export class ApprovalLive extends StagingSocketAgent<LiveState> {
  shouldConnectionBeReadonly() { return true; }

  validateStateChange(_next: LiveState, source: Connection | "server") {
    if (source !== "server") throw new Error("Readonly connection");
  }

  publish(next: LiveState) {
    const previous = this.state?.status;
    const { status, summary, expiresAt, updatedAt } = next;
    const allowed = previous === undefined ? status === "pending"
      : previous === "pending" ? ["approved", "rejected", "expired"].includes(status)
      : previous === "approved" && ["redeemed", "expired"].includes(status);
    if (allowed) this.setState({ status, summary, expiresAt, updatedAt });
  }

  async expireAt(ms: number) {
    // SDK schedules have whole-second precision. Never fire before the deadline.
    await this.schedule(new Date(Math.ceil(ms / 1000) * 1000), "expire");
  }

  expire() {
    if (this.state?.status === "pending" && Date.now() >= this.state.expiresAt) {
      this.publish({ ...this.state, status: "expired", updatedAt: Date.now() });
    }
  }
}
