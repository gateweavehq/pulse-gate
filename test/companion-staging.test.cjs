const assert = require("node:assert/strict");
const test = require("node:test");
const { stagingOrigin, stagingClient } = require("../dist/staging");

test("openApproval refuses foreign origins, different paths and non-UUID IDs", async t => {
  const origin = "https://staging.test";
  const id = crypto.randomUUID();
  const item = { id, tool: "payments.send", args: { currency: "EUR", amountMinor: 100, recipient: "v@example.com" },
    digest: "a".repeat(64), expiresAt: Date.now() + 300000, summary: "Test" };
  let approvalUrl;
  t.mock.method(globalThis, "fetch", async () => Response.json([{ ...item, approvalUrl }]));
  for (const [requested, url] of [[id, "https://foreign.test/staging/#approve=" + id],
    [id, origin + "/other/#approve=" + id], ["invalid", origin + "/staging/#approve=" + id]]) {
    approvalUrl = url;
    const client = stagingClient(origin, "test", async () => {});
    t.after(client.stop);
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(client.openApproval(requested));
  }
});

test("staging accepts only HTTPS origins and localhost development ports", () => {
  for (const url of ["https://user@host", "http://host:80", "http://localhost", "https://host/path", "https://host/?query"]) {
    assert.equal(stagingOrigin(url), undefined);
  }
  assert.equal(stagingOrigin("https://host/"), "https://host");
  assert.equal(stagingOrigin("http://localhost:8787"), "http://localhost:8787");
});

test("main backs off after three failures, resumes normal polling and stops on close", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls <= 3) throw new Error("Unavailable");
    return Response.json([]);
  });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const client = stagingClient("https://staging.test", "test", async () => {});
  t.after(client.stop);
  await turn();
  for (const [elapsed, expected] of [[3000, 2], [3000, 3], [14999, 3], [1, 4], [3000, 5]]) {
    t.mock.timers.tick(elapsed);
    await turn();
    assert.equal(calls, expected);
  }
  client.stop();
  t.mock.timers.tick(15000);
  assert.equal(calls, 5);
});
