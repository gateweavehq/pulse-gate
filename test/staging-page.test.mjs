import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const reviewFields = {
  title: "Send a payment", agentName: "Finance", risk: "high", reason: "Pay invoice 34", receiptExpiresAt: Date.now() + 120000,
  facts: [["Recipient", "<img>"]], consequence: "€12.34 will be sent to vendor@gateweave.com. Test only — no money moves.",
};

function domElement() {
  return {
    children: [], append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
    set innerHTML(_) { throw new Error("Server data must use textContent"); },
    addEventListener(type, listener) { this[type] = listener; },
  };
}

for (const decision of ["approve", "reject"]) {
  test(`linked page displays server details and completes ${decision} without redeeming`, async () => {
    const id = crypto.randomUUID();
    const nodes = new Map();
    const routes = [];
    let focused;
    let status = "pending";
    const node = key => {
      if (!nodes.has(key)) nodes.set(key, { ...domElement(), focus() { focused = key; }, addEventListener(event, callback) { this[event] = callback; } });
      return nodes.get(key);
    };
    const context = {
      window: { addEventListener() {} },
      setInterval: () => 1, clearInterval() {},
      location: { pathname: "/", hash: "#approve=" + id }, document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
      localStorage: { getItem: () => "registered" }, PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
      navigator: { credentials: { get: async () => ({ toJSON: () => ({}) }) } },
      async fetch(path, init) {
        const route = path.replace("/api/", "");
        if (route === "session") return Response.json({ signedIn: true, keyPathEnabled: false });
        const body = JSON.parse(init.body);
        routes.push(route);
        if (route === "pending") return Response.json([]);
        if (route === "proposal") {
          assert.deepEqual(body, { id });
          return Response.json({ ...reviewFields, status, tool: "payments.send", summary: "Send €12.34 to <img> (test only)",
            args: { amountMinor: 1234, recipient: "vendor@gateweave.com", currency: "EUR" }, expiresAt: Date.now() + 60000 });
        }
        if (route === "approval/start") {
          assert.deepEqual(body, { credentialId: "registered", proposalId: id });
          return Response.json({ id: "challenge", options: {} });
        }
        assert.equal(body.id, "challenge");
        status = decision === "approve" ? "approved" : "rejected";
        return Response.json({ [status]: true });
      },
    };
    vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
    const event = { preventDefault() {} };
    await new Promise(resolve => setImmediate(resolve));
    assert.match(node("summary").textContent, /€12.34/);
    assert.match(node("details").textContent, /payments.send[\s\S]*"amountMinor": 1234/);
    assert.equal(node("consequences").textContent, "€12.34 will be sent to vendor@gateweave.com. Test only — no money moves.");
    assert.equal(node("facts").children[1].textContent, "<img>");
    assert.match(node("summary").textContent, /<img>/);
    assert.equal(node("risk").textContent, "High");
    assert.equal(node("reason").textContent, "Reason: Pay invoice 34");
    assert.match(node("expiry").textContent, /Expires in/);
    assert.equal(node("redeem").hidden, true);
    await node(decision).click(event);
    assert.deepEqual(routes, ["pending", "proposal", "approval/start", "approval/" + (decision === "approve" ? "finish" : "reject"), "proposal"]);
    assert.equal(focused, "status");
    assert.match(node("status").textContent, new RegExp(status, "i"));
    assert.equal(node("status").textContent, decision === "approve"
      ? "Approved. Finance may run this once within 2 min." : "Rejected. The agent cannot run it.");
  });
}

