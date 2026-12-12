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

test("watched status uses socket updates, polls on disconnect and closes on stop", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sockets = [];
  class Socket {
    constructor(url, { headers }) { this.url = url; this.headers = headers; sockets.push(this); }
    close() { this.closed = true; this.onclose?.(); }
    state(status) {
      this.onmessage({ data: JSON.stringify({ type: "cf_agent_state", state: { status, token: "private" } }) });
    }
  }
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => { globalThis.WebSocket = originalSocket; });
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/pending")) return Response.json([]);
    assert.equal(JSON.parse(options.body).observeOnly, true);
    reads++;
    return Response.json({ status: "pending" });
  });
  const events = [];
  const id = crypto.randomUUID();
  const client = stagingClient("https://staging.test", "private-key", async () => {},
    (...args) => events.push(args));
  t.after(client.stop);
  client.watch(id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sockets[0].url.href, "wss://staging.test/staging/agents/approval-live/" + id);
  assert.equal(sockets[0].headers.Authorization, "Bearer private-key");
  sockets[0].state("approved");
  assert.deepEqual(events.at(-1), [id, "approved"]);
  t.mock.timers.tick(2000);
  assert.equal(reads, 1);
  sockets[0].close();
  t.mock.timers.tick(2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(sockets.length, 2);
  client.watch(null);
  assert.equal(sockets[1].closed, true);
  client.watch(id);
  client.stop();
  assert.equal(sockets[2].closed, true);
  t.mock.timers.tick(15000);
  assert.equal(sockets.length, 3);
  assert.ok(!JSON.stringify(events).includes("private"));
});
