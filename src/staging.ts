import type { StagingProposal, ProposalStatus } from "./types";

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
  return typeof id === "string" && uuid.test(id) && url === origin + "/staging/#approve=" + id;
}

function pendingProposal(origin: string, item: unknown): StagingProposal | undefined {
  if (!item || typeof item !== "object") return;
  const { id, summary, tool, args, digest, expiresAt, approvalUrl } = item as StagingProposal;
  if (!validApproval(origin, id, approvalUrl) || typeof summary !== "string" || !summary || summary.length > 512
    || tool !== "payments.send" || args?.currency !== "EUR" || Object.keys(args).length !== 3
    || !Number.isInteger(args.amountMinor) || args.amountMinor < 1 || args.amountMinor > 1_000_000
    || typeof args.recipient !== "string" || args.recipient.length > 254 || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(args.recipient)
    || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)
    || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return;
  return { id, summary, tool, args: { currency: "EUR", amountMinor: args.amountMinor, recipient: args.recipient },
    digest, expiresAt, approvalUrl };
}

export function stagingClient(origin: string, key: string, open: (url: string) => Promise<void>) {
  let cached: StagingProposal[] = [];
  let failures = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const abort = new AbortController();
  async function post(route: string, body: unknown) {
    const response = await fetch(origin + "/staging/api/agent/" + route, {
      method: "POST", redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
      headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("Staging request unavailable");
    return response.json();
  }
  async function poll() {
    try {
      const list: unknown = await post("pending", {});
      if (!Array.isArray(list)) throw new Error("Invalid pending list");
      cached = list.slice(0, 20).flatMap(item => pendingProposal(origin, item) ?? []);
      failures = 0;
    } catch { failures++; }
    if (!stopped) timer = setTimeout(poll, failures >= 3 ? 15000 : 3000);
  }
  void poll();
  return {
    pending: () => cached.filter(p => p.expiresAt > Date.now()),
    async status(id: unknown) {
      if (typeof id !== "string" || !uuid.test(id)) throw new Error("Invalid proposal");
      const { status } = await post("status", { id, observeOnly: true });
      if (!statuses.includes(status)) throw new Error("Invalid proposal status");
      return { status: status as ProposalStatus };
    },
    async openApproval(id: unknown) {
      const p = cached.find(p => p.id === id);
      if (!p || p.expiresAt <= Date.now() || !validApproval(origin, id, p.approvalUrl)) throw new Error("Invalid approval link");
      await open(p.approvalUrl);
    },
    stop() { stopped = true; clearTimeout(timer); abort.abort(); },
  };
}
