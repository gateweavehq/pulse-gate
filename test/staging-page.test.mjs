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
    setAttribute(name, value) { this[name] = value; },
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
        if (route === "policy") { routes.push(route); return Response.json([]); }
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
    assert.match(node("details").textContent, /Send a payment[\s\S]*"amountMinor": 1234/);
    assert.doesNotMatch(node("details").textContent, /payments\.send/);
    assert.equal(node("consequences").textContent, "€12.34 will be sent to vendor@gateweave.com. Test only — no money moves.");
    assert.equal(node("facts").children[1].textContent, "<img>");
    assert.match(node("summary").textContent, /<img>/);
    assert.equal(node("risk").textContent, "High");
    assert.equal(node("reason").textContent, "Reason: Pay invoice 34");
    assert.match(node("expiry").textContent, /Expires in/);
    assert.equal(node("redeem").hidden, true);
    await node(decision).click(event);
    assert.deepEqual(routes, ["pending", "proposal", "policy", "approval/start", "approval/" + (decision === "approve" ? "finish" : "reject"), "proposal"]);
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
        if (route === "policy") return Response.json([]);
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
    assert.deepEqual(routes, ["enroll/start", "enroll/finish", "pending", "policy"]);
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
    assert.deepEqual(routes, ["enroll/start", "enroll/finish", "pending", "policy", "approval/start", "approval/finish", "redeem"]);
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

test("signed-out sign-in is visible outside Details and offers invite entry", async () => {
  const html = readFileSync(new URL("../staging/assets/index.html", import.meta.url), "utf8");
  const visible = html.replace(/<details\b[\s\S]*?<\/details>/g, "");
  assert.match(visible, /<button id="signin"(?:(?!hidden)[^>])*>Sign in with passkey<\/button>/);
  assert.match(visible, /id="show-invite"[^>]*>I have an invite/);
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { ...domElement(), focus() {}, addEventListener(type, listener) { this[type] = listener; } });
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
      if (route === "pending" || route === "policy") return Response.json([]);
      if (route === "session/start") return Response.json({ id: "signin", options: {} });
      if (route === "session/finish") return Response.json({ credentialId: "credential" });
      assert.deepEqual(JSON.parse(init.body), { credentialId: "credential" });
      return Response.json({ summary: "Fixed simulation" });
    },
  };
  vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("account").hidden, false);
  assert.equal(node("access").hidden, true);
  assert.equal(node("enrollment").hidden, true);
  node("show-invite").click();
  assert.equal(node("enrollment").hidden, false);
  await node("signin").click({ preventDefault() {} });
  assert.equal(node("account").hidden, true);
  assert.equal(node("signout").hidden, false);
  assert.deepEqual(calls, ["session", "session/start", "session/finish", "pending", "policy"]);
  assert.equal(node("practice").hidden, false);
  await node("practice").click({ preventDefault() {} });
  assert.equal(node("review").hidden, false);
  assert.deepEqual(calls, ["session", "session/start", "session/finish", "pending", "policy", "approval/start"]);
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
        if (route === "pending" || route === "policy") return Response.json([]);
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
    const expected = mode === "legacy" ? ["session", "proposal"] : ["session", "pending", "proposal", "policy"];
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

for (const waiting of [true, false]) {
  test(`a #pending notification tap ${waiting ? "opens the waiting agent request" : "falls back to the page when nothing waits"}`, async () => {
    const id = "opaque_pending_1";
    const routes = [];
    const replaced = [];
    let reloads = 0;
    const nodes = new Map();
    const node = key => {
      if (!nodes.has(key)) nodes.set(key, { hidden: true, focus() {}, addEventListener(type, fn) { this[type] = fn; } });
      return nodes.get(key);
    };
    const location = { pathname: "/", hash: "#pending", reload() { reloads += 1; } };
    const context = {
      window: { addEventListener() {} }, setInterval: () => 1, clearInterval() {},
      location, history: { replaceState: (...args) => replaced.push(args) },
      document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
      localStorage: { getItem: () => "registered" }, PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
      navigator: { credentials: { get: async () => ({ toJSON: () => ({}) }) } },
      async fetch(path, init) {
        const route = path.replace("/api/", "");
        if (route === "session") return Response.json({ signedIn: true, keyPathEnabled: false });
        routes.push(route);
        if (route === "policy") return Response.json([]);
        if (route === "pending") return Response.json(waiting ? [{ id }] : []);
        return Response.json({ id: "challenge", options: {} });
      },
    };
    vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(routes[0], "pending");
    if (waiting) {
      assert.equal(location.hash, "#approve=" + id);
      assert.equal(reloads, 1);
      assert.deepEqual(routes, ["pending"]);
    } else {
      assert.equal(reloads, 0);
      assert.deepEqual(routes, ["pending", "policy"]);
      assert.deepEqual(JSON.parse(JSON.stringify(replaced)), [[null, "", "/"]]);
      assert.equal(node("status").textContent, "No requests waiting. You'll get a notification when an agent asks.");
    }
  });
}

