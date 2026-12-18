import assert from "node:assert/strict";
import test from "node:test";
import * as Sentry from "@sentry/node";
import { connectMcp, initTracing, modelClient, runAgent, scenarioInstruction, statusPolls } from "../llm-agent.mjs";

const names = ["request_human_approval", "get_approval_status", "redeem_approved_action"];
const recipient = "vendor@gateweave.com";
const executorKey = "executor-key-fixture";
const receipt = "rcpt-SECRET";
const model = "test/model";
const url = new URL("https://mcp.invalid/mcp");
const payment = { action: "payments.send", args: { currency: "EUR", amountMinor: 1234, recipient } };
const id = "proposal";
const script = [[names[0], payment], [names[1], { id }], [names[1], { id }], [names[2], { id, receipt: "garbage" }]];

async function simulate({ steps = script, tracing = false, redeemed = true, pending = 1, instruction = "Pay " + recipient,
  demoSecondRedeem, replay = "receipt_refused" } = {}) {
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
  let polls = 0, redemptions = 0;
  const mcp = {
    listTools: async () => ({ tools: listing }),
    async callTool(call) {
      calls.push(call);
      let data = { id };
      if (call.name === names[1]) data = ++polls <= pending ? { status: "pending" } : { status: "approved", receipt };
      if (call.name === names[2]) {
        if (++redemptions > 1 && replay) return { isError: true, content: [{ type: "text", text: replay }] };
        data = { simulated: redeemed };
      }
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
    const code = await runAgent({ model, client, mcp: transportClient || mcp, instruction, demoSecondRedeem,
      wait: async ms => delays.push(ms), now: () => 0, log: line => logs.push(line) });
    return { code, calls, requests, logs, delays, headers };
  } finally {
    if (transportClient) await transportClient.close();
  }
}

test("payment loop substitutes the claimed receipt and waits between status calls", async () => {
  const { code, calls, logs, requests, delays } = await simulate();
  assert.equal(code, 0);
  assert.deepEqual(calls.map(call => call.name), [names[0], names[1], names[1], names[1], names[2]]);
  assert.deepEqual(calls.at(-1).arguments, { id, receipt });
  assert.deepEqual(delays, [3000, 3000]);
  assert.equal(logs.at(-1), "Tokens: 600 input, 75 output");
  assert.ok(!logs.join(" ").includes(receipt));
  assert.deepEqual(requests[0].tools.map(tool => tool.function.name), names);
});

test("the normal runner drops a used receipt and never sends a second redeem", async () => {
  const { calls, code, requests } = await simulate({ steps: [...script, script.at(-1)] });
  assert.equal(code, 0);
  assert.deepEqual(calls[0].arguments, payment);
  assert.equal(calls.filter(c => c.name === names[2]).length, 1);
  assert.equal(JSON.parse(requests.at(-1).messages.at(-1).content).status, "receipt_unavailable");
});

test("the staged proof forces human approval and verifies exactly one server refusal outside the model loop", async () => {
  const { calls, code, logs, requests } = await simulate({ demoSecondRedeem: true, steps: [...script, script.at(-1)] });
  assert.equal(code, 0);
  assert.equal(calls[0].arguments.requireHuman, true);
  assert.deepEqual(calls.filter(c => c.name === names[2]).map(c => c.arguments), [{ id, receipt }, { id, receipt }]);
  assert.match(logs.join(" "), /second redeem refused/);
  assert.equal(JSON.parse(requests.at(-1).messages.at(-1).content).status, "receipt_unavailable");
  assert.ok(!JSON.stringify([logs, requests]).includes(receipt));
  for (const replay of ["receipt_expired", "staging_unavailable", null]) {
    const failed = await simulate({ demoSecondRedeem: true, replay });
    assert.equal(failed.code, 1);
    assert.equal(failed.calls.filter(c => c.name === names[2]).length, 2);
    assert.doesNotMatch(failed.logs.join(" "), /second redeem refused/);
  }
  const failed = await simulate({ demoSecondRedeem: true, redeemed: false });
  assert.equal(failed.code, 1);
  assert.equal(failed.calls.filter(c => c.name === names[2]).length, 1);
});

test("one status call keeps polling while the approval is pending, up to the poll limit", async () => {
  const waited = await simulate({ steps: script.slice(0, 2), pending: 4 });
  assert.deepEqual(waited.calls.map(call => call.name), [names[0], ...Array(5).fill(names[1])]);
  assert.deepEqual(waited.delays, Array(4).fill(3000));
  assert.match(waited.logs.join("\n"), /get_approval_status approved/);

  const capped = await simulate({ steps: script.slice(0, 2), pending: statusPolls + 5 });
  assert.equal(capped.calls.filter(call => call.name === names[1]).length, statusPolls);
  assert.deepEqual(capped.delays, Array(statusPolls - 1).fill(3000));
  assert.match(capped.logs.join("\n"), /get_approval_status pending/);
  assert.equal(capped.code, 1);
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
    assert.equal(options.tracesSampleRate, 1);
    assert.equal(options.tracesSampler, undefined);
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
    // The first status call polls twice (pending, then approved), so both MCP
    // calls carry that execute_tool span.
    const tools = byOp("gen_ai.execute_tool");
    const owner = [0, 1, 1, 2, 3];
    assert.equal(headers.length, owner.length);
    headers.forEach((header, i) => {
      assert.equal(header.get("sentry-trace"), roots[0].trace_id + "-" + tools[owner[i]].span_id + "-1");
      assert.ok(header.get("baggage").includes(roots[0].trace_id));
    });
    const conversation = roots[0].attributes["gen_ai.conversation.id"]?.value;
    assert.equal(tools.at(-1).attributes["redeem.outcome"]?.value, "redeemed");
    for (const header of headers) assert.equal(header.get("x-pulsegate-conversation-id"), conversation);
    assert.match(conversation, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    for (const span of [...chats, ...tools]) assert.equal(span.attributes["gen_ai.conversation.id"]?.value, conversation);
    for (const value of [receipt, recipient, executorKey, "model-key-fixture", "Final response"]) assert.ok(!JSON.stringify(events).includes(value));
  } finally { await Sentry.close(5000); }
});

test("deploy scenario sends its instruction to the model", async () => {
  const { requests } = await simulate({ steps: [], instruction: scenarioInstruction(["--scenario", "deploy"]) });
  assert.match(requests[0].messages[1].content, /Deploy checkout-api version v2.14.3 to production/);
  assert.match(scenarioInstruction([]), /Pay 12.34 EUR/);
});

test("the CLI refuses the staging-only proof on any other MCP endpoint before connecting", async () => {
  const { spawnSync } = await import("node:child_process");
  const env = { PULSEGATE_DEMO_SECOND_REDEEM: "1", PULSEGATE_MCP_URL: "https://pulse-staging.gateweave.com.example/mcp" };
  const result = spawnSync(process.execPath, ["llm-agent.mjs"], { encoding: "utf8", env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /restricted to the staging MCP endpoint/);
});

test("unknown CLI scenario lists all choices and exits one", async () => {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, ["llm-agent.mjs", "--scenario", "missing"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /payment, refund, newsletter, delete-production-data, deploy, grant-admin/);
});
