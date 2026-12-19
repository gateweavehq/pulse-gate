import { StagingSocketAgent } from "./staging-socket.mjs";
import type { Connection } from "agents";

import { approverEntry, type ApproverEntry } from "../src/approverEntry.js";

export interface QueueRow { id: string; tool: string; summary: string; expiresAt: number; requirePresence: number; args_json: string }

export function entryFromRow(row: QueueRow) {
  try {
    return approverEntry({ ...row, requirePresence: row.requirePresence === 1, args: JSON.parse(row.args_json) });
  } catch { return; }
}

interface Queue { pending: ApproverEntry[]; updatedAt: number }

export class Approver extends StagingSocketAgent<Queue> {
  initialState: Queue = { pending: [], updatedAt: 0 };

  // One queue object per approver, named by the approver's id. It restores only that approver's proposals.
  async onStart() {
    const now = Date.now();
    const { results } = await this.env.DB.prepare(`SELECT id, tool, args_json, summary, require_presence AS requirePresence, expires_at AS expiresAt
      FROM staging_proposals WHERE status = 'pending' AND expires_at > ? AND owner_approver_id = ? ORDER BY expires_at LIMIT 50`)
      .bind(now, this.name ?? null).all<QueueRow>();
    await this.update(results.flatMap(row => entryFromRow(row) ?? []), now);
  }

  shouldConnectionBeReadonly() { return true; }

  validateStateChange(_next: Queue, source: Connection | "server") {
    if (source !== "server") throw new Error("Readonly connection");
  }

  upsert(item: ApproverEntry) {
    const pending = this.state.pending.filter(p => p.id !== item.id);
    const entry = approverEntry(item);
    if (entry) pending.push(entry);
    return this.update(pending, Date.now());
  }

  remove(id: string) {
    return this.update(this.state.pending.filter(p => p.id !== id), Date.now());
  }

  prune(now = Date.now()) {
    return this.update(this.state.pending, Math.max(now, Date.now()));
  }

  private async update(items: ApproverEntry[], now: number) {
    const pending = items.filter(p => p.expiresAt > now).sort((a, b) => a.expiresAt - b.expiresAt).slice(0, 50);
    this.setState({ pending, updatedAt: now });
    if (pending.length) {
      const expiry = pending[0].expiresAt;
      await this.schedule(new Date(Math.ceil(expiry / 1000) * 1000), "prune", expiry, { idempotent: true });
    }
  }
}
