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