test("a #pending tap with no remembered passkey says only that nothing waits", async () => {
  const routes = [];
  const replaced = [];
  const nodes = new Map();
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, { hidden: true, focus() {}, addEventListener(type, fn) { this[type] = fn; } });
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
  assert.deepEqual(routes, ["pending", "policy"]);
  assert.deepEqual(JSON.parse(JSON.stringify(replaced)), [[null, "", "/"]]);
  assert.equal(node("status").textContent, "No requests waiting. You'll get a notification when an agent asks.");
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

async function installedPage({ count = 0, waiting = true, badges = true } = {}) {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { ...domElement(), hidden: true, focus() {} });
    return nodes.get(id);
  }
  const messages = [];
  const worker = { ...domElement(), postMessage(message) { messages.push(message.type); } };
  const registration = { ...domElement(), waiting: waiting ? worker : null };
  const serviceWorker = { ...domElement(), controller: {}, register: async () => registration };
  const badgeCalls = [];
  const routes = [];
  const location = { hash: "", reloads: 0, reload() { this.reloads++; } };
  const prompt = Promise.withResolvers();
  const navigator = { serviceWorker, credentials: { get: () => prompt.promise } };
  if (badges) {
    navigator.setAppBadge = number => badgeCalls.push(number);
    navigator.clearAppBadge = () => badgeCalls.push("clear");
  }
  const context = {
    window: { ...domElement(), isSecureContext: true }, navigator, location, setInterval() {},
    document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
    localStorage: { getItem: () => "registered" }, PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    async fetch(path) {
      routes.push(path);
      if (path === "/api/session") return Response.json({ signedIn: true, keyPathEnabled: false });
      if (path === "/api/policy") return Response.json([]);
      if (path === "/api/pending") return Response.json(Array.from({ length: count }, (_, i) => ({
        id: "pending_" + i, title: "Delete data", summary: "Delete orders", risk: "critical", expiresAt: Date.now() + 60000,
      })));
      if (path === "/api/approval/start") return Response.json({ id: "challenge", options: {}, summary: "Practice" });
      if (path === "/api/approval/finish") return Response.json({ token: "receipt" });
      assert.fail(path);
    },
  };
  vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
  await new Promise(resolve => setImmediate(resolve));
  return { node, routes, badgeCalls, worker, registration, messages, serviceWorker, location, prompt };
}

const clickEvent = { preventDefault() {} };

test("empty signed-in home starts practice only on request", async () => {
  const { node, routes } = await installedPage();
  assert.deepEqual(routes, ["/api/session", "/api/pending", "/api/policy"]);
  assert.equal(node("status").textContent, "No requests waiting. You'll get a notification when an agent asks.");
  assert.equal(node("alerts").hidden, false);
  assert.equal(node("alerts-off").hidden, false);
  assert.equal(node("practice").hidden, false);
  await node("practice").click(clickEvent);
  assert.equal(routes.at(-1), "/api/approval/start");
  assert.equal(node("requester").textContent, "Practice request (not from an agent)");
});

test("pending sets the app badge to three and clears it at zero", async () => {
  assert.deepEqual((await installedPage({ count: 3 })).badgeCalls, [3]);
  assert.deepEqual((await installedPage()).badgeCalls, ["clear"]);
  assert.equal((await installedPage({ badges: false, count: 3 })).node("inbox").hidden, false);
});

test("Reload asks an already waiting or newly installed worker to activate", async () => {
  for (const waiting of [true, false]) {
    const { node, registration, worker, messages } = await installedPage({ waiting });
    if (!waiting) {
      assert.equal(node("update").hidden, true);
      registration.installing = worker;
      registration.updatefound();
      worker.state = "installed";
      worker.statechange();
    }
    assert.equal(node("update").hidden, false);
    node("reload").click();
    assert.deepEqual(messages, ["SKIP_WAITING"]);
  }
});

test("controllerchange defers reload until approval finishes", async () => {
  const { node, serviceWorker, prompt, location, routes } = await installedPage();
  await node("practice").click(clickEvent);
  const approval = node("approve").click(clickEvent);
  serviceWorker.controllerchange();
  assert.equal(location.reloads, 0);
  prompt.resolve({ toJSON: () => ({}) });
  await approval;
  assert.equal(routes.at(-1), "/api/approval/finish");
  assert.equal(location.reloads, 1);
});

