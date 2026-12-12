import type { StagingProposal } from "./types";

export type ApproverEntry = Pick<StagingProposal, "id" | "tool" | "summary" | "expiresAt" | "args">;

export function approverEntry(value: unknown): ApproverEntry | undefined {
  if (!value || typeof value !== "object") return;
  const { id, tool, summary, expiresAt, args } = value as ApproverEntry;
  if (typeof id !== "string" || typeof summary !== "string" || !Number.isSafeInteger(expiresAt)
    || tool !== "payments.send" || args?.currency !== "EUR" || !Number.isSafeInteger(args.amountMinor)
    || args.amountMinor <= 0 || typeof args.recipient !== "string" || args.recipient.length > 254) return;
  return { id, tool, summary, expiresAt, args: { currency: args.currency, amountMinor: args.amountMinor, recipient: args.recipient } };
}