for (const expired of [false, true]) {
  test(`first-visit simulation registers a passkey and handles ${expired ? "an expired receipt" : "redemption"}`, async () => {
    const nodes = new Map();
    const event = { preventDefault() {} };
    const node = id => {
      if (!nodes.has(id)) nodes.set(id, { focus() {}, addEventListener(type, listener) { this[type] = listener; } });
      return nodes.get(id);
    };
    const invite = crypto.randomUUID();
    const redirects = [];
    const routes = [];
    const stored = [];
    const credential = async () => ({ toJSON: () => ({}) });
    const PublicKeyCredential = { parseCreationOptionsFromJSON: x => x, parseRequestOptionsFromJSON: x => x };
    const context = {
      URLSearchParams, history: { replaceState(...args) { redirects.push(args); } },
      setInterval: () => 1, location: { pathname: "/", search: "", hash: "#invite=" + invite }, document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } }, window: { PublicKeyCredential, addEventListener() {} }, PublicKeyCredential,
      navigator: { credentials: { create: credential, get: credential } },
      localStorage: { getItem() {}, setItem(...entry) { stored.push(entry); } },
      async fetch(path, init) {
        const route = path.replace("/api/", "");
        assert.ok(!path.includes(invite));
        if (route === "session") return Response.json({ signedIn: false, keyPathEnabled: false });
        routes.push(route);
        const body = JSON.parse(init.body);
        assert.equal(init.headers.authorization, undefined);
        if (route === "pending") return Response.json([]);
        if (route.startsWith("enroll/")) assert.equal(body.invite, invite);
        if (route === "enroll/start") return Response.json({ id: "enrollment", options: {} });
        if (route === "enroll/finish") return Response.json({ credentialId: "credential" });
        if (route === "approval/start") {
          assert.deepEqual(body, { credentialId: "credential" });
          return Response.json({ id: "challenge", summary: "Fixed simulation", options: {} });
        }
        if (route === "approval/finish") return Response.json({ token: "example-receipt" });
        assert.equal(route, "redeem");
        assert.deepEqual(body, { token: "example-receipt" });
        return expired ? Response.json({ error: "receipt_refused" }, { status: 409 }) : Response.json({ simulated: true });
      },
    };
    vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(redirects, [[undefined, "", "/"]]);
    assert.equal(node("access").hidden, true);
    assert.equal(node("account").hidden, false);
    assert.equal(node("enrollment").hidden, false);
    await node("enroll").click(event);
    assert.deepEqual(routes, ["enroll/start", "enroll/finish", "pending"]);
    assert.equal(node("inbox").hidden, false);
    await node("practice").click(event);
    assert.equal(node("review").hidden, false);
    assert.equal(node("requester").textContent, "Practice request (not from an agent)");
    await node("approve").click(event);
    assert.equal(node("redeem").hidden, false);
    await node("redeem").click(event);
    assert.match(node("status").textContent, expired ? /expired/ : /ran in simulation/);
    assert.equal(node("redeem").hidden, true);
    assert.equal(node("again").hidden, false);
    assert.deepEqual(stored, [["pulsegate.staging.credential", "credential"]]);
    assert.deepEqual(routes, ["enroll/start", "enroll/finish", "pending", "approval/start", "approval/finish", "redeem"]);
  });
}

test("offline shell blocks approvals and the install hint is dismissible in iOS Safari", async () => {
  for (const [ios, safari, standalone, secure, fallback] of [
    [true, true, false, true, true], [true, true, true, true, false],
    [true, false, false, true, false], [false, true, false, false, false],
  ]) {
    const nodes = new Map();
    const node = id => {
      if (!nodes.has(id)) nodes.set(id, { hidden: true, focus() {}, addEventListener(type, fn) { this[type] = fn; } });
      return nodes.get(id);
    };
    const registrations = [];
    const context = {
      document: { documentElement: { hasAttribute: name => name === "data-offline" && fallback }, getElementById: node },
      location: { hash: "#approve=opaque_123" },
      window: { isSecureContext: secure, matchMedia: () => ({ matches: standalone }), addEventListener() {} },
      navigator: {
        onLine: fallback, userAgent: (ios ? "iPhone " : "") + (safari ? "Version/17.0 " : "CriOS/120 ") + "Safari/605",
        serviceWorker: { async register(url, { scope }) { registrations.push([url, scope]); } },
      },
      fetch: assert.fail, setInterval: () => 1,
    };
    vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
    assert.deepEqual(registrations, secure ? [["/sw.js", "/"]] : []);
    assert.equal(node("offline").hidden, false);
    assert.equal(node("approve").disabled, true);
    await node("access").submit({ preventDefault() {} });
    assert.equal(node("status").textContent, undefined);
    assert.equal(node("install-hint").hidden, !(ios && safari && !standalone));
    if (!node("install-hint").hidden) {
      node("dismiss-hint").click();
      assert.equal(node("install-hint").hidden, true);
    }
  }
});

