import assert from "node:assert/strict";
import test from "node:test";
import * as Sentry from "@sentry/node";
import { connectMcp, initTracing, modelClient, runAgent } from "../llm-agent.mjs";

const names = ["request_payment_approval", "get_approval_status", "redeem_simulated_payment"];
const recipient = "vendor@gateweave.com";
const executorKey = "executor-key-fixture";
const receipt = "rcpt-SECRET";
const model = "test/model";
const url = new URL("https://mcp.invalid/mcp");
const payment = { amountMinor: 1234, recipient };
const id = "proposal";
const script = [[names[0], payment], [names[1], { id }], [names[1], { id }], [names[2], { id, receipt: "garbage" }]];

async function simulate({ steps = script, tracing = false, redeemed = true } = {}) {
  const requests = [], calls = [], logs = [], delays = [];
  const listing = names.map(name => ({ name, description: name, inputSchema: { type: "object" } }));
  const client = await modelClient("model-key-fixture", tracing, async (_url, init) => {
    const i = requests.length;
    requests.push(JSON.parse(init.body));
    const step = steps[i];
    const message = step ? { role: "assistant", content: null, tool_calls: [{ type: "function", id: "call" + i,
      function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { role: "assistant", content: "Final response" };
    return Response.json({ model, choices: [{ message, finish_reason: step ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 120, completion_tokens: 15 } });
  });
  let polls = 0;
  const mcp = {
    listTools: async () => ({ tools: listing }),
    async callTool(call) {
      calls.push(call);
      let data = { id };
      if (call.name === names[1]) data = ++polls === 1 ? { status: "pending" } : { status: "approved", receipt };
      if (call.name === names[2]) data = { simulated: redeemed };
      return { structuredContent: data, content: [{ type: "text", text: receipt }] };
    },
  };
  const headers = [];
  const transportClient = tracing && await connectMcp(url, executorKey, true, async (_url, init) => {
    assert.equal(init.headers.get("Authorization"), "Bearer " + executorKey);
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(init.body);
    let result;
    switch (method) {
      case "initialize":
        result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } };
        break;
      case "notifications/initialized": return new Response(null, { status: 202 });
      case "tools/list": result = await mcp.listTools(); break;
      case "tools/call":
        headers.push(init.headers);
        result = await mcp.callTool(params);
        break;
      default: throw new Error("Unexpected MCP method " + method);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  try {
    const code = await runAgent({ model, client, mcp: transportClient || mcp, instruction: "Pay " + recipient,
      wait: async ms => delays.push(ms), now: () => 0, log: line => logs.push(line) });
    return { code, calls, requests, logs, delays, headers };
  } finally {
    if (transportClient) await transportClient.close();
  }
}

test("payment loop substitutes the claimed receipt and waits between status calls", async () => {
  const { code, calls, logs, requests, delays } = await simulate();
  assert.equal(code, 0);
  assert.deepEqual(calls.map(call => call.name), script.map(([name]) => name));
  assert.deepEqual(calls.at(-1).arguments, { id, receipt });
  assert.deepEqual(delays, [3000]);
  assert.equal(logs.at(-1), "Tokens: 600 input, 75 output");
  assert.ok(!logs.join(" ").includes(receipt));
  assert.deepEqual(requests[0].tools.map(tool => tool.function.name), names);
});

test("a normal model stop does not pass without confirmed redemption", async () => {
  for (const [label, options] of [
    ["no tool call", { steps: [] }],
    ["requested only", { steps: script.slice(0, 1) }],
    ["approved with no redeem", { steps: script.slice(0, 3) }],
    ["redeem declined", { redeemed: false }],
    ["ambiguous redeem response", { redeemed: "true" }],
  ]) {
    const { code, logs } = await simulate(options);
    assert.equal(code, 1, label);
    assert.match(logs.join("\n"), /without a confirmed simulated redemption/, label);
  }
});

test("every model request keeps the receipt private", async () => {
  const { requests } = await simulate();
  for (const body of requests) assert.ok(!JSON.stringify(body).includes(receipt));
  const approved = requests[3].messages.at(-1);
  assert.deepEqual(JSON.parse(approved.content), { status: "approved", receipt: "<held by the agent>" });
});

test("agent stops with a non-zero result after eight model turns", async () => {
  const { code, requests } = await simulate({ steps: Array(9).fill([names[1], { id }]) });
  assert.equal(requests.length, 8);
  assert.equal(code, 1);
});

test("missing or empty DSN skips Sentry.init", () => {
  let count = 0;
  const sdk = { ...Sentry, init() { count++; } };
  for (const value of [undefined, ""]) initTracing(value, url, sdk);
  assert.equal(count, 0);
});

test("ESM OpenAI client emits one chat span per call with usage and private payloads excluded", async () => {
  const events = [];
  const dsn = new URL("/1", url);
  dsn.username = "test";
  initTracing(dsn.href, url, { ...Sentry, init(options) {
    assert.ok(options.tracePropagationTargets[0].test(url.href));
    assert.ok(!options.tracePropagationTargets[0].test(url.origin + ".example/mcp"));
    Sentry.init({ ...options,
      transport: () => ({ async send([, items]) {
        for (const [header, payload] of items) if (header.type === "span") events.push(...payload.items);
        return {};
      }, flush: async () => true }) });
  } });
  try {
    const { headers } = await simulate({ tracing: true });
    await Sentry.flush(5000);
    const byOp = op => events.filter(span => span.attributes["sentry.op"].value === op);
    const roots = byOp("gen_ai.invoke_agent");
    assert.equal(roots.length, 1);
    assert.equal(roots[0].name, "invoke_agent pulsegate-payments");
    const chats = byOp("gen_ai.chat");
    assert.equal(chats.length, 5);
    for (const span of chats) {
      assert.equal(span.attributes["gen_ai.usage.input_tokens"].value, 120);
      assert.equal(span.attributes["gen_ai.usage.output_tokens"].value, 15);
      assert.equal(span.attributes["gen_ai.provider.name"].value, "openrouter");
      assert.equal(span.attributes["gen_ai.input.messages"], undefined);
      assert.equal(span.parent_span_id, roots[0].span_id);
    }
    assert.deepEqual(byOp("gen_ai.execute_tool").map(span =>
      [span.name, span.attributes["gen_ai.tool.name"].value]), script.map(([name]) => ["execute_tool " + name, name]));
    assert.equal(headers.length, script.length);
    byOp("gen_ai.execute_tool").forEach((span, i) => {
      assert.equal(headers[i].get("sentry-trace"), roots[0].trace_id + "-" + span.span_id + "-1");
      assert.ok(headers[i].get("baggage").includes(roots[0].trace_id));
    });
    for (const value of [receipt, recipient, executorKey, "model-key-fixture", "Final response"]) assert.ok(!JSON.stringify(events).includes(value));
  } finally { await Sentry.close(5000); }
});
