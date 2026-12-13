import { wrapMcpServerWithSentry } from "@sentry/cloudflare";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

import { actionNames } from "./actions.mjs";

type Operation = (route: "propose" | "status" | "redeem", body: Record<string, unknown>) => Promise<Response>;

export function serveMcp(request: Request, agentId: string, operation: Operation, tracing: boolean) {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "pulsegate-staging", version: "1.0.0" });
    if (tracing) wrapMcpServerWithSentry(server, { recordInputs: false, recordOutputs: false });
    const id = z.string().max(2048);
    async function call(route: Parameters<Operation>[0], body: Record<string, unknown>, text: string, legacy = false) {
      const failure = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });
      try {
        const response = await operation(route, body);
        const data = await response.json() as Record<string, unknown>;
        if (!response.ok) return failure(String(data.error));
        if (legacy && route === "propose") {
          delete data.title;
          delete data.risk;
        }
        if (legacy && route === "redeem") {
          delete data.action;
          delete data.executed;
        }
        const structuredContent = route === "status"
          ? { status: data.status, ...(data.token ? { receipt: data.token } : {}) }
          : data;
        return { structuredContent, content: [{ type: "text" as const, text }] };
      } catch {
        return failure("staging_unavailable");
      }
    }
    server.registerTool("request_payment_approval", {
      description: "Request human approval for a simulated EUR payment.",
      inputSchema: z.strictObject({ amountMinor: z.number().int().min(1).max(1_000_000), recipient: z.string().max(254) }),
    }, args => call("propose", { tool: "payments.send", args: { ...args, currency: "EUR" } }, "Approval requested.", true));
    server.registerTool("get_approval_status", {
      description: "Check approval and claim the receipt once. The receipt is single use and must go straight to the executor.",
      inputSchema: z.strictObject({ id }),
    }, args => call("status", args, "Approval status retrieved."));
    server.registerTool("redeem_simulated_payment", {
      description: "Redeem the receipt against the stored payment arguments.",
      inputSchema: z.strictObject({ id, receipt: z.string().max(2048) }),
    }, ({ id, receipt }) => call("redeem", { id, token: receipt, tool: "payments.send" }, "Simulated payment redeemed.", true));
    server.registerTool("request_human_approval", {
      description: "Request one human approval. Supply exactly the arguments for the action. " +
        "payments.send {amountMinor: integer 1..1000000, currency: 'EUR', recipient: email}; " +
        "payments.refund {chargeId: /^ch_[A-Za-z0-9]{6,40}$/, amountMinor: integer 1..1000000, currency: 'EUR'}; " +
        "email.send {to: email, subject: string 1..120, recipientsCount: integer 1..100000}; " +
        "data.delete {resource: customers|orders|invoices|files, count: integer 1..10000000, environment: staging|production}; " +
        "deploy.production {service: /^[a-z0-9-]{1,40}$/, version: /^[A-Za-z0-9._-]{1,40}$/}; " +
        "access.grant {user: email, role: viewer|editor|admin}; " +
        "shell.command {command: string 1..2000, cwd: string 1..300, agent: 'claude-code'}. Optional reason: 1..200 characters.",
      inputSchema: z.strictObject({ action: z.enum(actionNames), args: z.record(z.string(), z.unknown()), reason: z.string().optional() }),
    }, ({ action, args, reason }) => call("propose", { tool: action, args, reason }, "Approval requested."));
    server.registerTool("redeem_approved_action", {
      description: "Redeem a single-use receipt for the approved action.",
      inputSchema: z.strictObject({ id, receipt: z.string().max(2048) }),
    }, ({ id, receipt }) => call("redeem", { id, token: receipt }, "Approved action redeemed."));
    return server;
  }, { route: new URL(request.url).pathname, authContext: { props: { agentId } }, allowedOriginHostnames: [new URL(request.url).hostname] });
  return handler.fetch(request);
}