test("an offline shell reloads once the live page answers, and a new fragment reloads the page", async () => {
  const listeners = {};
  let tick;
  let reloads = 0;
  let reachable = false;
  const requests = [];
  const node = (() => { const nodes = new Map(); return id => {
    if (!nodes.has(id)) nodes.set(id, { hidden: true, focus() {}, addEventListener(type, fn) { this[type] = fn; } });
    return nodes.get(id);
  }; })();
  const context = {
    document: { documentElement: { hasAttribute: name => name === "data-offline" }, getElementById: node },
    location: { hash: "#approve=opaque_123", reload() { reloads += 1; } },
    window: { isSecureContext: false, matchMedia: () => ({ matches: false }), addEventListener(type, fn) { listeners[type] = fn; } },
    navigator: { onLine: true, userAgent: "Test" },
    setInterval(fn, ms) { assert.equal(ms, 5000); tick = fn; return 1; },
    async fetch(path, init) {
      requests.push([path, init.method, init.cache]);
      if (!reachable) throw new TypeError("offline");
      return new Response(null, { status: 200 });
    },
  };
  vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
  await tick();
  assert.equal(reloads, 0);
  reachable = true;
  await listeners.focus();
  assert.equal(reloads, 1);
  assert.deepEqual(requests, [["/", "HEAD", "no-store"], ["/", "HEAD", "no-store"]]);
  node("review").hidden = false;
  listeners.hashchange();
  assert.equal(reloads, 2);
  assert.equal(node("review").hidden, true);
  for (const id of ["approve", "reject"]) {
    assert.equal(node(id).hidden, true);
    assert.equal(node(id).disabled, true);
  }
});

test("a fragment change disables every action before the reload", () => {
  const listeners = {};
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { hidden: false, focus() {}, addEventListener(type, fn) { this[type] = fn; } });
    return nodes.get(id);
  };
  const context = {
    document: { documentElement: { hasAttribute: () => false }, getElementById: node },
    location: { hash: "", reload() {} },
    window: { isSecureContext: false, matchMedia: () => ({ matches: false }), addEventListener(type, fn) { listeners[type] = fn; } },
    navigator: { onLine: true, userAgent: "Test" },
    setInterval: () => 1,
    fetch: async () => Response.json({ signedIn: false, keyPathEnabled: false }),
  };
  vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
  for (const id of ["begin", "enroll"]) node(id).disabled = false;
  listeners.hashchange();
  for (const id of ["begin", "enroll", "approve", "reject"]) assert.equal(node(id).disabled, true, id);
  assert.equal(context.document.documentElement.hidden, true);
});

