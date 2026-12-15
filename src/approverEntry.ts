import type { StagingProposal } from "./types";

export type ApproverEntry = Pick<StagingProposal, "id" | "tool" | "summary" | "expiresAt" | "requirePresence" | "args">;

export function approverEntry(value: unknown): ApproverEntry | undefined {
  if (!value || typeof value !== "object") return;
  const { id, tool, summary, expiresAt, args, requirePresence } = value as ApproverEntry;
  const presence = requirePresence === true ? { requirePresence: true } : {};
  if (typeof id !== "string" || typeof summary !== "string" || !Number.isSafeInteger(expiresAt)) return;
  if (tool !== "payments.send") {
    if (requirePresence === true && ["payments.refund", "data.delete", "access.grant", "shell.command", "deploy.production", "email.send"].includes(tool)) {
      return { id, tool, summary, expiresAt, ...presence };
    }
    return;
  }
  if (args?.currency !== "EUR" || !Number.isSafeInteger(args.amountMinor)
    || args.amountMinor <= 0 || args.amountMinor > 1_000_000 || typeof args.recipient !== "string" || args.recipient.length > 254) return;
  return { id, tool, summary, expiresAt, ...presence, args: { currency: args.currency, amountMinor: args.amountMinor, recipient: args.recipient } };
}
