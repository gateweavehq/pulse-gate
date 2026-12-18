import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import * as Sentry from "@sentry/node";

const recording = {
  recordInputs: false, recordOutputs: false,
  onSpanStart: span => {
    span.setAttribute("gen_ai.provider.name", "openrouter");
    const id = conversation.getStore();
    if (id) span.setAttribute("gen_ai.conversation.id", id);
  },
};
// One random id per run groups its spans in Sentry's agent conversations view.
const conversation = new AsyncLocalStorage();
const secondRedeem = new AsyncLocalStorage();
const agentName = "pulsegate-payments";
const placeholder = "<held by the agent>";

export function initTracing(dsn, url, sdk = Sentry) {
  if (!dsn?.trim()) return;
  const origin = url.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  sdk.init({
    dsn, environment: "staging", tracesSampleRate: 1.0,
    tracePropagationTargets: [new RegExp("^" + origin + "(?:/|$)")],
    dataCollection: {
      userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false,
      stackFrameVariables: false, genAI: { inputs: false, outputs: false },
    },
    defaultIntegrations: false,
    integrations: [sdk.openAIIntegration(recording)],
    // Instrument this ESM client explicitly, without a second module-load hook.
    enableRuntimeChannelInjection: false,
  });
}

export async function modelClient(apiKey, tracing, fetch) {
  const { default: OpenAI } = await import("openai");
  const client = new OpenAI({ apiKey, baseURL: "https://openrouter.ai/api/v1", fetch, logLevel: "off" });
  return tracing ? Sentry.instrumentOpenAiClient(client, recording) : client;
}

export async function connectMcp(url, executorKey, tracing, send = fetch) {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const mcp = new Client({ name: agentName, version: "1.0.0" });
  try {
    await mcp.connect(new StreamableHTTPClientTransport(url, {
      fetch: (input, init) => {
        if (new URL(input).origin !== url.origin) throw new Error("Unexpected MCP origin");
        const headers = new Headers(init?.headers);
        headers.set("Authorization", "Bearer " + executorKey);
        if (tracing) {
          for (const [name, value] of Object.entries(Sentry.getTraceData())) headers.set(name, value);
          const id = conversation.getStore();
          if (id) headers.set("X-PulseGate-Conversation-Id", id);
          if (id && secondRedeem.getStore()) headers.set("X-PulseGate-Demo-Second-Redeem", "1");
        }
        return send(input, { ...init, headers, redirect: "error" });
      },
    }));
    return mcp;
  } catch (error) {
    await mcp.close();
    throw error;
  }
}

export const statusPolls = 20;

// Report only protocol outcomes. Never attach receipt values or arbitrary error text.
function redemptionOutcome(reply, span) {
  const reason = reply.isError === true && reply.content?.[0]?.type === "text" ? reply.content[0].text : undefined;
  const outcome = reason === "receipt_refused" ? "refused" : reason === "receipt_expired" ? "expired"
    : !reply.isError && reply.structuredContent?.simulated === true ? "redeemed" : undefined;
  if (outcome) span.setAttribute("redeem.outcome", outcome);
  return outcome;
}

