import { Agent, type Connection, type ConnectionContext } from "agents";

import { keyHash } from "../shared/agent-key.mjs";

export const socketAgentHeader = "x-pulsegate-agent-id";

export class StagingSocketAgent<State> extends Agent<{ DB: D1Database; STAGING_AGENT_KEY?: string }, State> {
  // Well under the 30 s limit after which blockConcurrencyWhile resets the object.
  keyCheckTimeoutMs = 5_000;

  getConnectionTags(_connection: Connection, { request }: ConnectionContext) {
    const agent = request.headers.get(socketAgentHeader);
    if (!agent) throw new Error("Missing socket identity");
    if (agent === "legacy" && this.env.STAGING_AGENT_KEY) return [agent, keyHash(this.env.STAGING_AGENT_KEY)];
    return [agent];
  }

  broadcast(message: string | ArrayBuffer | ArrayBufferView, without: string[] = []) {
    const excluded = new Set(without);
    const recipients = Array.from(this.getConnections()).filter(socket => !excluded.has(socket.id));
    if (!recipients.length) return;

    // Finish this delivery before the object handles the next event.
    this.ctx.waitUntil(this.ctx.blockConcurrencyWhile(async () => {
      // The SDK stores its connection id first, followed by our identity tag.
      const ids = new Set(recipients.map(socket => socket.tags[1]).filter(id => id && id !== "legacy"));
      const active = new Set<string>();
      try {
        if (ids.size) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const { results } = await Promise.race([
            this.env.DB.prepare(
              "SELECT id FROM staging_agents WHERE id IN (SELECT value FROM json_each(?)) AND revoked_at IS NULL"
            ).bind(JSON.stringify([...ids])).all<{ id: string }>(),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Key check timed out")), this.keyCheckTimeoutMs); }),
          ]).finally(() => clearTimeout(timer));
          for (const row of results) active.add(row.id);
        }
      } catch {
        // Fail closed without resetting the object: clients reconnect, are authenticated again and get fresh state.
        for (const socket of recipients) if (socket.readyState === WebSocket.OPEN) socket.close(1011, "Try again");
        return;
      }
      const legacy = this.env.STAGING_AGENT_KEY;
      const legacyHash = legacy && legacy.length >= 32 ? keyHash(legacy) : null;
      for (const socket of recipients) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        const [, agent, fingerprint] = socket.tags;
        if (active.has(agent) || (agent === "legacy" && fingerprint === legacyHash)) socket.send(message);
        else socket.close(1008, "Authorization expired");
      }
    }));
  }
}
