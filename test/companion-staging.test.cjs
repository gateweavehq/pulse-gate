const assert = require("node:assert/strict");
const test = require("node:test");
const { stagingOrigin, stagingClient } = require("../dist/staging");

test("openApproval refuses foreign origins, different paths and non-UUID IDs", async t => {
  t.mock.method(globalThis, "WebSocket", function () { throw Error("offline"); });
  const origin = "https://staging.test";
  const id = crypto.randomUUID();
  const item = { id, tool: "payments.send", args: { currency: "EUR", amountMinor: 100, recipient: "v@example.com" },
    digest: "a".repeat(64), expiresAt: Date.now() + 300000, summary: "Test" };
  let approvalUrl;
  t.mock.method(globalThis, "fetch", async () => Response.json([{ ...item, approvalUrl }]));
  for (const [requested, url] of [[id, "https://foreign.test/#approve=" + id],
    [id, origin + "/other/#approve=" + id], ["invalid", origin + "/#approve=" + id]]) {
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
  t.mock.method(globalThis, "WebSocket", function () { throw Error("offline"); });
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
  assert.equal(sockets[1].url.href, "wss://staging.test/agents/approval-live/" + id);
  assert.equal(sockets[1].headers.Authorization, "Bearer private-key");
  sockets[1].state("approved");
  assert.deepEqual(events.at(-1), [id, "approved"]);
  t.mock.timers.tick(2000);
  assert.equal(reads, 1);
  sockets[1].close();
  t.mock.timers.tick(2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(sockets.length, 3);
  client.watch(null);
  assert.equal(sockets[2].closed, true);
  client.watch(id);
  client.stop();
  assert.equal(sockets[3].closed, true);
  t.mock.timers.tick(15000);
  assert.equal(sockets.length, 4);
  assert.ok(!JSON.stringify(events).includes("private"));
});

test("approver socket drives pending until disconnect and supersedes in-flight polls", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets = [];
  class Socket {
    constructor(url, options) { sockets.push(this); this.url = url; this.options = options; }
    close() { this.onclose?.(); }
    pending(list) { this.onmessage({ data: JSON.stringify({ type: "cf_agent_state", state: { pending: list } }) }); }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => { globalThis.WebSocket = original; });
  let polls = 0, resolvePoll;
  t.mock.method(globalThis, "fetch", async () => {
    polls++;
    if (polls === 1) return new Promise(resolve => { resolvePoll = resolve; });
    return Response.json([]);
  });
  const origin = "https://staging.test";
  const client = stagingClient(origin, "private-key", async () => {});
  t.after(client.stop);
  assert.equal(sockets[0].url.href, "wss://staging.test/agents/approver/staging");
  assert.equal(sockets[0].options.headers.Authorization, "Bearer private-key");
  const item = { id: crypto.randomUUID(), summary: "review", expiresAt: Date.now() + 300000,
    tool: "payments.send", args: { currency: "EUR", amountMinor: 1234, recipient: "vendor@example.com" } };
  sockets[0].pending([{ ...item, args: { ...item.args, extra: "private" }, token: "private" }]);
  resolvePoll(Response.json([]));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(client.pending(), [{ ...item, approvalUrl: origin + "/#approve=" + item.id }]);
  t.mock.timers.tick(15000);
  assert.equal(polls, 1);
  sockets[0].close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(polls, 2);
  assert.deepEqual(client.pending(), []);
  t.mock.timers.tick(1000);
  assert.equal(sockets.length, 2);
  sockets[1].pending([item]);
  t.mock.timers.tick(15000);
  assert.equal(polls, 2);
});

test("companion renders the amount and recipient from the approver socket", t => {
  const { createElement } = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const { StagingConfirmation } = require("../dist/ui/StagingConfirmation");
  const socket = { close() {} };
  t.mock.method(globalThis, "WebSocket", function () { return socket; });
  t.mock.method(globalThis, "fetch", async () => Response.json([]));
  const client = stagingClient("https://staging.test", "test", async () => {});
  t.after(client.stop);
  const entry = { id: crypto.randomUUID(), summary: "Payment request", expiresAt: Date.now() + 60000,
    tool: "payments.send", args: { currency: "EUR", amountMinor: 490000, recipient: "vendor@example.com" } };
  socket.onmessage({ data: JSON.stringify({ type: "cf_agent_state", state: { pending: [entry] } }) });
  const html = renderToStaticMarkup(createElement(StagingConfirmation, {
    proposal: client.pending()[0], waiting: 0, status: "pending", dismiss() {}, verified: false,
  }));
  assert.match(html, /class="request-amount">€4,900\.00</);
  assert.match(html, /class="request-recipient">.*vendor@example\.com</);
});

test("linked companion sends only the presence allowlist over the authenticated channel", async t => {
  t.mock.method(globalThis, "WebSocket", function () { throw Error("offline"); });
  const origin = "https://staging.test";
  const id = crypto.randomUUID(), nonce = crypto.randomUUID();
  const entry = { id, tool: "data.delete", args: { resource: "orders" }, requirePresence: true, summary: "Delete orders",
    digest: "a".repeat(64), approvalUrl: origin + "/#approve=" + id, expiresAt: Date.now() + 300000 };
  const posts = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers.authorization, "Bearer test");
    if (url.endsWith("/pending")) return Response.json([{ ...entry, approverName: "Alex" }]);
    if (url.endsWith("/status")) return Response.json({ status: "pending", approverName: "Alex", token: "private" });
    if (url.endsWith("/presence/start") && posts.length) {
      assert.deepEqual(JSON.parse(options.body), posts.length === 1 ? { id, turnsOnly: true } : { id });
      return Response.json({ error: posts.length === 1 ? "busy" : "nonce_limit" }, { status: 429 });
    }
    posts.push([url, JSON.parse(options.body)]);
    return Response.json({ nonce });
  });
  const client = stagingClient(origin, "test", async () => {});
  t.after(client.stop);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(client.pending()[0].requirePresence, true);
  assert.equal(client.pending()[0].approverName, "Alex");
  assert.deepEqual(await client.status(id), { status: "pending", approverName: "Alex" });
  assert.equal(client.pending()[0].args, undefined);
  assert.equal((await client.startPresence(id)).nonce, nonce);
  assert.deepEqual(await client.startPresence(id, true), { limited: false });
  const result = { method: "smartspectra", liveSignal: true, attention: "ok", completedAt: Date.now(),
    challenge: ["right", "left", "right"].map(side => ({ action: "turn-" + side, side, cueDelayMs: 1900, reactionMs: 420 })) };
  await client.finishPresence({ id, nonce, result: { ...result, pulseBpm: 72, trace: [1, 2],
    challenge: result.challenge.map(step => ({ ...step, landmarks: [[.4, .5]] })) } });
  assert.deepEqual(await client.startPresence(id), { limited: true });
  assert.deepEqual(posts, [[origin + "/api/agent/presence/start", { id }],
    [origin + "/api/agent/presence/finish", { id, nonce, result }]]);
});

