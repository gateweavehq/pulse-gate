import assert from "node:assert/strict";
import test from "node:test";
import { parseAction, simulate } from "../demo-agent.mjs";
import { actionHash } from "../shared/action.mjs";

test("staging arguments preserve exact minor units", () => {
  assert.equal(parseAction([]).args.amountMinor, 1234);
  assert.deepEqual(parseAction(["--to", "shop@example.org", "--amount", "10.1"]).args,
    { currency: "EUR", recipient: "shop@example.org", amountMinor: 1010 });
  for (const amount of ["-1", "0", ".5", "12.345", "1e3", "10000.01", undefined]) {
    assert.throws(() => parseAction(["--amount", amount]));
  }
});

test("agent redeems its own payment and logs only receipt length", async () => {
  const action = parseAction([]);
  const digest = await actionHash(action.tool, action.args);
  const log = [];
  const token = "test-receipt";
  let redeemed = false;
  await simulate(action, async (route, body) => {
    if (route === "propose") return { id: "id", digest, summary: "test", approvalUrl: "url" };
    if (route === "status") return { status: "approved", token, args: { amountMinor: 1 }, tool: "other" };
    assert.equal(route, "redeem");
    assert.deepEqual(body, { id: "id", token, ...action });
    redeemed = true;
    return { simulated: true };
  }, async () => {}, line => log.push(line));
  assert.equal(redeemed, true);
  assert.ok(log.includes("receipt received (12 bytes)"));
  assert.ok(!log.join(" ").includes(token));
});

test("socket approval triggers exactly one HTTP status claim", async () => {
  const action = parseAction([]);
  const digest = await actionHash(action.tool, action.args);
  const calls = [];
  const socket = { close() { this.closed = true; } };
  await simulate(action, async (route, body) => {
    calls.push(route);
    if (route === "propose") return { id: "id", digest };
    if (route === "status") {
      assert.deepEqual(body, { id: "id" });
      return { status: "approved", token: "http-receipt" };
    }
    assert.equal(body.token, "http-receipt");
    return { simulated: true };
  }, () => assert.fail("unexpected poll"), () => {}, () => {
    queueMicrotask(() => {
      for (const status of ["pending", "approved", "approved"]) {
        socket.onmessage?.({ data: JSON.stringify({ type: "cf_agent_state", state: { status, token: "unused" } }) });
      }
    });
    return socket;
  });
  assert.deepEqual(calls, ["propose", "status", "redeem"]);
  assert.equal(socket.closed, true);
});

test("socket disconnect returns the demo agent to status polling", async () => {
  const action = parseAction([]);
  const digest = await actionHash(action.tool, action.args);
  const responses = ["pending", "rejected"];
  const delays = [];
  await simulate(action, async route => {
    if (route === "propose") return { id: "id", digest };
    assert.equal(route, "status");
    return { status: responses.shift() };
  }, async ms => { delays.push(ms); }, () => {}, () => {
    const socket = { close() {} };
    queueMicrotask(() => socket.onclose());
    return socket;
  });
  assert.deepEqual(delays, [2000, 2000]);
  assert.deepEqual(responses, []);
});