test("a registered tester can turn approval alerts on and off", async () => {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { focus() {}, addEventListener(type, fn) { this[type] = fn; } });
    return nodes.get(id);
  }
  node("access-key").value = "tester";
  const calls = [];
  const endpoint = "https://web.push.apple.com/example";
  const subscription = { endpoint, keys: { private: true }, async unsubscribe() { calls.push("unsubscribe locally"); return true; } };
  const Notification = { permission: "default", async requestPermission() { calls.push("permission"); return this.permission = "granted"; } };
  const pushManager = {
    async getSubscription() { return null; },
    async subscribe(options) {
      calls.push("subscribe locally");
      assert.equal(options.userVisibleOnly, true);
      assert.deepEqual([...options.applicationServerKey], [251, 255]);
      return subscription;
    },
  };
  const context = {
    document: { getElementById: node, documentElement: { hasAttribute: () => false } },
    location: { hash: "" }, window: { addEventListener() {}, PushManager: {}, Notification },
    localStorage: { getItem: () => "registered" }, Notification, atob, setInterval() {},
    navigator: { serviceWorker: { ready: Promise.resolve({ pushManager }) } },
    async fetch(path, init) {
      const route = path.replace("/api/", "");
      if (route === "session") return Response.json({ signedIn: false, keyPathEnabled: true });
      calls.push(route);
      if (route === "approval/start") return Response.json({ summary: "Fixed simulation" });
      if (route === "push/key") return Response.json({ publicKey: "-_8" });
      assert.equal(init.method, "POST");
      assert.equal(init.headers.authorization, "Bearer tester");
      assert.deepEqual(JSON.parse(init.body), { endpoint });
      return Response.json({ ok: true });
    },
  };
  vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
  const event = { preventDefault() {} };
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("alerts").hidden, true);
  assert.equal(node("access").hidden, false);
  await node("access").submit(event);
  assert.equal(node("alerts").hidden, false);
  await node("enable-alerts").click(event);
  assert.equal(node("alerts-on").hidden, false);
  assert.equal(node("disable-alerts").hidden, false);
  await node("disable-alerts").click(event);
  assert.equal(node("alerts-on").hidden, true);
  assert.equal(node("enable-alerts").hidden, false);
  assert.deepEqual(calls, ["approval/start", "permission", "push/key", "subscribe locally", "push/subscribe",
    "push/unsubscribe", "unsubscribe locally"]);
});

test("passkey sign-in opens an empty inbox without a shared key", async () => {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { ...domElement(), hidden: true, focus() {} });
    return nodes.get(id);
  }
  const calls = [];
  const context = {
    document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
    location: { hash: "" }, window: { addEventListener() {} }, setInterval() {},
    PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    navigator: { credentials: { get: async () => ({ toJSON: () => ({ id: "credential" }) }) } },
    async fetch(path, init) {
      const route = path.replace("/api/", "");
      calls.push(route);
      if (route === "session") return Response.json({ signedIn: false, keyPathEnabled: false });
      assert.equal(init.headers.authorization, undefined);
      if (route === "pending") return Response.json([]);
      if (route === "session/start") return Response.json({ id: "signin", options: {} });
      if (route === "session/finish") return Response.json({ credentialId: "credential" });
      assert.fail(`Unexpected route: ${route}`);
    },
  };
  vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("account").hidden, false);
  assert.equal(node("access").hidden, true);
  await node("signin").click({ preventDefault() {} });
  assert.equal(node("account").hidden, true);
  assert.equal(node("signout").hidden, false);
  assert.equal(node("inbox").hidden, false);
  assert.equal(node("review").hidden, true);
  assert.equal(node("inbox-status").textContent, "No agent request is waiting right now.");
  assert.deepEqual(calls, ["session", "session/start", "session/finish", "pending"]);
});