for (const retryFails of [false, true]) {
  test("rules and history use textContent and step-up retries once, retry fails = " + retryFails, async () => {
    const nodes = new Map();
    function node(id) {
      if (!nodes.has(id)) nodes.set(id, Object.assign(domElement(), { focus() {} }));
      return nodes.get(id);
    }
    const writes = [];
    let prompts = 0;
    const context = {
      setInterval() {}, window: { addEventListener() {} }, location: { hash: "" },
      document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
      localStorage: { getItem: () => "registered", setItem() {} },
      PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
      navigator: { credentials: { get() {
        prompts++;
        assert.equal(node("status").textContent, "Confirm with your passkey to change automatic approvals");
        return { toJSON: () => ({}) };
      } } },
      async fetch(path, init) {
        if (path === "/api/session") return Response.json({ signedIn: true });
        if (path === "/api/pending") return Response.json([]);
        if (path === "/api/session/start") return Response.json({ id: "signin", options: {} });
        if (path === "/api/session/finish") return Response.json({ credentialId: "registered" });
        if (path === "/api/history") return Response.json([{ title: "<script>", summary: "<img>", decidedBy: "Automatic: Payments rule", decidedAt: 1 }]);
        if (init.method === "GET") return Response.json([
          { action: "payments.refund", id: "refund", valid: false, problem: "Daily limit is lower than the per-request limit", maxAmountMinor: 3000, dailyLimitMinor: 1000 },
          { action: "email.send", id: "rule", agentId: "<img>", valid: true, dailyLimitMinor: 5, usedCount: 2 },
        ]);
        writes.push(JSON.parse(init.body));
        if (!writes.at(-1).revoke && (writes.length === 1 || retryFails)) return Response.json({ error: "step_up_required" }, { status: 403 });
        return Response.json({});
      },
    };
    vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(node("preferences").hidden, false);
    const rows = node("rules").children;
    assert.deepEqual(rows.map(row => row.children[0].textContent), ["Payments", "Refunds", "Single-recipient emails", "Single-recipient emails"]);
    assert.equal(rows[0].children[1].textContent, "Off: always asks you");
    assert.equal(rows[1].children[1].textContent, "Needs fixing: daily limit is lower than the per-request limit");
    assert.equal(rows[3].children[1].textContent, "Up to 5 emails a day: 2 sent today");
    assert.equal(rows[3].children[2].textContent, "Only for agent <img>");
    assert.doesNotMatch(JSON.stringify(rows), /payments\.|email\.send/);
    node("history").open = true;
    await node("history").toggle();
    assert.equal(node("decisions").children[0].children[0].textContent, "<script>");
    assert.equal(node("decisions").children[0].children[1].textContent, "<img>");
    assert.match(node("decisions").children[0].children[2].textContent, /Automatic: Payments rule/);
    rows[1].children[2].children[0].click();
    assert.equal(node("maximum").value, "30");
    assert.equal(node("daily").value, "10");
    assert.equal(node("save-rule").disabled, true);
    assert.match(node("rule-error").textContent, /at least/);
    rows[3].children[3].children[0].click();
    node("presets").children[1].click();
    assert.equal(node("daily").value, "20");
    node("daily").value = "51";
    node("rule-form").input();
    assert.equal(node("save-rule").disabled, true);
    rows[0].children[2].children[0].click();
    node("presets").children[0].click();
    assert.deepEqual([node("maximum").value, node("daily").value], ["10", "50"]);
    node("presets").children[1].click();
    assert.deepEqual([node("maximum").value, node("daily").value], ["30", "100"]);
    assert.equal(node("save-rule").disabled, false);
    for (const [each, day] of [["30","10"], ["101","200"], ["10","501"]]) {
      node("maximum").value = each;
      node("daily").value = day;
      node("rule-form").input();
      assert.equal(node("save-rule").disabled, true);
    }
    node("maximum").value = "1.23";
    node("daily").value = "5";
    await node("rule-form").submit({ preventDefault() {} });
    assert.equal(prompts, 1);
    const rule = { action: "payments.send", maxAmountMinor: 123, dailyLimitMinor: 500 };
    assert.deepEqual(writes, [rule, rule]);
    assert.equal(node("daily").value, "5");
    assert.equal(node("maximum").value, "1.23");
    const off = node("rules").children[3].children[3].children[1];
    assert.equal(off.textContent, "Turn off");
    await off.click();
    assert.deepEqual(writes.at(-1), { revoke: "rule" });
    node("rules").children[3].children[3].children[0].click();
    node("presets").children[2].click();
    await node("rule-form").submit({ preventDefault() {} });
    assert.deepEqual(writes.at(-1), { action: "email.send", agentId: "<img>", dailyLimitMinor: 50 });
  });
}