test("presence handoff focuses the window and notifies once per proposal", () => {
  const { presenceHandoff } = require("../dist/presenceHandoff");
  const events = [];
  const win = {
    focused: false, minimized: false,
    isMinimized() { return this.minimized; },
    isFocused() { return this.focused; },
    restore() { events.push("restore"); this.minimized = false; },
    show() { events.push("show"); },
    focus() { events.push("focus"); },
    flashFrame(flag) { events.push("flash:" + flag); },
    once(event, listener) { events.push("once:" + event); this.onfocus = listener; },
  };
  const notifications = [];
  const handoff = presenceHandoff(win, init => { notifications.push(init); return { show() { events.push("notify"); } }; }, "win32");

  // A proposal without a live check never disturbs the approver.
  handoff({ id: "plain", summary: "Email a report" });
  assert.deepEqual(events, []);

  // The first live-check proposal brings the companion forward exactly once.
  handoff({ id: "live-1", summary: "Send €120 to vendor@example.com", requirePresence: true });
  assert.deepEqual(events, ["show", "focus", "flash:true", "once:focus", "notify"]);
  assert.deepEqual(notifications, [{ title: "PulseGate", body: "A live check is needed for Send €120 to vendor@example.com" }]);
  win.onfocus();
  assert.deepEqual(events.at(-1), "flash:false");

  // Clicking the toast brings the companion forward again without a new notification.
  const clicks = [];
  events.length = 0;
  const factory2 = init => {
    const note = { listeners: {}, on(event, listener) { this.listeners[event] = listener; }, show() { events.push("notify"); } };
    clicks.push(note);
    return note;
  };
  const clickable = presenceHandoff(win, factory2, "win32");
  clickable({ id: "live-9", summary: "Deploy production", requirePresence: true });
  events.length = 0;
  clicks[0].listeners.click();
  assert.deepEqual(events, ["show", "focus"], "the click shows and focuses the window");

  // The same proposal never steals focus again, a second one does.
  events.length = 0;
  handoff({ id: "live-1", summary: "Send €120 to vendor@example.com", requirePresence: true });
  assert.deepEqual(events, []);
  handoff({ id: "live-2", summary: "Delete orders", requirePresence: true });
  assert.equal(events.includes("notify"), true);

  // A focused window on any platform does not flash; Windows only flashes when focus was refused.
  events.length = 0;
  win.focused = true;
  const mac = presenceHandoff(win, () => ({ show() { events.push("notify"); } }), "darwin");
  mac({ id: "live-3", summary: "Grant access", requirePresence: true });
  assert.equal(events.includes("flash:true"), false);
});

test("a startup batch of waiting live checks raises one handoff, not a burst", async t => {
  t.mock.method(globalThis, "WebSocket", function () { throw Error("offline"); });
  const origin = "https://staging.test";
  const items = [0, 1, 2].map(index => {
    const id = crypto.randomUUID();
    return { id, tool: "data.delete", digest: "a".repeat(64), expiresAt: Date.now() + 300000, summary: "Delete " + index, requirePresence: true,
      approvalUrl: origin + "/#approve=" + id };
  });
  t.mock.method(globalThis, "fetch", async () => Response.json(items));
  const proposals = [];
  const client = stagingClient(origin, "test", async () => {}, () => {}, proposal => proposals.push(proposal.id));
  t.after(client.stop);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(proposals.length, 1, "one handoff for the whole batch");
});

test("the staging client announces each new pending proposal once", async t => {
  t.mock.method(globalThis, "WebSocket", function () { throw Error("offline"); });
  const origin = "https://staging.test";
  const id = crypto.randomUUID();
  const item = { id, tool: "payments.send", args: { currency: "EUR", amountMinor: 100, recipient: "v@example.com" },
    digest: "a".repeat(64), expiresAt: Date.now() + 300000, summary: "Test", requirePresence: true };
  item.approvalUrl = origin + "/#approve=" + id;
  t.mock.method(globalThis, "fetch", async () => Response.json([item]));
  const proposals = [];
  const client = stagingClient(origin, "test", async () => {}, () => {}, proposal => proposals.push(proposal.id));
  t.after(client.stop);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(proposals, [id]);
});
