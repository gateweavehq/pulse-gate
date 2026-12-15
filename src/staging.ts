import { approverEntry } from "./approverEntry";
import type { StagingProposal, ProposalStatus, PresenceResult } from "./types";

import { openLive, liveState, liveStatus } from "../shared/live.cjs";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const statuses: ProposalStatus[] = ["pending", "approved", "rejected", "redeemed", "expired"];

export function stagingOrigin(value?: string) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (value !== url.origin && value !== url.origin + "/") return;
    if (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost" && url.port)) return url.origin;
  } catch { /* Invalid configuration leaves the companion in mock mode. */ }
}

export function validApproval(origin: string, id: unknown, url: unknown): id is string {
  return typeof id === "string" && uuid.test(id) && url === origin + "/#approve=" + id;
}

function pendingProposal(origin: string, item: unknown): StagingProposal | undefined {
  if (!item || typeof item !== "object") return;
  const { id, summary, tool, args, digest, expiresAt, approvalUrl } = item as StagingProposal;
  if (!validApproval(origin, id, approvalUrl) || typeof summary !== "string" || !summary || summary.length > 512
    || (tool === "payments.send" && (!args || Object.keys(args).length !== 3
    || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(args.recipient)))
    || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)
    || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return;
  const entry = approverEntry(item);
  const { approverName } = item as StagingProposal;
  if (entry) return { ...entry, digest, approvalUrl, ...(typeof approverName === "string" && { approverName }) };
}