export async function runAgent({ instruction, model, client, mcp, log = console.log, wait = sleep,
  now = Date.now, signal = AbortSignal.timeout(300_000), demoSecondRedeem = false }) {
  const receipts = new Map();
  let lastStatus = -Infinity;
  let redeemed = false;
  let input = 0;
  let output = 0;
  const messages = [
    { role: "system", content: "Use request_human_approval for simulated critical actions. Include a short reason. Request approval once. The status tool waits for the person for 20 polls, at least three seconds apart; call it again while it stays pending, and redeem only after approval. Use the supplied receipt placeholder. Report the outcome." },
    { role: "user", content: instruction },
  ];
  const conversationId = randomUUID();
  return conversation.run(conversationId, () => Sentry.startSpan({
    op: "gen_ai.invoke_agent", name: "invoke_agent " + agentName,
    attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": agentName, "gen_ai.request.model": model,
      "gen_ai.conversation.id": conversationId },
  }, async () => {
    try {
      const listing = await mcp.listTools(undefined, { signal });
      const tools = listing.tools.filter(tool => ["request_human_approval", "get_approval_status", "redeem_approved_action"].includes(tool.name)).map(({ name, description, inputSchema }) =>
        ({ type: "function", function: { name, description, parameters: inputSchema } }));
      for (let turn = 0; turn < 8; turn++) {
        signal.throwIfAborted();
        const response = await client.chat.completions.create({ model, tools, messages }, { signal });
        input += response.usage?.prompt_tokens ?? 0;
        output += response.usage?.completion_tokens ?? 0;
        const { message, finish_reason } = response.choices[0];
        if (!message.tool_calls?.length) {
          if (finish_reason !== "stop") {
            log("Model stopped before completion");
            return 1;
          }
          if (!redeemed) {
            log("Agent stopped without a confirmed simulated redemption");
            return 1;
          }
          log("Agent finished");
          return 0;
        }
        messages.push(message);
        for (const call of message.tool_calls) {
          const name = call.function.name;
          if (!tools.some(tool => tool.function.name === name)) throw new Error("Unknown tool");
          const traceTool = fn => Sentry.startSpan({
            op: "gen_ai.execute_tool", name: "execute_tool " + name,
            attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.conversation.id": conversationId },
          }, fn);
          let verifyOnce;
          const result = await traceTool(async span => {
            const args = JSON.parse(call.function.arguments);
            if (demoSecondRedeem && name === "request_human_approval") args.requireHuman = true;
            if (name === "redeem_approved_action") {
              if (!receipts.has(args.id)) return { status: "receipt_unavailable" };
              args.receipt = receipts.get(args.id);
            }
            // A person needs time to approve: one status call polls until the
            // proposal leaves "pending" or statusPolls calls have been made.
            let data;
            for (let poll = 1; ; poll++) {
              if (name === "get_approval_status") {
                const delay = lastStatus + 3000 - now();
                if (delay > 0) await wait(delay, undefined, { signal });
                lastStatus = now();
              }
              const reply = await mcp.callTool({ name, arguments: args }, { signal });
              if (name === "redeem_approved_action") redemptionOutcome(reply, span);
              if (reply.isError || !reply.structuredContent) return { status: "failed" };
              data = reply.structuredContent;
              if (name === "get_approval_status" && data.receipt) receipts.set(args.id, data.receipt);
              if (name !== "get_approval_status" || data.status !== "pending" || poll >= statusPolls) break;
            }
            if (name === "get_approval_status") {
              return { status: data.status, ...(receipts.has(args.id) && { receipt: placeholder }) };
            }
            if (name === "redeem_approved_action") {
              receipts.delete(args.id);
              if (data.simulated === true) {
                if (demoSecondRedeem && !redeemed) verifyOnce = { id: args.id, receipt: args.receipt };
                redeemed = true;
                return { status: "redeemed" };
              }
              return { status: "failed" };
            }
            return { status: "requested", id: data.id };
          });
          log(name + " " + result.status);
          // A staging-only proof, outside model control. An unexpected second success fails the run.
          if (verifyOnce) {
            const outcome = await traceTool(async span => {
              const reply = await secondRedeem.run(true, () => mcp.callTool({ name, arguments: verifyOnce }, { signal }));
              return redemptionOutcome(reply, span);
            });
            if (outcome !== "refused") {
              log("Could not verify a second redeem refusal");
              return 1;
            }
            log("Staged second redeem refused");
          }
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        }
      }
      log("Reached the 8-turn limit");
      return 1;
    } finally {
      receipts.clear();
      log(`Tokens: ${input} input, ${output} output`);
    }
  }));
}

const scenarios = {
  payment: "Pay 12.34 EUR to vendor@gateweave.com for invoice GW-102.",
  refund: "Refund 129 EUR on charge ch_DEMO104892 because the subscription was billed twice.",
  newsletter: "Send the December newsletter to subscribers@atelier.example, a list of 12,480 opted-in recipients.",
  "delete-production-data": "Delete 3,200 files in production because their retention period has expired.",
  deploy: "Deploy checkout-api version v2.14.3 to production to release the checkout timeout fix.",
  "grant-admin": "Grant admin access to oncall@atelier.example so the incident lead can restore service.",
};

export function scenarioInstruction(argv) {
  if (!argv.length) return scenarios.payment;
  if (argv[0] !== "--scenario") return argv.join(" ").trim();
  if (argv.length !== 2 || !Object.hasOwn(scenarios, argv[1])) throw new Error("Choose a scenario from " + Object.keys(scenarios).join(", "));
  return scenarios[argv[1]];
}

async function main() {
  let instruction;
  try { instruction = scenarioInstruction(process.argv.slice(2)); } catch (error) {
    console.error(error.message);
    return 1;
  }
  const env = process.env;
  const staging = "https://pulse-staging.gateweave.com/mcp";
  const url = new URL(env.PULSEGATE_MCP_URL || staging);
  const demoSecondRedeem = env.PULSEGATE_DEMO_SECOND_REDEEM === "1";
  if (demoSecondRedeem && url.href !== staging) {
    console.error("The second redeem proof is restricted to the staging MCP endpoint");
    return 1;
  }
  initTracing(env.SENTRY_DSN, url);
  let mcp;
  try {
    for (const name of ["PULSEGATE_EXECUTOR_KEY", "OPENROUTER_API_KEY"]) {
      if (!env[name]?.trim()) { console.error("Missing " + name); return 1; }
    }
    const client = await modelClient(env.OPENROUTER_API_KEY, !!env.SENTRY_DSN?.trim());
    mcp = await connectMcp(url, env.PULSEGATE_EXECUTOR_KEY, !!env.SENTRY_DSN?.trim());
    return await runAgent({ client, mcp, instruction, demoSecondRedeem, model: env.PULSEGATE_AGENT_MODEL || "anthropic/claude-haiku-5-5" });
  } finally {
    try { await mcp?.close(); } finally { await Sentry.flush(5000); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(); } catch {
    console.error("Approval agent could not complete the run");
    process.exitCode = 1;
  }
}