for (const mode of ["unavailable", "refused", "clipboard-blocked", "legacy", "expired-session"]) {
  test(`recovers the exact approval URL with browser scenario ${mode}`, async () => {
    const id = crypto.randomUUID();
    const nodes = new Map(), routes = [], copied = [];
    let focused, selected;
    let status = "pending";
    const node = key => {
      if (!nodes.has(key)) nodes.set(key, { ...domElement(),
        focus() { focused = key; },
        select() { selected = key; },
        addEventListener(event, callback) { this[event] = callback; },
      });
      return nodes.get(key);
    };
    const get = async () => { throw Object.assign(new Error("Embedded browser refusal"), { name: "NotAllowedError" }); };
    const context = {
      window: { addEventListener() {} },
      setInterval: () => 1, clearInterval() {},
      location: { origin: "https://pulse.example.test", pathname: "/staging/", search: "?private=ignore", hash: "#approve=" + id },
      document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
      localStorage: { getItem: () => "registered" },
      PublicKeyCredential: mode === "unavailable" ? undefined : { parseRequestOptionsFromJSON: x => x },
      navigator: {
        credentials: { get },
        clipboard: {
          async writeText(value) {
            if (mode === "clipboard-blocked") throw new Error("Clipboard unavailable");
            copied.push(value);
          },
        },
      },
      async fetch(path) {
        const route = path.replace("/api/", "");
        routes.push(route);
        if (route === "session") return Response.json({ signedIn: mode !== "legacy", keyPathEnabled: mode === "legacy" });
        if (route === "pending") return Response.json([]);
        if (route === "proposal") return Response.json({ ...reviewFields, status, tool: "payments.send",
          summary: "Review simulated payment", args: { amountMinor: 1234, recipient: "test@example.test", currency: "EUR" },
          expiresAt: Date.now() + 60000,
        });
        if (route === "approval/start") return Response.json({ id: "fresh-challenge", options: {} });
        if (route === "approval/abandon") {
          return mode === "expired-session" ? Response.json({ error: "unauthorized" }, { status: 401 })
            : Response.json({ abandoned: true });
        }
        if (route === "approval/reject") {
          status = "rejected";
          return Response.json({ rejected: true });
        }
        assert.fail("Approval must not continue after a refused passkey: " + route);
      },
    };
    vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
    await new Promise(resolve => setImmediate(resolve));
    if (mode === "legacy") {
      node("access-key").value = "fixture";
      await node("access").submit({ preventDefault() {} });
      assert.equal(node("passkey-recovery").hidden, false);
      assert.equal(node("approval-recovery-url").value, "https://pulse.example.test/#approve=" + id);
      assert.deepEqual(routes, ["session", "proposal"]);
    }
    await node("approve").click({ preventDefault() {} });
    assert.equal(node("passkey-recovery").hidden, false);
    assert.equal(node("approval-recovery-link").hidden, false);
    const canonical = "https://pulse.example.test/#approve=" + id;
    assert.equal(node("approval-recovery-url").value, canonical);
    assert.equal(node("approve").disabled, mode === "expired-session");
    const expected = mode === "legacy" ? ["session", "proposal"] : ["session", "pending", "proposal"];
    if (mode !== "unavailable") expected.push("approval/start");
    if (mode !== "unavailable" && mode !== "legacy") expected.push("approval/abandon");
    assert.deepEqual(routes, expected);
    if (mode === "legacy" || mode === "expired-session") {
      assert.match(node("passkey-recovery-detail").textContent, /wait for it to expire/);
      assert.match(node("passkey-recovery-detail").textContent, /ask the agent for a new request/);
    }
    await node("copy-approval-link").click();
    if (mode === "clipboard-blocked") {
      assert.equal(focused, "approval-recovery-url");
      assert.equal(selected, "approval-recovery-url");
      assert.match(node("status").textContent, /Select and copy/);
      await node("reject").click({ preventDefault() {} });
      assert.deepEqual(routes.slice(-3), ["approval/start", "approval/reject", "proposal"]);
      assert.equal(node("passkey-recovery").hidden, true);
    } else {
      assert.deepEqual(copied, [canonical]);
      assert.match(node("status").textContent, /Approval link copied/);
    }
  });
}