export function stagingClient(origin: string, key: string, open: (url: string) => Promise<void>,
  notify: (id: string, status: ProposalStatus) => void = () => {},
  onProposal: (proposal: StagingProposal) => void = () => {}) {
  let cached: StagingProposal[] = [];
  const announced = new Set<string>();
  function announceNew() {
    // A cold start can surface several waiting checks at once; one handoff per sync
    // round is enough to bring the companion forward, and the rest stay quiet.
    let handed = false;
    for (const proposal of cached) {
      if (announced.has(proposal.id)) continue;
      announced.add(proposal.id);
      if (handed || !proposal.requirePresence) continue;
      handed = true;
      onProposal(proposal);
    }
  }
  let failures = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const abort = new AbortController();
  async function post(route: string, body: unknown) {
    const response = await fetch(origin + "/api/agent/" + route, {
      method: "POST", redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
      headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (route === "presence/start" && response.status === 429) {
      const body = await response.json().catch(() => null);
      return { limited: body?.error === "nonce_limit" };
    }
    if (!response.ok) throw new Error("Staging request unavailable");
    return response.json();
  }
  let queueSocket: WebSocket | undefined;
  let synced = false;
  let generation = 0;
  let backoff = 1000;
  let retry: ReturnType<typeof setTimeout>;

  async function poll() {
    const before = generation;
    try {
      const list: unknown = await post("pending", {});
      if (before !== generation || stopped) return;
      if (!Array.isArray(list)) throw new Error("Invalid pending list");
      cached = list.slice(0, 50).flatMap(item => pendingProposal(origin, item) ?? []);
      failures = 0;
      announceNew();
    } catch { failures++; }
    if (!stopped && !synced && before === generation) timer = setTimeout(poll, failures >= 3 ? 15000 : 3000);
  }
  function retryQueue() {
    retry = setTimeout(connectQueue, backoff);
    backoff = Math.min(15000, backoff * 2);
  }

  function connectQueue() {
    let socket: WebSocket;
    try { socket = openLive(origin, key, "staging", "approver"); }
    catch { retryQueue(); return; }
    queueSocket = socket;
    socket.onmessage = event => {
      if (stopped || queueSocket !== socket) return;
      const list = liveState(event.data)?.pending;
      if (!Array.isArray(list)) return;
      cached = list.slice(0, 50).flatMap(item => {
        const entry = approverEntry(item);
        if (!entry || !uuid.test(entry.id) || !entry.summary || entry.summary.length > 512 || entry.expiresAt <= Date.now()) return [];
        return [{ ...entry, approvalUrl: origin + "/#approve=" + entry.id }];
      }).reverse(); // The renderer selects the oldest item from the end of the list.
      generation++;
      synced = true;
      failures = 0;
      backoff = 1000;
      clearTimeout(timer);
      announceNew();
    };
    // Closing can report another error; detach first so the two never recurse.
    socket.onerror = () => { socket.onerror = null; socket.close(); };
    socket.onclose = () => {
      if (stopped || queueSocket !== socket) return;
      queueSocket = undefined;
      if (synced) {
        synced = false;
        void poll();
      }
      retryQueue();
    };
  }

  async function status(id: unknown) {
    if (typeof id !== "string" || !uuid.test(id)) throw new Error("Invalid proposal");
    const { status, approverName } = await post("status", { id, observeOnly: true });
    if (!statuses.includes(status)) throw new Error("Invalid proposal status");
    return { status: status as ProposalStatus, ...(typeof approverName === "string" && { approverName }) };
  }

  let endWatch = () => {};
  function watch(id: unknown) {
    endWatch();
    if (id === null || stopped) return;
    if (typeof id !== "string" || !uuid.test(id)) throw new Error("Invalid proposal");
    const proposalId = id;
    const deadline = cached.find(p => p.id === id)?.expiresAt ?? Date.now() + 300_000;
    let active = true;
    let synced = false;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout>;
    let backoff = 1000;
    let version = 0;
    let reading = false;

    async function fallback() {
      if (reading || (synced && Date.now() < deadline)) return;
      reading = true;
      const before = version;
      let value: ProposalStatus;
      try { value = (await status(proposalId)).status; }
      catch { if (Date.now() < deadline) return; value = "expired"; }
      finally { reading = false; }
      if (active && version === before) notify(proposalId, value);
    }
    function reconnect() {
      synced = false;
      retry = setTimeout(connect, backoff);
      backoff = Math.min(15000, backoff * 2);
    }
    function connect() {
      let ws: WebSocket;
      try { ws = openLive(origin, key, proposalId); }
      catch { reconnect(); return; }
      socket = ws;
      ws.onmessage = event => {
        if (!active || ws !== socket) return;
        const value = liveStatus(event.data);
        if (!value) return;
        synced = true;
        version++;
        backoff = 1000;
        notify(proposalId, value);
      };
      ws.onerror = () => { ws.onerror = null; ws.close(); };
      ws.onclose = () => {
        if (active && ws === socket) reconnect();
      };
    }
    connect();
    void fallback();
    const interval = setInterval(() => void fallback(), 2000);
    endWatch = () => {
      active = false;
      clearTimeout(retry);
      clearInterval(interval);
      socket?.close();
      endWatch = () => {};
    };
  }
  connectQueue();
  void poll();
  return {
    pending: () => cached.filter(p => p.expiresAt > Date.now()),
    status, watch,
    async startPresence(id: unknown, turnsOnly?: unknown) {
      if (!cached.some(p => p.id === id && p.requirePresence)) throw new Error("Unknown proposal");
      return post("presence/start", turnsOnly === true ? { id, turnsOnly } : { id });
    },
    async finishPresence(input: unknown) {
      const { id, nonce, result } = input as { id: string; nonce: string; result: PresenceResult };
      if (!uuid.test(id) || !uuid.test(nonce)) throw new Error("Invalid presence reference");
      return post("presence/finish", { id, nonce, result: {
        method: result.method, liveSignal: result.liveSignal, completedAt: result.completedAt,
        attention: result.attention, challenge: result.challenge.map(({ action, side, cueDelayMs, reactionMs }) => ({ action, side, cueDelayMs, reactionMs })),
      } });
    },
    async openApproval(id: unknown) {
      const p = cached.find(p => p.id === id);
      if (!p || p.expiresAt <= Date.now() || !validApproval(origin, id, p.approvalUrl)) throw new Error("Invalid approval link");
      await open(p.approvalUrl);
    },
    stop() { stopped = true; endWatch(); clearTimeout(retry); queueSocket?.close(); clearTimeout(timer); abort.abort(); },
  };
}