for (const scenario of ["one", "empty", "unavailable", "restored", "fresh"]) {
  test(`the approval inbox handles ${scenario} without automatically starting practice`, async () => {
    const id = "opaque_pending_1";
    const routes = [];
    const replaced = [];
    let reloads = 0;
    const nodes = new Map();
    const node = key => {
      if (!nodes.has(key)) nodes.set(key, { ...domElement(), hidden: true, focus() {} });
      return nodes.get(key);
    };
    const root = scenario === "restored" || scenario === "fresh";
    const location = { pathname: "/", hash: root ? "" : "#pending", reload() { reloads += 1; } };
    const context = {
      window: { addEventListener() {} }, setInterval: () => 1, clearInterval() {},
      location, history: { replaceState: (...args) => replaced.push(args) },
      document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
      localStorage: { getItem: () => "registered", setItem() {} }, PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
      navigator: { credentials: { get: async () => ({ toJSON: () => ({}) }) } },
      async fetch(path, init) {
        const route = path.replace("/api/", "");
        if (route === "session") return Response.json({ signedIn: scenario !== "fresh", keyPathEnabled: false });
        routes.push(route);
        if (route === "session/start") return Response.json({ id: "session", options: {} });
        if (route === "session/finish") return Response.json({ credentialId: "registered" });
        assert.equal(route, "pending");
        if (scenario === "unavailable") return Response.json({ error: "unknown" }, { status: 503 });
        const row = { id, title: "Payment", summary: "Pay invoice", risk: "high", expiresAt: Date.now() + 60000 };
        return Response.json(scenario === "one" || root ? [row] : []);
      },
    };
    vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    if (scenario === "fresh") await node("signin").click({ preventDefault() {} });
    assert.deepEqual(routes, scenario === "fresh" ? ["session/start", "session/finish", "pending"] : ["pending"]);
    if (scenario === "one") {
      assert.equal(location.hash, "#approve=" + id);
      assert.equal(reloads, 1);
    } else {
      assert.equal(reloads, 0);
      assert.equal(node("inbox").hidden, false);
      assert.equal(node("review").hidden, true);
      assert.equal(node("requests").children.length, root ? 1 : 0);
      assert.equal(node("inbox-status").textContent, root ? "" : scenario === "empty"
        ? "No agent request is waiting right now." : "Staging is unavailable. Try again.");
      assert.deepEqual(JSON.parse(JSON.stringify(replaced)), scenario === "empty" ? [[null, "", "/"]] : []);
    }
  });
}

test("a #pending tap with no remembered passkey says only that nothing waits", async () => {
  const routes = [];
  const replaced = [];
  const nodes = new Map();
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, { ...domElement(), hidden: true, focus() {} });
    return nodes.get(key);
  };
  const context = {
    window: { addEventListener() {} }, setInterval: () => 1, clearInterval() {},
    location: { pathname: "/", hash: "#pending", reload: assert.fail },
    history: { replaceState: (...args) => replaced.push(args) },
    document: { getElementById: node, documentElement: { hasAttribute: () => false } },
    localStorage: { getItem: () => null }, PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    navigator: { credentials: { get: async () => ({ toJSON: () => ({}) }) } },
    async fetch(path) {
      const route = path.replace("/api/", "");
      if (route === "session") return Response.json({ signedIn: true, keyPathEnabled: false });
      routes.push(route);
      return Response.json([]);
    },
  };
  vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(routes, ["pending"]);
  assert.deepEqual(JSON.parse(JSON.stringify(replaced)), [[null, "", "/"]]);
  assert.equal(node("inbox-status").textContent, "No agent request is waiting right now.");
  assert.equal(node("practice").hidden, true);
});

test("two waiting requests open an inbox with a review button for each request", async () => {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { ...domElement(), hidden: true, focus() {} });
    return nodes.get(id);
  };
  const location = { hash: "#pending" };
  const context = {
    document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
    window: { addEventListener() {} }, location, setInterval() {}, navigator: {},
    async fetch(path) {
      if (path === "/api/session") return Response.json({ signedIn: true });
      assert.equal(path, "/api/pending");
      return Response.json(["opaque_12", "opaque_34"].map(id => ({
        id, risk: "critical", title: "Delete data", summary: "Delete <img>", expiresAt: Date.now() + 60000,
      })));
    },
  };
  vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("inbox").hidden, false);
  assert.equal(node("waiting").textContent, "Waiting requests (2)");
  const buttons = node("requests").children;
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons[1].children.map(el => el.textContent), ["Delete data", "Delete <img>", "Critical", "1 min left"]);
  buttons[1].click();
  assert.equal(location.hash, "#approve=opaque_34");
});
