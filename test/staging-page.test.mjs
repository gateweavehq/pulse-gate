import cameraCrop from "../dist/crop.js";
import rejectReasons from "../shared/reject-reasons.cjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { consentSummary, consentText } from "../shared/consent.cjs";
import vm from "node:vm";
import { policyGuide } from "../dist/worker/actions.mjs";

const reviewFields = {
  title: "Send a payment", agentName: "Finance", risk: "high", reason: "Pay invoice 34", receiptExpiresAt: Date.now() + 120000,
  facts: [["Recipient", "<img>"]], consequence: "€12.34 will be sent to vendor@gateweave.com. Test only. No money moves.",
};

function runPage(context) {
  const { document, window, location } = context;
  const node = document.getElementById;
  const stack = [];
  const replaceState = (state, _, hash) => {
    context.history.state = state;
    location.hash = hash;
  };
  context.history ??= { replaceState };
  context.history.pushState = (state, title, hash) => {
    stack.push(location.hash);
    replaceState(state, title, hash);
  };
  context.history.back = () => {
    location.hash = stack.pop();
    return window.hashchange();
  };
  const listen = window.addEventListener;
  window.addEventListener = function(type, listener) {
    listen.call(this, type, listener);
    this[type] = listener;
  };
  window.scrollTo = window.clearTimeout = () => {};
  window.setTimeout = (callback, delay) => { window.timer = { callback, delay }; };

  for (const id of ["alert-switch", "tab-requests", "tab-rules", "tab-settings", "tab-history", "requests", "facts", "rules", "decisions", "always-list", "live-examples"]) {
    const item = node(id);
    if (!item.setAttribute) Object.assign(item, domElement());
  }
  for (const id of ["sheet", "reject-sheet", "decision", "device-sheet"]) {
    node(id).showModal = function() { this.open = true; };
    node(id).close = function() { this.open = false; };
  }
  node("reject-reasons").append ??= domElement().append;
  node("reject-reasons").children ??= [];
  context.rejectReasons = rejectReasons;
  node("skeleton").hidden = false;
  document.addEventListener ??= domElement().addEventListener;
  document.createElement ??= domElement;
  window.clearInterval = () => {};
  for (const id of ["approve", "title", "live-fit", "type-instead", "status", "invite-visibility", "sheet-status"]) {
    node(id).setAttribute ??= domElement().setAttribute;
  }
  node("recipient-check").hidden = true;
  node("approve").before = test.mock.fn();
  node("typed-approve").after = test.mock.fn();
  context.consentText = consentText;
  context.ruleLimits={daily:50000,emails:50};
  document.createElementNS=()=>domElement();
  vm.runInNewContext(readFileSync("shared/hold.js", "utf8"), context);
  vm.runInNewContext(readFileSync(new URL("../staging/assets/app.js", import.meta.url), "utf8"), context);
}

function holdApprove(context, node) {
  node("approve").keydown({ type: "keydown", key: " ", preventDefault() {} });
  assert.equal(context.window.timer.delay, 1500);
  const release = () => {
    context.window.timer.callback();
    assert.equal(node("approve").textContent, "Release to approve");
    return node("approve").keyup({ key: " ", preventDefault() {} });
  };
  return context.location?.hash?.startsWith("#approve=") ? new Promise(resolve => setImmediate(() => resolve(release()))) : release();
}

function domElement() {
  return {
    style: {}, scrollIntoView() {}, focus() { this.focused = true; },
    setAttribute(name, value) { this[name] = value; },
    getAttribute(name) { return this[name] ?? null; },
    removeAttribute(name) { delete this[name]; },
    children: [], append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
    set innerHTML(_) { throw new Error("Server data must use textContent"); },
    addEventListener(type, listener) { this[type] = listener; },
  };
}

for (const [decision, requirePresence] of [["approve", false], ["reject", false], ["approve", true]]) {
  test(`linked page displays server details and completes ${decision} without redeeming (presence ${requirePresence})`, async () => {
    const id = crypto.randomUUID();
    const nodes = new Map();
    const routes = [];
    let status = "pending";
    const node = key => {
      if (!nodes.has(key)) nodes.set(key, { ...domElement(), focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(event, callback) { this[event] = callback; } });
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
          return Response.json({ ...reviewFields, requirePresence, ...(requirePresence && { presenceReady: true }), status, tool: "payments.send", summary: "Send €12.34 to <img> (test only)",
            args: { amountMinor: 1234, recipient: "vendor@gateweave.com", currency: "EUR" }, expiresAt: Date.now() + 60000 });
        }
        if (route === "approval/start") {
          assert.deepEqual(body, { credentialId: "registered", proposalId: id });
          return Response.json({ id: "challenge", options: {} });
        }
        if (decision === "reject") assert.deepEqual(body, { id: "challenge", reason: "wrong_recipient", note: "Check address" });
        assert.equal(body.id, "challenge");
        status = decision === "approve" ? "approved" : "rejected";
        return Response.json({ [status]: true });
      },
    };
    runPage(context);
    const event = { preventDefault() {} };
    await new Promise(resolve => setImmediate(resolve));
    assert.match(node("summary").textContent, /€12.34/);
    assert.equal(node("review-simulated").hidden, false);
    assert.equal(node("review-simulated").textContent, "Simulated");
    assert.match(node("details").textContent, /Send a payment[\s\S]*"amountMinor": 1234/);
    assert.doesNotMatch(node("details").textContent, /payments\.send/);
    assert.equal(node("camera-consent").hidden, !requirePresence);
    assert.equal(node("camera-details").open, false);
    assert.equal(node("consequences").textContent, reviewFields.consequence);
    if (requirePresence) {
      node("camera-details").open = true;
      assert.equal(node("consent-text").textContent, consentText);
      assert.equal(node("presence-panel").hidden, false);
      assert.match(node("presence-steps").textContent, /^Step 2 of 2/);
    }
    assert.equal(node("facts").children[1].textContent, "<img>");
    assert.match(node("summary").textContent, /<img>/);
    assert.equal(node("risk").textContent, "High");
    assert.equal(node("reason").textContent, "Reason: Pay invoice 34");
    assert.match(node("expiry").textContent, /Expires in/);
    assert.equal(node("redeem").hidden, true);
    if (requirePresence) await holdApprove(context, node);
    else await node(decision).click(event);
    if (decision === "reject") {
      assert.equal(node("reject-sheet").open, true);
      assert.equal(node("reject-simulated").hidden, false);
      const radios = node("reject-reasons").children.map(label => label.children[0]);
      assert.equal(radios.length, 5);
      assert.ok(radios.every(input => input.type === "radio" && !input.checked));
      assert.ok(radios[0].focused);
      radios[1].checked = true;
      node("reject-note").value = "Check address";
      node("reject-note").input();
      assert.equal(node("reject-count").textContent, "13 / 200");
      await node("reject-form").submit(event);
      assert.equal(node("reject-sheet").open, false);
    }
    assert.deepEqual(routes, ["pending", "proposal", "approval/start", "approval/" + (decision === "approve" ? "finish" : "reject"), "pending"]);
    assert.equal(context.location.hash, "#requests");
    assert.equal(node("review").hidden, true);
    assert.equal(node("inbox").hidden, false);
    assert.equal(node("result-simulated").hidden, false);
    assert.equal(node("outcome").textContent, decision === "approve" ? "Approved" : "Rejected");
    assert.match(node("result-info").textContent,/Finance.*Send €12.34/);
    assert.doesNotMatch(node("result-info").textContent, /\(test only\)/);
    assert.equal(node("result-simulated").hidden, false);
    assert.equal(node("result").hidden,false);
    assert.equal(node("result-detail").href,"#history/"+id);
  });
}

for (const expired of [false, true]) {
  test(`first-visit simulation registers a passkey and handles ${expired ? "an expired receipt" : "redemption"}`, async () => {
    const nodes = new Map();
    const event = { preventDefault() {} };
    const node = id => {
      if (!nodes.has(id)) nodes.set(id, { focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(type, listener) { this[type] = listener; } });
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
        return expired ? Response.json({ error: "receipt_expired" }, { status: 409 }) : Response.json({ simulated: true });
      },
    };
    runPage(context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(redirects, [[undefined, "", "/"]]);
    assert.equal(node("access").hidden, true);
    assert.equal(node("account").hidden, false);
    assert.equal(node("enrollment").hidden, false);
    await node("enrollment").submit(event);
    assert.deepEqual(routes, ["enroll/start", "enroll/finish", "pending"]);
    await node("practice").click(event);
    assert.equal(node("review").hidden, false);
    assert.equal(node("requester").textContent, "Practice request (not from an agent)");
    await holdApprove(context, node);
    assert.equal(node("redeem").hidden, false);
    assert.equal(node("approve").hidden, true);
    assert.equal(node("reject").hidden, true);
    await node("reject").click(event);
    await node("redeem").click(event);
    assert.match(node("status").textContent, expired ? /^This approval expired. Try another practice request./ : /ran in simulation/);
    assert.equal(node("status").role, expired ? "alert" : "status");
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
      if (!nodes.has(id)) nodes.set(id, { hidden: true, focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(type, fn) { this[type] = fn; } });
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
    runPage(context);
    assert.deepEqual(registrations, secure ? [["/sw.js", "/"]] : []);
    assert.equal(node("offline").hidden, false);
    assert.equal(node("approve").disabled, true);
    await node("access").submit({ preventDefault() {} });
    assert.equal(node("status").textContent, undefined);
    assert.equal(node("install-hint").hidden, !(ios && !standalone));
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
    if (!nodes.has(id)) nodes.set(id, { hidden: true, focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(type, fn) { this[type] = fn; } });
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
  runPage(context);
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
    if (!nodes.has(id)) nodes.set(id, { hidden: false, focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(type, fn) { this[type] = fn; } });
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
  runPage(context);
  for (const id of ["begin", "enroll"]) node(id).disabled = false;
  listeners.hashchange();
  for (const id of ["begin", "enroll", "approve", "reject"]) assert.equal(node(id).disabled, true, id);
  assert.notEqual(context.document.documentElement.hidden, true);
});

test("alerts subscribe only with a session: the access key path neither restores nor turns them on", async () => {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { ...domElement(), focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(type, fn) { this[type] = fn; } });
    return nodes.get(id);
  }
  node("access-key").value = "tester";
  const calls = [];
  const endpoint = "https://web.push.apple.com/example";
  const keys = { p256dh: "public-fixture", auth: "fixture" };
  const existing = { endpoint, toJSON: () => ({ keys }), async unsubscribe() { calls.push("unsubscribe locally"); return true; } };
  const Notification = { permission: "granted", async requestPermission() { calls.push("permission"); return this.permission; } };
  const pushManager = {
    async getSubscription() { calls.push("read subscription"); return existing; },
    async subscribe() { calls.push("subscribe locally"); return existing; },
  };
  let signedIn = false;
  const context = {
    document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
    location: { hash: "" }, window: { addEventListener() {}, PushManager: {}, Notification },
    localStorage: { getItem: () => "registered", setItem() {} }, Notification, atob, setInterval() {},
    PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    navigator: {
      credentials: { get: async () => ({ toJSON: () => ({}) }) },
      serviceWorker: { ready: Promise.resolve({ pushManager }), getRegistration: async () => ({ active: {}, pushManager }) },
    },
    async fetch(path, init) {
      const route = path.replace("/api/", "");
      if (route === "session") return Response.json({ signedIn, keyPathEnabled: true });
      calls.push(route);
      if (route === "approval/start") return Response.json({ summary: "Fixed simulation" });
      if (route === "push/key") return Response.json({ publicKey: "-_8" });
      if (route === "session/start") return Response.json({ id: "signin", options: {} });
      if (route === "session/finish") { signedIn = true; return Response.json({ credentialId: "registered" }); }
      if (route === "pending") return Response.json([]);
      if (route === "push/subscribe") {
        // The server answers 401 here without a session.
        assert.equal(signedIn, true, "push/subscribe without a session");
        assert.equal(init.headers.authorization, undefined);
        assert.deepEqual(JSON.parse(init.body), { endpoint, keys });
        return Response.json({ ok: true });
      }
      assert.fail("unexpected " + route);
    },
  };
  runPage(context);
  const event = { preventDefault() {} };
  await new Promise(resolve => setImmediate(resolve));
  await node("access").submit(event);
  assert.deepEqual(calls, ["approval/start"]);
  await node("alert-switch").click(event);
  assert.equal(node("alert-switch")["aria-checked"], "false");
  assert.equal(node("status").textContent, "Sign in to turn on alerts.");
  assert.deepEqual(calls, ["approval/start"]);

  // Signing in restores the device's existing subscription under the session.
  await node("signin").click(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["approval/start", "session/start", "session/finish", "pending", "read subscription", "push/subscribe"]);
  assert.equal(node("alert-switch")["aria-checked"], "true");
});

function ownedPage({ signedIn = true, keyPath = false, missing = [] } = {}) {
  const id = "request_owner_scope";
  const nodes = new Map(), routes = [];
  let session = signedIn, gone = false;
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, { ...domElement(), focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(event, callback) { this[event] = callback; } });
    return nodes.get(key);
  };
  const context = {
    window: { addEventListener() {} },
    setInterval: () => 1, clearInterval() {},
    location: { pathname: "/", hash: "#approve=" + id },
    document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
    localStorage: { getItem: () => "registered", setItem() {} }, PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    navigator: { credentials: { get: async () => ({ toJSON: () => ({}) }) } },
    async fetch(path) {
      const route = path.replace("/api/", "");
      if (route === "session") return Response.json({ signedIn: session, keyPathEnabled: keyPath });
      routes.push(route);
      if (route === "session/start") return Response.json({ id: "signin", options: {} });
      if (route === "session/finish") { session = true; return Response.json({ credentialId: "registered" }); }
      if (route === "pending" || route === "policy") return Response.json([]);
      // An unknown id, another approver's request and a read without a session all get this one answer.
      if (missing.includes(route)) gone = true;
      if ((route === "proposal" && (gone || !session)) || missing.includes(route)) {
        return Response.json({ error: "unavailable" }, { status: 404 });
      }
      if (route === "proposal") return Response.json({ ...reviewFields, status: "pending", tool: "payments.send",
        summary: "Send €12.34 to vendor (test only)", args: { amountMinor: 1234, recipient: "vendor@gateweave.com", currency: "EUR" },
        expiresAt: Date.now() + 60000 });
      if (route === "approval/start") return Response.json({ id: "challenge", options: {} });
      assert.fail("unexpected " + route);
    },
  };
  runPage(context);
  return { id, node, routes, context, settle: () => new Promise(resolve => setImmediate(resolve)) };
}

test("a 404 unavailable read of a request is shown as no longer available", async () => {
  const page = ownedPage({ missing: ["proposal"] });
  await page.settle();
  assert.deepEqual(page.routes, ["pending", "proposal"]);
  assert.equal(page.node("status").textContent, "This request is no longer available. Check History.");
  assert.equal(page.node("review").hidden, true);
  assert.equal(page.node("account").hidden, true);
});

for (const [route, decision] of [["approval/start", "approve"], ["approval/finish", "approve"], ["approval/reject", "reject"]]) {
  test(`a 404 unavailable from ${route} closes the request like approval_unavailable`, async () => {
    const page = ownedPage({ missing: [route] });
    const event = { preventDefault() {} };
    await page.settle();
    assert.equal(page.node("review").hidden, false);
    await page.node(decision).click(event);
    if (decision === "reject") {
      page.node("reject-reasons").children[0].children[0].checked = true;
      await page.node("reject-form").submit(event);
    }
    await page.settle();
    assert.equal(page.routes.at(-1), "proposal", "reconciles against the server");
    assert.equal(page.node("review").hidden, true);
    assert.equal(page.node("status").textContent, "We couldn’t confirm the decision. Check History before trying again.");
    assert.equal(page.node("outcome").textContent, undefined);
  });
}

test("a request opened from a push while signed out asks for sign-in, then reloads the card", async () => {
  const page = ownedPage({ signedIn: false });
  await page.settle();
  assert.deepEqual(page.routes, []);
  assert.equal(page.node("status").textContent, "Sign in to review this request.");
  assert.equal(page.node("account").hidden, false);
  assert.notEqual(page.node("review").hidden, false);
  await page.node("signin").click({ preventDefault() {} });
  await page.settle();
  assert.deepEqual(page.routes.slice(0, 3), ["session/start", "session/finish", "pending"]);
  assert.ok(page.routes.includes("proposal"));
  assert.equal(page.context.location.hash, "#approve=" + page.id);
  assert.equal(page.node("review").hidden, false);
  assert.match(page.node("summary").textContent, /€12.34/);
});

test("the access key path gets a 404 for a request and is asked to sign in, then sees the card", async () => {
  const page = ownedPage({ signedIn: false, keyPath: true });
  await page.settle();
  page.node("access-key").value = "fixture";
  await page.node("access").submit({ preventDefault() {} });
  assert.deepEqual(page.routes, ["proposal"]);
  assert.equal(page.node("status").textContent, "Sign in to review this request.");
  assert.equal(page.node("review").hidden, true);
  assert.equal(page.node("account").hidden, false);
  await page.node("signin").click({ preventDefault() {} });
  await page.settle();
  assert.equal(page.routes.at(-1), "proposal");
  assert.equal(page.node("review").hidden, false);
  assert.match(page.node("summary").textContent, /€12.34/);
});

test("signed-out sign-in is visible outside Details and offers invite entry", async () => {
  const html = readFileSync(new URL("../staging/assets/index.html", import.meta.url), "utf8");
  const visible = html.replace(/<details\b[\s\S]*?<\/details>/g, "");
  assert.match(visible, /<button id="signin"(?:(?!hidden)[^>])*>Sign in with passkey<\/button>/);
  assert.match(visible, /id="show-invite"[^>]*>Use an invite/);
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { ...domElement(), focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(type, listener) { this[type] = listener; } });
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
  runPage(context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("account").hidden, false);
  assert.equal(node("access").hidden, true);
  assert.equal(node("enrollment").hidden, true);
  node("show-invite").click();
  assert.equal(node("enrollment").hidden, false);
  await node("signin").click({ preventDefault() {} });
  assert.equal(node("account").hidden, true);
  assert.equal(node("signout").hidden, false);
  assert.deepEqual(calls, ["session", "session/start", "session/finish", "pending", "session"]);
  assert.equal(node("practice").hidden, false);
  await node("practice").click({ preventDefault() {} });
  assert.equal(node("review").hidden, false);
  assert.deepEqual(calls, ["session", "session/start", "session/finish", "pending", "session", "approval/start"]);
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
    const get = async () => { throw Object.assign(new Error("Embedded browser refusal"), { name: ["clipboard-blocked","legacy"].includes(mode)?"SecurityError":"NotAllowedError" }); };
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
    runPage(context);
    await new Promise(resolve => setImmediate(resolve));
    if (mode === "legacy") {
      node("access-key").value = "fixture";
      await node("access").submit({ preventDefault() {} });
      assert.equal(node("passkey-recovery").hidden, false);
      assert.equal(node("approval-recovery-url").value, "https://pulse.example.test/#approve=" + id);
      assert.deepEqual(routes, ["session", "proposal"]);
    }
    await node("approve").click({ preventDefault() {} });
    if(["refused","expired-session"].includes(mode)){
      assert.equal(node("passkey-recovery").hidden,true);
      assert.equal(node("approve").disabled,mode==="expired-session");
      assert.equal(routes.at(-1),"approval/abandon");
      assert.match(node("status").textContent,mode==="expired-session"?/session ended/:/Cancelled. Nothing was approved/);
      return;
    }
    assert.equal(node("passkey-recovery").hidden, false);
    assert.equal(node("approval-recovery-link").hidden, false);
    const canonical = "https://pulse.example.test/#approve=" + id;
    assert.equal(node("approval-recovery-url").value, canonical);
    assert.equal(node("approve").disabled, mode === "expired-session");
    assert.equal(node("retry-passkey").hidden, false);
    assert.equal(node("status").role, "alert");
    const expected = mode === "legacy" ? ["session", "proposal"] : ["session", "pending", "proposal"];
    if (mode !== "unavailable") expected.push("approval/start");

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
      await node("reject-form").submit({ preventDefault() {} });
      assert.deepEqual(routes.slice(-3), ["approval/start", "approval/reject", "pending"]);
      assert.equal(node("passkey-recovery").hidden, true);
    } else {
      assert.deepEqual(copied, [canonical]);
      assert.match(node("status").textContent, /Approval link copied/);
    }
  });
}

for (const waiting of [true, false]) {
  test(`a #pending notification tap ${waiting ? "shows a single card" : "falls back to the page when nothing waits"}`, async () => {
    const id = "opaque_pending_1";
    const routes = [];
    let reloads = 0;
    const nodes = new Map();
    const node = key => {
      if (!nodes.has(key)) nodes.set(key, { hidden: true, focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(type, fn) { this[type] = fn; } });
      return nodes.get(key);
    };
    const location = { pathname: "/", hash: "#pending", reload() { reloads += 1; } };
    const context = {
      window: { addEventListener() {} }, setInterval: () => 1, clearInterval() {},
      location,
      document: { createElement: domElement, getElementById: node, documentElement: { hasAttribute: () => false } },
      localStorage: { getItem: () => "registered" }, PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
      navigator: { credentials: { get: async () => ({ toJSON: () => ({}) }) } },
      async fetch(path, init) {
        const route = path.replace("/api/", "");
        if (route === "session") return Response.json({ signedIn: true, keyPathEnabled: false });
        routes.push(route);
        if (route === "policy") return Response.json([]);
        if (route === "pending") return Response.json(waiting ? [{ id, title: "Delete data", summary: "Delete orders", risk: "high", expiresAt: Date.now() + 50000 }] : []);
        return Response.json({ id: "challenge", options: {} });
      },
    };
    runPage(context);
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(routes, ["pending"]);
    assert.equal(reloads, 0);
    assert.equal(node("tab-requests")["aria-current"], "page");
    assert.equal(node("requests").children.length, waiting ? 1 : 0);
    assert.equal(node("empty").hidden, waiting);
    assert.equal(node("practice").hidden, waiting);
  });
}

test("a #pending tap with no remembered passkey says only that nothing waits", async () => {
  const routes = [];
  const nodes = new Map();
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, { hidden: true, focus() {}, removeAttribute(name) { delete this[name]; }, addEventListener(type, fn) { this[type] = fn; } });
    return nodes.get(key);
  };
  const context = {
    window: { addEventListener() {} }, setInterval: () => 1, clearInterval() {},
    location: { pathname: "/", hash: "#pending", reload: assert.fail },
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
  runPage(context);
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(routes, ["pending"]);
  assert.equal(node("practice").hidden, true);
  assert.equal(node("empty").hidden, false);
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
  runPage(context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("inbox").hidden, false);
  assert.equal(node("waiting").textContent, "2 requests waiting");
  const buttons = node("requests").children;
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons[1].children.map(el => el.textContent), ["Unknown agent", "Critical", "Delete data", "Delete <img>", undefined, "1 min left"]);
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
  runPage(context);
  await new Promise(resolve => setImmediate(resolve));
  return { node, routes, badgeCalls, worker, registration, messages, serviceWorker, location, prompt, window: context.window };
}

const clickEvent = { preventDefault() {} };

test("empty signed-in home starts practice only on request", async () => {
  const { node, routes } = await installedPage();
  assert.deepEqual(routes, ["/api/session", "/api/pending"]);
  assert.equal(node("empty").hidden, false);
  assert.equal(node("alerts").hidden, false);
  assert.equal(node("alert-switch")["aria-checked"], "false");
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

test("controllerchange offers reload and preserves the approval result", async () => {
  const { node, serviceWorker, prompt, location, routes, window } = await installedPage();
  await node("practice").click(clickEvent);
  const approval = holdApprove({ window }, node);
  serviceWorker.controllerchange();
  assert.equal(location.reloads, 0);
  prompt.resolve({ toJSON: () => ({}) });
  await approval;
  assert.equal(routes.at(-1), "/api/approval/finish");
  assert.equal(location.reloads, 0);
  assert.equal(node("update").hidden,false);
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
        const promptStatus = node("sheet").open ? "sheet-status" : "status";
        assert.equal(node(promptStatus).textContent, "Confirm with your passkey to change automatic approvals");
        return { toJSON: () => ({}) };
      } } },
      async fetch(path, init) {
        if (path === "/api/session") return Response.json({ signedIn: true });
        if (path === "/api/pending") return Response.json([]);
        if (path === "/api/session/start") return Response.json({ id: "signin", options: {} });
        if (path === "/api/session/finish") return Response.json({ credentialId: "registered" });
        if (path === "/api/history") return Response.json([{ title: "<script>", summary: "<img>", status: "approved", decidedBy: "Automatic: Payments rule", decidedAt: 1 }]);
        if (init.method === "GET") return Response.json({ guide: policyGuide(), rules: [
          { action: "payments.refund", id: "refund", valid: false, problem: "Daily limit is lower than the per-request limit", maxAmountMinor: 3000, dailyLimitMinor: 1000 },
          { action: "email.send", id: "rule", agentId: "<img>", valid: true, dailyLimitMinor: 5, usedCount: 2 },
        ] });
        writes.push(JSON.parse(init.body));
        if (!writes.at(-1).revoke && (writes.length === 1 || retryFails)) return Response.json({ error: "step_up_required" }, { status: 403 });
        return Response.json({});
      },
    };
    runPage(context);
    await new Promise(resolve => setImmediate(resolve));
    context.location.hash = "#history";
    await context.window.hashchange();
    const record = node("decisions").children[1].children;
    assert.equal(record[0].textContent, "<script>");
    assert.equal(record[1].textContent, "<img>");
    assert.match(record[4].textContent, /Automatic: Payments rule/);
    context.location.hash = "#rules";
    await context.window.hashchange();
    assert.equal(node("preferences").hidden, false);
    const rows = node("rules").children;
    assert.deepEqual(rows.map(row => row.children[0].textContent), ["Payments", "Refunds", "Single-recipient emails", "Single-recipient emails"]);
    assert.equal(node("rule-count").textContent, "1 rule on");
    assert.equal(rows[0].children[1].textContent, "Off: asks you every time");
    assert.equal(rows[1].children[1].textContent, "Needs fixing: daily limit is lower than the per-request limit");
    assert.equal(rows[3].children[1].textContent, "Up to 5 emails a day");
    assert.equal(rows[3].children[2].textContent, "Only for agent <img>");
    assert.doesNotMatch(JSON.stringify(rows), /payments\.|email\.send/);
    rows[1].children[2].children[0].click();
    assert.equal(node("sheet").open, true);
    assert.equal(node("maximum").value, "30");
    assert.equal(node("daily").value, "10");
    assert.equal(node("save-rule").disabled, true);
    assert.match(node("rule-error").textContent, /at least/);
    node("cancel-rule").click();
    assert.equal(node("sheet").open, false);
    assert.deepEqual(writes, []);
    rows[3].children[3].children[0].click();
    node("presets").children[1].click();
    assert.equal(node("daily").value, "20");
    node("daily").value = "51";
    node("rule-form").input();
    assert.equal(node("save-rule").disabled, true);
    node("cancel-rule").click();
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
    assert.equal(node("sheet").open, retryFails);
    if (retryFails) node("cancel-rule").click();
    const off = node("rules").children[3].children[3].children[1];
    assert.equal(off.textContent, "Turn off");
    await off.click();
    assert.deepEqual(writes.at(-1), { revoke: "rule" });
    assert.equal(node("undo").hidden, false);
    assert.equal(node("notice").textContent, "Single-recipient emails rule turned off ·");
    await node("undo").click(clickEvent);
    assert.deepEqual(writes.at(-1), { action: "email.send", agentId: "<img>", dailyLimitMinor: 5 });
    node("rules").children[3].children[3].children[0].click();
    node("presets").children[2].click();
    await node("rule-form").submit({ preventDefault() {} });
    assert.deepEqual(writes.at(-1), { action: "email.send", agentId: "<img>", dailyLimitMinor: 50 });
  });
}

test("decision bar puts Reject before the filled Approve button", () => {
  const html = readFileSync(new URL("../staging/assets/index.html", import.meta.url), "utf8");
  const bar = html.match(/<div class="action-bar">([\s\S]*?)<\/div>/)[1];
  assert.deepEqual([...bar.matchAll(/id="(approve|reject)"/g)].map(match => match[1]), ["reject", "approve"]);
  assert.doesNotMatch(readFileSync("web/styles.css", "utf8"), /(?:#reject|\.action-bar)[^{}]*\{[^{}]*\border\s*:/);
  assert.match(bar, /id="approve" class="approve"/);
  assert.match(html, /id="notice" aria-live="polite"/);
  assert.match(html, /id="alert-switch" role="switch"/);
  assert.match(html, /You’re all caught up<\/h2>\s*<p id="empty-help">New requests.*notification on your phone/);
});

const actions = [
  ["payments.send", "Send a payment", "Send €60.00 to a@example.org", "€60.00"],
  ["payments.refund", "Refund a charge", "Refund €1,200.00 on ch_123456", "€1,200.00"],
  ["email.send", "Send an email", "Email '<script>' to 125 recipients", "125 recipients"],
  ["data.delete", "Delete data", "Delete 1,200 orders in production", "1,200 orders"],
  ["deploy.production", "Deploy to production", "Deploy service v2.4.0 to production", "service v2.4.0"],
  ["access.grant", "Grant access", "Grant admin access to a@example.org", "admin access to a@example.org"],
  ["shell.command", "Run a shell command", 'Run "echo <img>" in /tmp', "echo <img>"],
];

async function mobilePage(hash = "#requests", guide = policyGuide(), extra = {}, removal = {}) {
  const devices = {
    sessions: [
      { id: "here", label: "Safari on iPhone", current: true, lastSeenAt: Date.now() },
      { id: "away", label: "Chrome on Windows", current: false, lastSeenAt: Date.now() - 600000 },
    ],
    passkeys: [{ id: "a", label: "<img src=x onerror=alert(1)>" }, { id: "b", createdAt: 1000 }],
    companions: [{ name: "Office computer", agentId: "office" }],
  };
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, Object.assign(domElement(), { hidden: true, focus() {} }));
    return nodes.get(id);
  }
  const calls = [], intervals = new Map();
  const rows = actions.map(([tool, title, summary], index) => ({
    id: "request_" + index, agentName: "<img>", tool, title, summary: summary + " (test only)",
    risk: "high", expiresAt: Date.now() + 240000,
  }));
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const decisions = ["approved", "redeemed", "rejected", "expired"].map((status, index) => ({
    ...rows[index], status, decidedAt: [Date.now(), Date.now(), +yesterday, 1][index],
    decidedBy: ["you", "Automatic: Refunds rule", "rejected", "expired"][index],
  }));
  const context = {
    window: domElement(), location: { hash }, navigator: { credentials: { get: () => ({ toJSON: () => ({}) }) } },
    document: { getElementById: node, createElement: domElement, documentElement: { hasAttribute: () => false } },
    localStorage: { getItem: () => "registered", setItem() {} },
    PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    setInterval(fn, ms) { intervals.set(ms, fn); return ms; }, clearInterval(ms) { intervals.delete(ms); },
    async fetch(path, init) {
      const body = init.body && JSON.parse(init.body);
      calls.push([path, body]);
      switch (path) {
        case "/api/devices": return Response.json(devices);
        case "/api/devices/sessions/revoke-others":
          devices.sessions.pop();
          return Response.json({ ok: true });
        case "/api/devices/passkey/rename":
          devices.passkeys.find(key => key.id === body.id).label = body.label;
          return Response.json({ ok: true });
        case "/api/devices/companion/unlink":
          devices.companions = devices.companions.filter(item => item.agentId !== body.agentId);
          return Response.json({ ok: true });
        case "/api/devices/passkey/remove":
          if (!removal.recent && !calls.some(([route]) => route === "/api/session/finish")) {
            return Response.json({ error: "step_up_required" }, { status: 403 });
          }
          devices.passkeys = devices.passkeys.filter(key => key.id !== body.id);
          return Response.json({ ok: true, signedOut: removal.signedOut });
        case "/api/session": return Response.json({ signedIn: true });
        case "/api/pending": return Response.json(rows.map(({ tool, ...row }) => row));
        case "/api/history": return Response.json(decisions);
        case "/api/proposal": return Response.json({ ...rows.find(row => row.id === body.id), maxPayment: guide?.maxPayment, facts: [], ...extra, status: "pending" });
        case "/api/session/start": return Response.json({ id: "step", options: {} });
        case "/api/session/finish": return Response.json({ credentialId: "registered" });
        case "/api/policy?overview=1":
          if (!guide) return Response.json({}, { status: 503 });
          return Response.json({ guide, rules: [
            { id: "payment", action: "payments.send", valid: true, usedMinor: 5000, maxAmountMinor: 1234, dailyLimitMinor: 5678 },
            { id: "email", action: "email.send", valid: true, usedCount: 4, dailyLimitMinor: 5 },
          ] });
        case "/api/policy":
          if (body.action && !calls.some(([route]) => route === "/api/session/finish")) {
            return Response.json({ error: "step_up_required" }, { status: 403 });
          }
          return Response.json({});
        default: assert.fail(path);
      }
    },
  };
  for (const textContent of consentSummary) {
    node("camera-summary").append({ cloneNode: () => ({ textContent }) });
  }
  runPage(context);
  await new Promise(resolve => setImmediate(resolve));
  return { context, node, calls, intervals };
}

test("hash tabs, direct approval and browser back to Requests", async () => {
  const { node, context } = await mobilePage("#approve=request_3");
  assert.equal(node("review").hidden, false);
  assert.equal(node("title").textContent, "Delete 1,200 orders in production");
  await context.history.back();
  assert.equal(context.location.hash, "#requests");
  assert.equal(node("review").hidden, true);
  for (const [hash, panel] of [["rules","preferences"], ["history","history"], ["settings","options"], ["pending","workspace"], ["requests","workspace"]]) {
    context.location.hash = "#" + hash;
    await context.window.hashchange();
    assert.equal(node(panel).hidden, false);
    const selected = hash === "pending" ? "requests" : hash;
    for (const name of ["requests","rules","history","settings"]) {
      assert.equal(node("tab-" + name)["aria-current"], name === selected ? "page" : "false");
    }
  }
});

test("cards use textContent and display human titles, key facts and pending count", async () => {
  const { node } = await mobilePage();
  assert.equal(node("badge").textContent, String(actions.length));
  assert.equal(node("badge").hidden, false);
  for (const [i, [tool, title, , fact]] of actions.entries()) {
    const card = node("requests").children[i];
    const label = tool === "shell.command" ? title : title + " (test only)";
    assert.deepEqual(card.children.slice(0, 4).map(n => n.textContent), ["<img>", "High", label, fact], tool);
    assert.equal(card.children[5].textContent, "4 min left");
  }
});

test("a real command in a folder ending in (test only) keeps the folder and never gets a simulation badge", async () => {
  const { node, context, intervals } = await mobilePage("#approve=request_6");
  assert.equal(node("review-simulated").hidden, true);
  assert.equal(node("review-simulated").textContent, "");
  assert.equal(node("title").textContent, 'Run "echo <img>" in /tmp (test only)');
  node("reject").click(clickEvent);
  assert.equal(node("reject-sheet").open, true);
  assert.equal(node("reject-simulated").hidden, true);
  assert.equal(node("reject-simulated").textContent, "");
  node("cancel-reject").click();
  context.Date = { now: () => Date.now() + 250000 };
  intervals.get(1000)();
  assert.equal(node("outcome").textContent, "Expired");
  assert.equal(node("result-simulated").hidden, true);
  assert.match(node("result-info").textContent, /in \/tmp \(test only\)/);
});

async function pull(node) {
  node.pointerdown({ pointerId: 1, clientX: 90, clientY: 110 });
  await node.pointermove({ pointerId: 1, clientX: 96, clientY: 210 });
  node.pointerup();
}

test("pull refreshes pending, 15 s polling respects visibility and active tab", async () => {
  const { node, calls, intervals, context } = await mobilePage();
  const count = () => calls.filter(([path]) => path === "/api/pending").length;
  assert.equal(count(), 1);
  await pull(node("inbox"));
  assert.equal(count(), 2);
  intervals.get(15000)();
  assert.equal(count(), 3);
  context.document.hidden = true;
  intervals.get(15000)();
  assert.equal(count(), 3);
  context.document.hidden = false;
  await node("tab-history").click(clickEvent);
  intervals.get(15000)();
  assert.equal(count(), 3);
});

test("the countdown clock ignores small skew and smooths Date samples at the request midpoint", async () => {
  const { context, intervals } = await mobilePage();
  let device = 100000;
  context.Date = class extends Date {
    static now() { return device; }
  };
  async function sample(server, latency) {
    device = 100000;
    context.fetch = async () => {
      device += latency;
      return Response.json([], { headers: { Date: new Date(server).toUTCString() } });
    };
    await intervals.get(15000)();
    return now();
  }
  const now = vm.runInNewContext("now", context);
  assert.equal(await sample(99000, 200), 100200);
  assert.equal(await sample(110000, 200), 110600);
  assert.equal(await sample(110000, 400), 110800);
  assert.equal(await sample(100000, 200), 100200);
});

test("an expired card remains focusable and ignores clicks", async () => {
  const { context, node, intervals } = await mobilePage();
  const card = node("requests").children[0];
  context.Date = class extends Date {
    static now() { return Date.now() + 300000; }
  };
  intervals.get(1000)();
  assert.equal(card["aria-disabled"], "true");
  assert.ok(!card.disabled);
  card.click(clickEvent);
  assert.equal(context.location.hash, "#requests");
});

test("review keeps the short agent reference in request details, separate from the display name", async () => {
  for (const [agentId, shown] of [["agent-0", "agent-0"], ["billing-agent-123456", "123456"]]) {
    const { node } = await mobilePage("#approve=request_0", policyGuide(), { agentId });
    assert.equal(node("requester").textContent, "Requested by <img>");
    assert.ok(node("review-id").textContent.endsWith(`<img> · ${shown}`));
    assert.equal(node("arguments").open, false);
  }
});

test("the payment heading folds exact repeats but preserves the recipient, source and warning", async () => {
  const payment = {
    args: { amountMinor: 6000, currency: "EUR", recipient: "a@example.org" },
    agentName: "executor", agentId: "billing-agent-123456", firstPayment: true,
    facts: [["Amount", "€60.00"], ["Recipient", "a@example.org"]],
    consequence: "€60.00 will be sent to a@example.org. Test only. No money moves.",
  };
  const page = await mobilePage("#approve=request_0", policyGuide(), payment);
  const { node } = page;
  assert.equal(node("payment-kind").hidden, false);
  assert.equal(node("title").textContent, "€60.00");
  assert.equal(node("title")["aria-describedby"], "payment-kind review-simulated facts");
  assert.deepEqual(node("facts").children.map(child => child.textContent), ["Recipient", "a@example.org"]);
  assert.equal(node("consequences").textContent, "Test only. No money moves.");
  assert.equal(node("requester").textContent, "Requested by an AI agent");
  assert.match(node("review-id").textContent, /executor · 123456$/);
  assert.equal(node("first-payment").hidden, false);
  assert.equal(node("approve").disabled, true);
  node("wrong-recipient").click();
  assert.equal(node("reject-summary").textContent, "Send €60.00 to a@example.org");
  const warning = "The order cannot be cancelled.";
  const custom = await mobilePage("#approve=request_0", policyGuide(), { ...payment, consequence: warning });
  assert.equal(custom.node("consequences").textContent, warning);
  const other = await mobilePage("#approve=request_0", policyGuide(), {
    ...payment, facts: [["Amount", "€60.00"], ["Recipient", "b@example.org"]],
  });
  assert.equal(other.node("payment-kind").hidden, true);
  assert.equal(other.node("title").textContent, "Send €60.00 to a@example.org");
  assert.equal(other.node("facts").children[3].textContent, "b@example.org");
  assert.equal(other.node("consequences").textContent, payment.consequence);
});

test("a presence request can be rejected without a reason, note or passkey challenge", async () => {
  const { node, context } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true });
  const fetch = context.fetch;
  const requests = [];
  context.fetch = async (path, init) => {
    if (path.startsWith("/api/approval/")) {
      requests.push([path, JSON.parse(init.body)]);
      return Response.json({ rejected: true });
    }
    return fetch(path, init);
  };
  node("reject").click(clickEvent);
  await node("reject-form").submit(clickEvent);
  assert.deepEqual(requests, [["/api/approval/reject", { proposalId: "request_0" }]]);
});

test("rejection note announces only the last 20 characters and the limit", async () => {
  const html = readFileSync("staging/assets/index.html", "utf8");
  assert.match(html, /id="reject-count" aria-hidden="true"/);
  assert.match(html, /id="reject-remaining" aria-live="polite"/);
  const { node } = await mobilePage("#approve=request_0");
  node("reject").click(clickEvent);
  for (const [length, message] of [
    [179, ""], [180, "20 characters left."], [199, "1 character left."], [200, "Character limit reached."], [0, ""],
  ]) {
    node("reject-note").value = "x".repeat(length);
    node("reject-note").input();
    assert.equal(node("reject-count").textContent, length + " / 200");
    assert.equal(node("reject-remaining").textContent, message);
  }
});

test("going offline closes the rejection sheet and focuses the review heading", async () => {
  const { node, context, calls } = await mobilePage("#approve=request_0");
  node("title").focus = test.mock.fn();
  node("reject").click(clickEvent);
  assert.equal(node("reject-sheet").open, true);
  context.window.offline();
  assert.equal(node("reject").disabled, true);
  assert.equal(node("reject-sheet").open, false);
  assert.equal(node("title").focus.mock.callCount(), 1);
  assert.equal(node("offline").hidden, false);
  assert.match(node("offline").textContent, /Reconnect/);
  const before = calls.length;
  await node("reject-form").submit(clickEvent);
  assert.equal(calls.length, before);
});

test("starting another action closes the rejection sheet while busy", async () => {
  const { node } = await mobilePage("#approve=request_0");
  node("reject").click(clickEvent);
  const signingIn = node("reauthenticate").click(clickEvent);
  assert.equal(node("reject").disabled, true);
  assert.equal(node("reject-sheet").open, false);
  assert.match(node("status").textContent, /another action/);
  await signingIn;
});

test("expiry closes the rejection sheet and focuses the Requests heading", async () => {
  const { node, context, intervals } = await mobilePage("#approve=request_0");
  const heading = domElement();
  node("inbox").querySelector = selector => selector === "h1" && heading;
  node("reject").click(clickEvent);
  context.Date = { now: () => Date.now() + 250000 };
  intervals.get(1000)();
  assert.equal(node("reject-sheet").open, false);
  assert.equal(heading.focused, true);
  assert.equal(node("outcome").textContent, "Expired");
});

test("cancel closes the rejection sheet, restores focus and sends nothing", async () => {
  const { node, calls } = await mobilePage("#approve=request_0");
  const before = calls.length;
  node("reject").focus = test.mock.fn();
  node("reject").click(clickEvent);
  assert.equal(node("reject-sheet").open, true);
  node("cancel-reject").click();
  assert.equal(node("reject-sheet").open, false);
  assert.equal(node("reject").focus.mock.callCount(), 1);
  assert.equal(calls.length, before);
});

test("history displays the rejection label and note as literal text", async () => {
  const { node, context } = await mobilePage("#history");
  const rejectNote = "<img src=x onerror=alert(1)>";
  context.fetch = async () => Response.json({
    title: "Payment", facts: [], status: "rejected", decidedBy: "you", decidedAt: Date.now(),
    rejectReason: "wrong_amount", rejectNote,
  });
  context.location.hash = "#history/request_2";
  await context.window.hashchange();
  await new Promise(resolve => setImmediate(resolve));
  const values = node("decision-body").children.flatMap(item => item.children.map(child => child.textContent));
  assert.ok(values.includes("Rejected by"));
  assert.ok(values.includes("Wrong amount · " + rejectNote));
});

test("history shows Rejected as the result when no approver was recorded", async () => {
  const { node, context } = await mobilePage("#history");
  context.fetch = async () => Response.json({
    title: "Payment", facts: [], status: "rejected", decidedBy: "rejected", decidedAt: Date.now(),
  });
  context.location.hash = "#history/request_2";
  await context.window.hashchange();
  const values = node("decision-body").children.flatMap(item => item.children.map(child => child.textContent));
  assert.equal(values[values.indexOf("Result") + 1], "Rejected");
});

test("history filters, local calendar groups, automatic label and pull refresh", async () => {
  const { node, calls } = await mobilePage("#history");
  const list = node("decisions");
  assert.deepEqual(list.children.filter(row => !row.className).map(row => row.textContent), ["Today", "Yesterday", new Date(1).toLocaleDateString(undefined,{month:"short",day:"numeric",year:"numeric"})]);
  assert.equal(list.children[2].children.at(-1).textContent, "Automatic: Refunds rule");
  for (const [index, button] of node("filters").children.entries()) {
    button.click();
    const records = list.children.filter(row => row.className === "record");
    const expected = index ? [actions[index - 1][3]] : actions.slice(0, 4).map(row => row[3]);
    assert.deepEqual(records.map(row => row.children[1].textContent), expected, button.textContent);
  }
  await pull(node("history"));
  assert.equal(calls.filter(([path]) => path === "/api/history").length, 2);
});

test("Undo restores the exact payment limits and retries the same create after step-up", async () => {
  const { node, calls } = await mobilePage("#rules");
  await node("rules").children[0].children.at(-1).children[1].click();
  assert.equal(node("notice").textContent, "Payments rule turned off ·");
  assert.equal(node("undo").hidden, false);
  await node("undo").click(clickEvent);
  const values = { action: "payments.send", maxAmountMinor: 1234, dailyLimitMinor: 5678 };
  assert.deepEqual(calls.filter(([path, body]) => path === "/api/policy" && body).map(([, body]) => body),
    [{ revoke: "payment" }, values, values]);
  assert.equal(calls.filter(([path]) => path === "/api/session/finish").length, 1);
});

test("signed-in Settings switch registers routed keys and unsubscribes", async () => {
  const nodes = new Map(), writes = [];
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, Object.assign(domElement(), { hidden: true, focus() {} }));
    return nodes.get(id);
  };
  const endpoint = "https://push.example.test/device";
  const keys = { p256dh: "public-fixture", auth: "fixture" };
  const sub = { endpoint, toJSON: () => ({ keys }), unsubscribe: () => writes.push("local unsubscribe") };
  const pushManager = { getSubscription: async () => null, subscribe: async () => sub };
  const Notification = { permission: "default", requestPermission() { this.permission = "granted"; return this.permission; } };
  runPage({
    window: { ...domElement(), Notification, PushManager: {} }, location: { hash: "#settings" },
    navigator: { serviceWorker: { ready: Promise.resolve({ pushManager }) } },
    document: { getElementById: node, documentElement: { hasAttribute: () => false } },
    localStorage: { getItem: () => "registered" }, Notification, atob, setInterval() {},
    async fetch(path, init) {
      if (path === "/api/session") return Response.json({ signedIn: true });
      if (path === "/api/pending") return Response.json([]);
      if (path === "/api/devices") return Response.json({ sessions: [], passkeys: [], companions: [] });
      if (path === "/api/push/key") return Response.json({ publicKey: "-_8" });
      writes.push([path, JSON.parse(init.body)]);
      return Response.json({});
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("options").hidden, false);
  const toggle = node("alert-switch");
  assert.equal(toggle["aria-checked"], "false");
  await toggle.click(clickEvent);
  assert.equal(toggle["aria-checked"], "true");
  await toggle.click(clickEvent);
  assert.equal(toggle["aria-checked"], "false");
  assert.deepEqual(writes, [["/api/push/subscribe", { endpoint, keys }], ["/api/push/unsubscribe", { endpoint }], "local unsubscribe"]);
});

test("Rules levels link in order and keep the shared consent on a policy failure", async () => {
  const html = readFileSync("staging/assets/index.html", "utf8");
  const levels = html.match(/<nav id="levels".*?<\/nav>/s)[0];
  assert.deepEqual([...levels.matchAll(/href="#(.*?)">(.*?)<\/a><\/h2>/g)].map(m => m.slice(1)), [
    ["automatic", "Automatic"], ["always", "Passkey"], ["live-guide", "Passkey + live check"],
  ]);
  assert.match(html, /<details id="live-guide".*?How the live check works.*?id="guide-summary".*?id="guide-consent".*?<\/details>/s);
  const { node } = await mobilePage("#rules", null);
  assert.equal(node("rules").children[0].textContent, "Could not load your limits. Try again.");
  assert.match(node("always-list").children[0].textContent, /Could not load/);
  assert.equal(node("preferences").hidden, false);
  assert.equal(node("guide-consent").textContent, consentText);
  assert.deepEqual(node("guide-summary").children.map(line => line.textContent), consentSummary);
  const direct = await mobilePage("#live-guide");
  assert.equal(direct.node("live-guide").open, true);
  assert.equal(direct.node("preferences").hidden, false);
});

test("Rules live examples follow the server payment threshold", async () => {
  const guide = policyGuide();
  for (const maxPayment of [guide.maxPayment, 12345]) {
    const { node } = await mobilePage("#rules", { ...guide, maxPayment });
    assert.deepEqual(node("live-examples").children.map(item => item.textContent), [
      `Payments and refunds of €${maxPayment / 100} or more`, "Deleting production data", "Granting admin access",
      "Risky shell commands", "Any request where the agent asks for a live check",
    ]);
    assert.equal(node("maximum").max, String(maxPayment / 100));
  }
});

test("Rules badges follow the server classification including admin access", async () => {
  const guide = policyGuide();
  for (const admin of [true, false]) {
    guide.rows.find(row => row.label === "Granting admin access").live = admin;
    const { node } = await mobilePage("#rules", guide);
    assert.deepEqual(node("always-list").children.map(row => [row.children[1].children[0].textContent, row.children[2].textContent]),
      [...guide.rows.map(({ label, live }) => [label, live ? "Passkey + live check" : "Passkey"]),["Email to many people","Passkey"]]);
  }
});

test("Rules usage meters show daily values and turn amber only above 80%", async () => {
  const { node } = await mobilePage("#rules");
  assert.equal(node("rule-count").textContent, "2 rules on");
  const rows = node("rules").children;
  for (const [index, used, limit, percent, amber] of [[0, 5000, 5678, 5000 / 5678 * 100 + "%", true], [2, 4, 5, "80%", false]]) {
    const meter = rows[index].children[1].children[0];
    assert.equal(meter.role, "meter");
    assert.equal(meter["aria-valuemin"], "0");
    assert.equal(meter["aria-valuenow"], String(used));
    assert.equal(meter["aria-valuemax"], String(limit));
    assert.equal(meter.children[0].style.width, percent);
    assert.equal(meter.children[0].className.includes("amber"), amber);
  }
  assert.equal(rows[1].children[1].textContent, "Off: asks you every time");
});

test("live check guidance never names another account on a mismatch", async () => {
  for (const waitingFor of [undefined, "Alex <img>"]) {
    const { node } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true, waitingFor, consequence: "Review." });
    assert.equal(node("consequences").textContent, waitingFor
      ? "Review. The live check was done under a different sign-in. Do the check again with the account signed in here."
      : "Review. A live check on your computer comes first.");
  }
});

test("one review orders payment, words, recipient, agent, reason, rule and consequence", async () => {
  const html = readFileSync("staging/assets/index.html", "utf8").split('id="review"')[1].split("</section>")[0];
  assert.match(html, /<dl id="facts"><\/dl>\s*<strong id="first-payment"/);
  let last = -1;
  for (const id of ["title", "amount-words", "facts", "first-payment", "recipient-check", "requester", "reason", "why", "consequences", "approve"]) {
    const index = html.indexOf('id="' + id + '"');
    assert.ok(index > last, id);
    last = index;
  }
  const { node } = await mobilePage("#approve=request_0", policyGuide(), {
    summary: "Send €4,900.00 to bookings@cathotel.example (test only)", firstPayment: true,
    args: { amountMinor: 490000, recipient: "bookings@cathotel.example" }, reason: "Boarding fee",
  });
  assert.equal(node("title").textContent, "Send €4,900.00 to bookings@cathotel.example");
  assert.equal(node("amount-words").textContent, "four thousand nine hundred euros");
  assert.equal(node("first-payment").hidden, false);
  assert.equal(node("requester").textContent, "Requested by <img>");
  assert.equal(node("reason").textContent, "Reason: Boarding fee");
  assert.equal(node("why").textContent, "Over €100.00: PulseGate asks for a live check");
  const repeat = await mobilePage("#approve=request_0", policyGuide(), { firstPayment: false, args: { amountMinor: 101 } });
  assert.equal(repeat.node("amount-words").textContent, "one euro and one cent");
  assert.equal(repeat.node("first-payment").hidden, true);
});

const firstPayment = { firstPayment: true, args: { amountMinor: 490000, recipient: "vendor@example.org" } };

for (const key of ["Enter", " "]) {
  test(`staging ignores ${key.trim() || "Space"} holds without recipient recognition`, async () => {
    const { node, calls, context } = await mobilePage("#approve=request_0", policyGuide(), firstPayment);
    const button = node("approve");
    const timer = context.window.timer;
    button.disabled = false; // Exercise the gesture guard even if key events reach the button.
    button.keydown({ type: "keydown", key, preventDefault() {} });
    assert.equal(context.window.timer, timer);
    button.keyup({ key });
    assert.ok(!calls.some(([path]) => path.startsWith("/api/approval/")));
  });
}

test("a different first payment requires a fresh acknowledgement", async () => {
  const payment = { ...firstPayment, tool: "payments.send" };
  const { node, context } = await mobilePage("#approve=request_0", policyGuide(), payment);
  const box = node("recognise-recipient");
  box.checked = true;
  box.change();
  assert.equal(node("approve").disabled, false);
  payment.args = { amountMinor: 490000, recipient: "other@example.org" };
  payment.summary = "Send €4,900.00 to other@example.org";
  context.location.hash = "#approve=request_1";
  await context.window.hashchange();
  assert.equal(node("title").textContent, payment.summary);
  assert.equal(node("recipient-check").hidden, false);
  assert.equal(box.checked, false);
  assert.equal(node("approve").disabled, true);
});

test("unticking during the passkey prompt discards the assertion and alerts the user", async () => {
  const { node, context, calls } = await mobilePage("#approve=request_0", policyGuide(), firstPayment);
  const prompt = Promise.withResolvers();
  context.navigator.credentials.get = test.mock.fn(() => prompt.promise);
  const fetch = context.fetch;
  context.fetch = async (path, init) => path === "/api/approval/start" ? Response.json({ id: "challenge", options: {} }) : fetch(path, init);
  const box = node("recognise-recipient");
  box.checked = true;
  box.change();
  const pending = holdApprove(context, node);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(context.navigator.credentials.get.mock.callCount(), 1);
  box.checked = false;
  box.change();
  prompt.resolve({ toJSON: () => ({}) });
  await pending;
  assert.ok(!calls.some(([path]) => path === "/api/approval/finish"));
  assert.equal(node("status").textContent, "Approval cancelled: confirm you recognise the recipient.");
  assert.equal(node("status").role, "alert");
  assert.equal(node("approve").disabled, true);
});

test("first payment gates both paths, cancels a hold and resets on reopening", async () => {
  const hash = "#approve=request_0";
  const { node, context, calls } = await mobilePage(hash, policyGuide(), firstPayment);
  const box = node("recognise-recipient"), button = node("approve"), toggle = node("type-instead");
  const check = blocked => {
    assert.equal(box.checked, !blocked);
    for (const control of [button, toggle]) {
      assert.equal(control.disabled, blocked);
      assert.equal(control["aria-disabled"], String(blocked));
      assert.equal(control["aria-describedby"], blocked ? "recipient-help" : undefined);
    }
  };
  assert.equal(node("recipient-check").hidden, false);
  assert.equal(node("recipient-help").hidden, false);
  assert.equal(node("typed-approve").after.mock.callCount(), 0);
  check(true);
  button.disabled = false;
  button.pointerdown({ button: 0 });
  assert.ok(!calls.some(([path]) => path === "/api/approval/start"));
  node("approval-value").focus = test.mock.fn();
  toggle.click(clickEvent);
  assert.equal(node("typed-confirm").hidden, true);
  assert.equal(node("approval-value").focus.mock.callCount(), 0);
  box.checked = true;
  box.change();
  check(false);
  const fetch = context.fetch;
  context.fetch = async (path, init) => path === "/api/approval/start" ? Response.json({ id: "challenge", options: {} }) : fetch(path, init);
  button.pointerdown({ button: 0 });
  await new Promise(resolve => setImmediate(resolve));
  context.window.timer.callback();
  assert.equal(button["data-ready"], "true");
  box.checked = false;
  box.change();
  check(true);
  assert.equal(button["data-holding"], "false");
  box.checked = true;
  box.change();
  button.pointerup({});
  toggle.click(clickEvent);
  assert.equal(node("typed-confirm").hidden, false);
  await context.history.back();
  context.location.hash = hash;
  await context.window.hashchange();
  assert.equal(node("review").hidden, false);
  check(true);
});

test("first payment keeps live guidance and opens the existing rejection sheet with Wrong recipient", async () => {
  const { node } = await mobilePage("#approve=request_0", policyGuide(), { ...firstPayment, requirePresence: true });
  assert.equal(node("approve")["aria-describedby"], "presence-steps recipient-help");
  node("wrong-recipient").hidden = false;
  node("wrong-recipient").focus = test.mock.fn();
  node("reject").focus = test.mock.fn();
  node("wrong-recipient").click();
  assert.equal(node("reject-sheet").open, true);
  const selected = node("reject-reasons").children.filter(label => label.children[0].checked);
  assert.deepEqual(selected.map(label => label.children[1].textContent), ["Wrong recipient"]);
  assert.ok(selected[0].children[0].focused);
  node("cancel-reject").click();
  assert.equal(node("wrong-recipient").focus.mock.callCount(), 1);
  assert.equal(node("reject").focus.mock.callCount(), 0);
  node("reject").click();
  assert.ok(node("reject-reasons").children.every(label => !label.children[0].checked));
  node("cancel-reject").click();
  assert.equal(node("reject").focus.mock.callCount(), 1);
  node("recognise-recipient").checked = true;
  node("recognise-recipient").change();
  assert.equal(node("approve").disabled, true);
  assert.equal(node("approve")["aria-describedby"], "presence-steps");
});

test("a small first payment also gates direct passkey approval", async () => {
  const { node, context, calls } = await mobilePage("#approve=request_0", policyGuide(), {
    firstPayment: true, args: { amountMinor: 500, recipient: "vendor@example.org" },
  });
  assert.equal(node("type-instead").hidden, true);
  assert.equal(node("approve").disabled, true);
  await node("approve").click(clickEvent);
  assert.ok(!calls.some(([path]) => path === "/api/approval/start"));
  node("recognise-recipient").checked = true;
  node("recognise-recipient").change();
  const get = test.mock.fn(() => new Promise(() => {}));
  context.navigator.credentials.get = get;
  context.fetch = async (path, init) => {
    assert.equal(path, "/api/approval/start");
    assert.deepEqual(JSON.parse(init.body), { credentialId: "registered", proposalId: "request_0" });
    return Response.json({ id: "challenge", options: {} });
  };
  node("approve").click(clickEvent);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get.mock.callCount(), 1);
});

test("known recipients, missing recipients and other tools skip recognition", async () => {
  for (const extra of [{ ...firstPayment, firstPayment: false }, { firstPayment: true, args: { amountMinor: 490000 } },
    { ...firstPayment, tool: "payments.refund" }]) {
    const { node, context } = await mobilePage("#approve=request_0", policyGuide(), extra);
    assert.equal(node("recipient-check").hidden, true);
    assert.equal(node("recipient-help").hidden, true);
    assert.equal(node("approve").disabled, false);
    assert.equal(node("approve").before.mock.callCount(), 0);
    node("type-instead").click(clickEvent);
    assert.equal(node("typed-confirm").hidden, false);
    node("use-hold").click();
    context.fetch = async () => Response.json({ id: "challenge", options: {} });
    const get = test.mock.fn(() => new Promise(() => {}));
    context.navigator.credentials.get = get;
    void holdApprove(context, node);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(get.mock.callCount(), 1);
  }
});

test("deletion needs an exact target and a continuous hold, with a reduced-motion countdown", async () => {
  const { node, context, calls } = await mobilePage("#approve=request_3", policyGuide(), {
    args: { resource: "orders" }, consequence: "This deletion cannot be undone. Test only.",
  });
  const button = node("approve");
  assert.match(button.className, /destructive/);
  assert.ok(button["aria-label"].includes(button.textContent));
  assert.match(button["aria-label"], /1.5 seconds.*Space or Enter/);
  assert.equal(node("why").textContent, "You always review requests to delete data.");
  assert.equal(node("consequences").textContent, "This cannot be undone. Test only.");
  assert.equal(button.disabled, true);
  for (const value of ["Orders", "orders ", "orders"]) {
    node("delete-target").value = value;
    node("delete-target").input();
    assert.equal(button.disabled, value.trim() !== "orders");
  }
  let prompts = 0;
  context.navigator.credentials.get = () => { prompts++; return new Promise(() => {}); };
  context.fetch = async path => {
    calls.push([path]);
    return Response.json({ id: "challenge", options: {} });
  };
  button.click(clickEvent);
  button.pointerdown({ type: "pointerdown", button: 0 });
  assert.equal(button["data-holding"], "true");
  assert.equal(context.window.timer.delay, 1500);
  button.pointerup({});
  context.window.timer.callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prompts, 0);
  context.window.matchMedia = () => ({ matches: true });
  context.window.setInterval = fn => { context.tick = fn; };
  button.keydown({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(button.textContent, "Hold 1.5 s");
  context.tick();
  assert.equal(button.textContent, "Hold 1.0 s");
  assert.match(button["aria-label"], /Hold for 1.5 seconds/);
  button.keyup({ key: "Enter" });
  context.window.timer.callback();
  assert.equal(prompts, 0);
  button.pointerdown({ type: "pointerdown", button: 0, pointerId: 7 });
  context.window.timer.callback();
  assert.equal(button.textContent, "Release to approve");
  button.pointerup({ pointerId: 8 });
  assert.equal(prompts, 0);
  button.pointerup({ pointerId: 7, preventDefault() {} });
  assert.equal(prompts, 1);
  assert.equal(calls.filter(([path]) => path === "/api/approval/start").length, 1);
});

test("invite form supports Enter, visibility, edit recovery and a clear request path", async () => {
  const html = readFileSync("staging/assets/index.html", "utf8");
  assert.match(html, /<form id="enrollment".*id="invite" type="password".*id="enroll" type="submit".*<\/form>/s);
  assert.match(html, /Request an invite.*staging administrator.*Join with invite/s);
  const { node } = await mobilePage();
  const input = node("invite");
  input.type = "password";
  for (const type of ["text", "password"]) {
    node("invite-visibility").click();
    assert.equal(input.type, type);
  }
  input.value = "";
  await node("enrollment").submit(clickEvent);
  assert.equal(node("status").role, "alert");
  assert.match(node("status").textContent, /Enter an invite/);
  input.value = "new";
  input.input();
  assert.equal(node("status").textContent, "");
});

test("guarded WebAuthn runs synchronously only on the matching release", async () => {
  for (const keyboard of [true, false]) {
    const { node, context } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true, presenceReady: true });
    const button = node("approve");
    let calls = 0;
    context.fetch = async () => Response.json({ id: "challenge", options: {} });
    context.navigator.credentials.get = context.navigator.credentials.create = () => {
      calls++;
      return new Promise(() => {});
    };
    const event = keyboard ? { type: "keydown", key: "Enter" } : { type: "pointerdown", pointerId: 2, button: 0 };
    event.preventDefault = () => {};
    button[event.type](event);
    await new Promise(resolve => setImmediate(resolve));
    context.window.timer.callback();
    await Promise.resolve();
    assert.equal(calls, 0);
    button[keyboard ? "keyup" : "pointerup"](event);
    assert.equal(calls, 1);
  }
});

test("payment review distinguishes the live threshold from a personal rule", async () => {
  const guide = { ...policyGuide(), maxPayment: 7500 };
  for (const [amountMinor, why] of [[7500, "At €75.00: PulseGate asks for a live check"], [3000, "Over your €20.00 automatic limit"]]) {
    const { node } = await mobilePage("#approve=request_0", guide, { automaticLimit: 2000, args: { amountMinor } });
    assert.equal(node("why").textContent, why);
  }
});

test("a late challenge never prompts after release without another hold", async () => {
  const { node, context } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true, presenceReady: true });
  const button = node("approve");
  let resolveChallenge, prompts = 0;
  context.fetch = () => new Promise(resolve => { resolveChallenge = resolve; });
  context.navigator.credentials.get = () => { prompts++; return new Promise(() => {}); };
  const gesture = () => {
    button.pointerdown({ type: "pointerdown", pointerId: 7, button: 0 });
    context.window.timer.callback();
    return button.pointerup({ type: "pointerup", pointerId: 7, preventDefault() {} });
  };
  await gesture();
  assert.equal(prompts, 0);
  assert.equal(button.textContent, "Hold to approve");
  assert.match(node("status").textContent, /Hold again/);
  resolveChallenge(Response.json({ id: "challenge", options: {} }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prompts, 0);
  gesture();
  assert.equal(prompts, 1);
});

test("a held ring waits for the challenge before offering release", async () => {
  const { node, context } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true, presenceReady: true });
  const button = node("approve");
  let respond, prompts = 0;
  context.fetch = () => new Promise(resolve => { respond = resolve; });
  context.navigator.credentials.get = () => { prompts++; return new Promise(() => {}); };
  button.pointerdown({ type: "pointerdown", pointerId: 7, button: 0 });
  context.window.timer.callback();
  assert.equal(button.textContent, "Keep holding…");
  assert.notEqual(button["data-ready"], "true");
  respond(Response.json({ id: "challenge", options: {} }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(button["data-ready"], "true");
  assert.equal(button.textContent, "Release to approve");
  assert.equal(prompts, 0);
  button.pointerup({ pointerId: 7, preventDefault() {} });
  assert.equal(prompts, 1);
});

test("approval readiness expires four seconds after arming and ignores a late release", async () => {
  const { node, context } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true, presenceReady: true });
  const button = node("approve");
  let prompts = 0;
  context.fetch = async () => Response.json({ id: "challenge", options: {} });
  context.navigator.credentials.get = context.navigator.credentials.create = () => {
    prompts++;
    return new Promise(() => {});
  };
  const press = () => button.pointerdown({ type: "pointerdown", pointerId: 7, button: 0 });
  const release = () => button.pointerup({ pointerId: 7, preventDefault() {} });
  press();
  await new Promise(resolve => setImmediate(resolve));
  context.window.timer.callback();
  assert.equal(button.textContent, "Release to approve");
  const expiry = context.window.timer;
  assert.equal(expiry.delay, 4000);
  expiry.callback();
  release();
  assert.equal(prompts, 0);
  assert.equal(button["data-ready"], "false");
  assert.equal(button["data-holding"], "false");
  assert.equal(button.textContent, "Hold again to approve");
  assert.equal(button["aria-label"], button.textContent);
  press();
  context.window.timer.callback();
  expiry.callback();
  release();
  assert.equal(prompts, 1);
});

async function guardedPage(index = 0, args = { amountMinor: 490000 }) {
  const page = await mobilePage(`#approve=request_${index}`, policyGuide(), { requirePresence: true, presenceReady: true, args });
  const { context, node } = page;
  const button = node("approve");
  const pointer = { type: "pointerdown", pointerId: 7, timeStamp: 100, button: 0, ...clickEvent };
  const get = test.mock.fn(() => new Promise(() => {}));
  context.navigator.credentials.get = get;
  context.fetch = async path => {
    if (path === "/api/proposal") return Response.json({ status: page.status ?? "pending", requirePresence: true, presenceReady: true });
    assert.equal(path, "/api/approval/start");
    return Response.json({ id: "challenge", options: {} });
  };
  return Object.assign(page, {
    button, prompts: () => get.mock.callCount(),
    async press() {
      button.pointerdown(pointer);
      await new Promise(resolve => setImmediate(resolve));
    },
    release: () => button.pointerup(pointer),
  });
}

test("mouse readiness ends 4.5 seconds after pointerdown even with delayed preparation", async () => {
  for (const elapsed of [1500, 4600]) {
    const page = await guardedPage();
    let now = 100;
    page.context.performance = { now: () => now };
    page.button.pointerdown({ type: "pointerdown", pointerType: "mouse", pointerId: 7, timeStamp: now, button: 0 });
    page.context.window.timer.callback();
    now += elapsed;
    await new Promise(resolve => setImmediate(resolve));
    if (elapsed === 1500) assert.equal(page.context.window.timer.delay, 3000);
    now = 4700;
    page.release();
    assert.equal(page.prompts(), 0);
    assert.equal(page.button.textContent, "Hold again to approve");
  }
});

for (const source of ["pointerdown", "touchstart"]) {
  test(`second contact cancels an unfinished hold via ${source}`, async () => {
    const page = await guardedPage();
    await page.press();
    if (source === "pointerdown") page.button.pointerdown({ type: source, button: 0, isPrimary: false, pointerId: 8 });
    else page.context.document.touchstart?.({ touches: [{}, {}] });
    page.context.window.timer.callback();
    page.release();
    assert.equal(page.prompts(), 0);
    assert.equal(page.button.textContent, "Hold to approve");
    assert.equal(page.button["data-hold-reset"], "true");
    await page.press();
    assert.equal(page.button["data-hold-reset"], undefined);
    assert.equal(page.button["data-holding"], "true");
    assert.equal(page.button["data-ready"], "false");
    page.release();
    assert.equal(page.prompts(), 0);
  });
}

test("the panel distinguishes waiting, ready and verification without implying a decision", async () => {
  const page = await guardedPage();
  let accept;
  page.context.fetch = () => new Promise(resolve => { accept = resolve; });
  const { button, node, context } = page;
  await page.press();
  context.window.timer.callback();
  assert.equal(button["data-hold-wait"], "true");
  assert.notEqual(button["data-ready"], "true");
  assert.equal(page.prompts(), 0);
  accept(Response.json({ id: "challenge", options: {}, expiresAt: Date.now() + 60000 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(button["data-hold-wait"], undefined);
  assert.equal(button["data-ready"], "true");
  assert.equal(page.prompts(), 0);
  page.release();
  assert.equal(page.prompts(), 1);
  assert.equal(button["data-verifying"], "true");
  assert.equal(button["data-holding"], "false");
  assert.notEqual(node("outcome").textContent, "Approved");
});

test("the camera display control cannot start a camera or submit a decision", async () => {
  const page = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true });
  const fit = page.node("live-fit");
  const count = page.calls.length;
  fit.onclick();
  assert.equal(fit["aria-pressed"], "true");
  fit.onclick();
  assert.equal(fit["aria-pressed"], "false");
  assert.equal(page.calls.length, count);
  assert.equal(page.node("approve").disabled, true);
});

for (const [type, reason] of [
  ["pointerleave", /left the button/], ["pointercancel", /interrupted/], ["scroll", /scroll/],
  ["blur", /focus/], ["pointerdown", /second/], ["touchstart", /second/],
]) {
  test(`only ready holds announce ${type}`, async () => {
    const page = await guardedPage();
    const { button, node, context } = page;
    const cancel = () => {
      if (type === "touchstart") return context.document.touchstart?.({ touches: [{}, {}] });
      const target = type === "pointerdown" || type === "scroll" ? context.document : button;
      target[type]?.({ type, pointerId: 8, isPrimary: false });
    };
    await page.press();
    cancel();
    if (type === "scroll") context.document.scrollend?.({ target: context.document });
    assert.ok(!node("hold-message").textContent);
    await page.press();
    context.window.timer.callback();
    assert.equal(button["data-ready"], "true");
    cancel();
    page.release();
    assert.match(node("hold-message").textContent, /^Not approved: .*Hold again to approve\.$/);
    assert.match(node("hold-message").textContent, reason);
    assert.equal(page.prompts(), 0);
  });
}

test("captured touch leaving the button cancels a ready hold", async () => {
  const page = await guardedPage();
  await page.press();
  page.context.window.timer.callback();
  page.button.getBoundingClientRect = () => ({ left: 0, right: 100, top: 0, bottom: 56 });
  page.button.pointermove?.({ pointerId: 7, clientX: 50, clientY: 57 });
  page.release();
  assert.equal(page.prompts(), 0);
  assert.match(page.node("hold-message").textContent, /left the button/);
});

test("local expiry resets a ready hold before release", async () => {
  const page = await guardedPage();
  await page.press();
  page.context.window.timer.callback();
  page.context.Date = { now: () => Date.now() + 250000 };
  page.intervals.get(1000)();
  assert.equal(page.button["data-holding"], "false");
  page.release();
  assert.equal(page.prompts(), 0);
  assert.equal(page.node("outcome").textContent, "Expired");
});

for (const status of ["rejected", "expired", "approved"]) {
  test(`status poll cancels a hold when ${status}`, async () => {
    const page = await guardedPage();
    await page.press();
    await page.intervals.get(15000)();
    assert.equal(page.button["data-holding"], "true");
    page.context.window.timer.callback();
    page.status = status;
    await page.intervals.get(15000)();
    assert.equal(page.button["data-holding"], "false");
    page.release();
    assert.equal(page.prompts(), 0);
    assert.equal(page.button.hidden, true);
    assert.match(page.node("outcome").textContent, new RegExp(`^${status}`, "i"));
  });
}

test("double release and quick tap start one passkey request", async () => {
  const page = await guardedPage();
  await page.press();
  page.context.window.timer.callback();
  page.release();
  page.release();
  await page.press();
  page.release();
  page.button.click(clickEvent);
  assert.equal(page.prompts(), 1);
});

test("shared submit blocks repeat clicks until the passkey settles", async () => {
  // Isolate the shared handler from staging's separate page-wide busy flag.
  const { context, prompts } = await guardedPage();
  const button = domElement();
  const { promise, resolve } = Promise.withResolvers();
  context.navigator.credentials.get.mock.mockImplementation(() => promise);
  context.window.approvalGesture(button, () => context.navigator.credentials.get());
  const first = button.click(clickEvent);
  button.click(clickEvent);
  assert.equal(prompts(), 1);
  resolve();
  await first;
  await button.click(clickEvent);
  assert.equal(prompts(), 2);
});

test("shared hold ignores another release until a refused passkey settles", async () => {
  const { context, prompts } = await guardedPage();
  const button = domElement();
  const { promise, reject } = Promise.withResolvers();
  context.navigator.credentials.get.mock.mockImplementationOnce(() => promise);
  context.window.approvalGesture(button, () => context.navigator.credentials.get()).configure(true);
  const event = { type: "pointerdown", pointerId: 1, button: 0, ...clickEvent };
  const hold = () => {
    button.pointerdown(event);
    context.window.timer.callback();
    return button.pointerup(event);
  };
  const first = hold();
  button.pointerup(event);
  button.click(clickEvent);
  hold();
  assert.equal(prompts(), 1);
  reject(new Error("Refused"));
  await assert.rejects(first, /Refused/);
  hold();
  assert.equal(prompts(), 2);
});

test("typed deletion reuses the resource field and still requires a passkey", async () => {
  const { node, prompts } = await guardedPage(3, { resource: "orders" });
  node("type-instead").click(clickEvent);
  assert.equal(node("approval-value").hidden, true);
  const field = node("delete-target");
  field.value = "Orders";
  field.input();
  assert.equal(node("typed-approve").disabled, true);
  field.value = " orders ";
  field.input();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prompts(), 0);
  node("typed-approve").click(clickEvent);
  assert.equal(prompts(), 1);
});

for (const [index, amountMinor, expected] of [[0, 490000, "4900"], [1, 1234, "12.34"], [0, 5, "0.05"], [2, undefined, "APPROVE"]]) {
  test(`typed ${expected} starts one synchronous passkey request`, async () => {
    const page = await guardedPage(index, { amountMinor });
    const { node } = page;
    const field = node("approval-value");
    const submit = node("typed-approve");
    assert.equal(node("type-instead").hidden, false);
    node("type-instead").click(clickEvent);
    assert.equal(node("typed-confirm").hidden, false);
    field.value = `9${expected}`;
    field.input();
    assert.equal(submit.disabled, true);
    assert.match(node("approval-hint").textContent, /match/i);
    submit.click(clickEvent);
    field.value = expected;
    field.input();
    assert.equal(submit.disabled, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.prompts(), 0);
    assert.equal(submit.disabled, false);
    page.button.click(clickEvent);
    assert.equal(page.prompts(), 0);
    submit.click(clickEvent);
    assert.equal(page.prompts(), 1);
    submit.click(clickEvent);
    assert.equal(page.prompts(), 1);
  });
}

async function typeConfirmation(page, value) {
  const { node } = page;
  node("type-instead").click(clickEvent);
  const input = node("approval-value");
  input.value = value;
  input.input();
  await new Promise(resolve => setImmediate(resolve));
  return node("typed-approve");
}

for (const [amountMinor, label, values] of [
  [490000, "4900", ["4900", "4,900", "4900.00", "4,900.00","4.900,00"]],
  [1234, "12.34", ["12.34", "12,34"]],
]) {
  test(`typed payment accepts displayed forms of ${label}`, async () => {
    const page = await guardedPage(0, { amountMinor, currency: "EUR" });
    for (const value of values) {
      assert.equal((await typeConfirmation(page, value)).disabled, false, value);
    }
    assert.ok(page.node("approval-label").textContent.startsWith(`Type ${label} `));
    assert.equal(page.node("approval-value").inputMode, "decimal");
  });
}

test("typed 1234 cannot approve €12.34", async () => {
  const page = await guardedPage(0, { amountMinor: 1234, currency: "EUR" });
  const submit = await typeConfirmation(page, "1234");
  submit.click(clickEvent);
  assert.equal(page.prompts(), 0);
  assert.equal(submit.disabled, true);
});

test("typed APPROVE ignores case and surrounding spaces", async () => {
  const page = await guardedPage(2, {});
  const submit = await typeConfirmation(page, "  ApproVe ");
  submit.click(clickEvent);
  assert.equal(page.prompts(), 1);
});

for (const name of ["NotAllowedError", "NetworkError"]) {
  test(`typed approval retries after ${name} without editing`, async () => {
    const page = await guardedPage();
    const { context } = page;
    const fetch = context.fetch;
    context.fetch = path => path === "/api/approval/abandon" ? Response.json({}) : fetch(path);
    context.navigator.credentials.get.mock.mockImplementationOnce(async () => {
      throw new DOMException("Failed", name);
    });
    const submit = await typeConfirmation(page, "4900");
    await submit.click(clickEvent);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.prompts(), 1);
    assert.equal(submit.disabled, false);
    submit.click(clickEvent);
    assert.equal(page.prompts(), 2);
  });
}

test("expired typed challenge asks for another click without hold instructions", async () => {
  const page = await guardedPage();
  const submit = await typeConfirmation(page, "4900");
  page.context.Date = { now: () => Date.now() + 121000 };
  await submit.click(clickEvent);
  assert.equal(page.prompts(), 0);
  const message = page.node("status").textContent;
  assert.doesNotMatch(message, /hold again/i);
  assert.match(message, /approve/i);
});

test("scroll momentum from before a hold is ignored until scrollend", async () => {
  const page = await guardedPage();
  const { document } = page.context;
  const event = { target: document, timeStamp: 90 };
  document.scroll(event);
  await page.press();
  page.context.window.timer.callback();
  document.scroll({ ...event, timeStamp: 110 });
  assert.equal(page.button["data-ready"], "true");
  document.scrollend(event);
  document.scroll({ ...event, timeStamp: 120 });
  page.release();
  assert.equal(page.prompts(), 0);
  assert.match(page.node("hold-message").textContent, /scrolled/);
});

test("a queued scroll from before pointerdown cannot cancel a hold", async () => {
  const page = await guardedPage();
  await page.press();
  page.context.document.scroll({ target: page.context.document, timeStamp: 90 });
  page.context.window.timer.callback();
  page.release();
  assert.equal(page.prompts(), 1);
});

for (const [error, message] of [
  ["presence_expired", "Your live check expired. Run it again on your computer, then approve here."],
  ["presence_required", "Run the live check on your computer, then approve here."],
  ["approval_unavailable", "We couldn’t confirm the decision. Check History before trying again."],
]) {
  test("approval hold explains " + error, async () => {
    const page = await guardedPage();
    page.context.fetch = async () => Response.json({ error }, { status: 409 });
    await page.press();
    assert.equal(page.node("status").textContent, message);
    assert.equal(page.prompts(), 0);
  });
}

test("presence panel guides the two steps, gates approval and follows the live result", async () => {
  const html = readFileSync("staging/assets/index.html", "utf8");
  assert.match(html, /id="presence-panel" hidden>\s*<strong id="presence-state" role="status"/);
  for (const control of ['id="approve"', 'id="typed-approve"']) {
    assert.ok(html.indexOf('id="presence-panel"') < html.indexOf(control), "panel before any approve control");
  }

  // Needed: no presence result yet. The approve control stays disabled and the panel explains the steps.
  const needed = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true });
  assert.equal(needed.node("presence-panel").hidden, false);
  assert.equal(needed.node("presence-steps").textContent,
    "Step 1 of 2: Open PulseGate on your computer and choose Start check. Then return here to approve.");
  assert.equal(needed.node("approve").disabled, true);
  assert.equal(needed.node("typed-approve").disabled, true);
  assert.match(needed.node("consequences").textContent, /A live check on your computer comes first/);

  // Done: the signed-in approver's presence is ready.
  const done = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true, presenceReady: true });
  assert.match(done.node("presence-steps").textContent, /^Step 2 of 2: Use your passkey to approve here\.$/);
  assert.equal(done.node("approve").disabled, false);

  // Expired: the approver's presence ran out and the check must start again.
  const expired = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true, presenceExpired: true });
  assert.match(expired.node("presence-steps").textContent, /^Open PulseGate on your computer/);
  assert.equal(expired.node("approve").disabled, true);

  // No presence requirement: the panel never shows.
  const plain = await mobilePage("#approve=request_0", policyGuide(), {});
  assert.equal(plain.node("presence-panel").hidden, true);
});

test("the panel updates live when the presence result arrives while reviewing", async () => {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, Object.assign(domElement(), { hidden: true, focus() {} }));
    return nodes.get(id);
  }
  let ready = false;
  const intervals = new Map();
  const context = {
    window: domElement(), location: { hash: "#approve=request_0" }, navigator: { credentials: { get: () => ({ toJSON: () => ({}) }) } },
    document: { getElementById: node, createElement: domElement, documentElement: { hasAttribute: () => false } },
    localStorage: { getItem: () => "registered", setItem() {} },
    PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    setInterval(fn, ms) { intervals.set(ms, fn); return ms; }, clearInterval(ms) { intervals.delete(ms); },
    async fetch(path, init) {
      const body = init?.body && JSON.parse(init.body);
      switch (path) {
        case "/api/session": return Response.json({ signedIn: true });
        case "/api/pending": return Response.json([]);
        case "/api/proposal": return Response.json({
          id: "request_0", agentName: "Finance", tool: "payments.send", title: "Send a payment",
          summary: "Send €12.34 to vendor@gateweave.com (test only)", risk: "high", requirePresence: true,
          ...(ready && { presenceReady: true }),
          args: { amountMinor: 1234, recipient: "vendor@gateweave.com", currency: "EUR" },
          facts: [], status: "pending", expiresAt: Date.now() + 240000,
        });
        case "/api/policy?overview=1": return Response.json({ guide: policyGuide(), rules: [] });
        default: assert.fail(path);
      }
    },
  };
  runPage(context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("approve").disabled, true);
  assert.match(node("presence-steps").textContent, /^Step 1 of 2/);

  // The companion finishes the check; the next poll flips the page to step two.
  ready = true;
  await intervals.get(15000)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("presence-steps").textContent, "Step 2 of 2: Use your passkey to approve here.");
  assert.equal(node("approve").disabled, false);
});

test("a presence error from the server flips the panel and keeps approval closed (M1)", async () => {
  const { node, context } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true, presenceReady: true });
  assert.match(node("presence-steps").textContent, /^Step 2 of 2/);
  assert.equal(node("approve").disabled, false);
  // The window runs out before the next poll; the server says so on the approve attempt.
  context.fetch = async path => {
    if (path === "/api/approval/start") return Response.json({ error: "presence_expired" }, { status: 409 });
    return Response.json({});
  };
  node("approve").pointerdown({ type: "pointerdown", pointerId: 7, button: 0, preventDefault() {} });
  context.window.timer.callback();
  node("approve").pointerup({ type: "pointerup", pointerId: 7, preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(node("presence-steps").textContent, /^Open PulseGate on your computer/);
  assert.equal(node("approve").disabled, true);
});

test("the page polls fast while the check is outstanding and on returning to the tab (M2)", async () => {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, Object.assign(domElement(), { hidden: true, focus() {} }));
    return nodes.get(id);
  }
  let fetches = 0;
  const intervals = new Map();
  const context = {
    window: domElement(), location: { hash: "#approve=request_0" }, navigator: { credentials: { get: () => ({ toJSON: () => ({}) }) } },
    document: { getElementById: node, createElement: domElement, documentElement: { hasAttribute: () => false } },
    localStorage: { getItem: () => "registered", setItem() {} },
    PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    setInterval(fn, ms) { intervals.set(ms, fn); return ms; }, clearInterval(ms) { intervals.delete(ms); },
    async fetch(path, init) {
      if (path === "/api/proposal") fetches++;
      const body = init?.body && JSON.parse(init.body);
      switch (path) {
        case "/api/session": return Response.json({ signedIn: true });
        case "/api/pending": return Response.json([]);
        case "/api/proposal": return Response.json({
          id: "request_0", agentName: "Finance", tool: "payments.send", title: "Send a payment",
          summary: "Send €12.34 to vendor@gateweave.com (test only)", risk: "high", requirePresence: true,
          args: { amountMinor: 1234, recipient: "vendor@gateweave.com", currency: "EUR" },
          facts: [], status: "pending", expiresAt: Date.now() + 240000,
        });
        case "/api/policy?overview=1": return Response.json({ guide: policyGuide(), rules: [] });
        default: assert.fail(path);
      }
    },
  };
  context.document.addEventListener = function(type, listener) { this[type] = listener; };
  runPage(context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("approve").disabled, true);
  const initial = fetches;

  // The fast poll is registered while the check is outstanding.
  assert.equal(typeof intervals.get(3000), "function", "a fast poll runs while the check is outstanding");
  await intervals.get(3000)();
  assert.ok(fetches > initial, "the fast poll fetches the proposal within seconds, not fifteen");

  // Returning to the tab fetches right away, without any timer.
  let count = fetches;
  await context.document.visibilitychange();
  assert.ok(fetches > count, "visibilitychange to visible polls immediately");
  count = fetches;
  await context.window.focus();
  assert.ok(fetches > count, "focus polls immediately");
});

test("a plain proposal after a presence one carries no stale description (M3)", async () => {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, Object.assign(domElement(), { hidden: true, focus() {} }));
    return nodes.get(id);
  }
  const rows = {
    request_0: { id: "request_0", agentName: "Finance", tool: "payments.send", title: "Send a payment",
      summary: "Send €12.34 to vendor@gateweave.com (test only)", risk: "high", requirePresence: true,
      args: { amountMinor: 1234, recipient: "vendor@gateweave.com", currency: "EUR" } },
    request_1: { id: "request_1", agentName: "Finance", tool: "payments.send", title: "Send a payment",
      summary: "Send €1.00 to vendor@gateweave.com (test only)", risk: "low",
      args: { amountMinor: 100, recipient: "vendor@gateweave.com", currency: "EUR" } },
  };
  const context = {
    window: domElement(), location: { hash: "#approve=request_0" }, navigator: { credentials: { get: () => ({ toJSON: () => ({}) }) } },
    document: { getElementById: node, createElement: domElement, documentElement: { hasAttribute: () => false } },
    localStorage: { getItem: () => "registered", setItem() {} },
    PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    setInterval: () => 1, clearInterval() {},
    async fetch(path, init) {
      const body = init?.body && JSON.parse(init.body);
      switch (path) {
        case "/api/session": return Response.json({ signedIn: true });
        case "/api/pending": return Response.json([]);
        case "/api/proposal": return Response.json({ ...rows[body.id], facts: [], status: "pending", expiresAt: Date.now() + 240000 });
        case "/api/policy?overview=1": return Response.json({ guide: policyGuide(), rules: [] });
        default: assert.fail(path);
      }
    },
  };
  runPage(context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("approve")["aria-describedby"], "presence-steps");
  context.location.hash = "#approve=request_1";
  await context.window.hashchange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node("presence-panel").hidden, true);
  assert.equal(node("approve")["aria-describedby"], undefined);
  assert.equal(node("presence-steps").textContent, "");
});

test("the presence flip keeps a half-typed deletion target (M4)", async () => {
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, Object.assign(domElement(), { hidden: true, focus() {} }));
    return nodes.get(id);
  }
  let ready = false;
  const intervals = new Map();
  const context = {
    window: domElement(), location: { hash: "#approve=request_3" }, navigator: { credentials: { get: () => ({ toJSON: () => ({}) }) } },
    document: { getElementById: node, createElement: domElement, documentElement: { hasAttribute: () => false } },
    localStorage: { getItem: () => "registered", setItem() {} },
    PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
    setInterval(fn, ms) { intervals.set(ms, fn); return ms; }, clearInterval(ms) { intervals.delete(ms); },
    async fetch(path, init) {
      const body = init?.body && JSON.parse(init.body);
      switch (path) {
        case "/api/session": return Response.json({ signedIn: true });
        case "/api/pending": return Response.json([]);
        case "/api/proposal": return Response.json({
          id: "request_3", agentName: "Ops", tool: "data.delete", title: "Delete orders",
          summary: "Delete 1,200 orders in production (test only)", risk: "high", requirePresence: true,
          ...(ready && { presenceReady: true }),
          args: { resource: "orders" }, consequence: "This deletion cannot be undone. Test only.",
          facts: [], status: "pending", expiresAt: Date.now() + 240000,
        });
        case "/api/policy?overview=1": return Response.json({ guide: policyGuide(), rules: [] });
        default: assert.fail(path);
      }
    },
  };
  runPage(context);
  await new Promise(resolve => setImmediate(resolve));
  node("delete-target").value = "orders";
  node("delete-target").input?.();
  ready = true;
  await intervals.get(15000)();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(node("presence-steps").textContent, /^Step 2 of 2/);
  assert.equal(node("delete-target").value, "orders", "the typed target survives the flip");
});

test("a short press explains the hold and assistive activation opens typed confirmation", async () => {
  const page = await guardedPage();
  await page.press();
  page.release();
  assert.match(page.node("hold-message").textContent, /1.5 seconds/);
  page.button.click({ ...clickEvent, detail: 0 });
  assert.equal(page.node("typed-confirm").hidden, false);
  assert.equal(page.prompts(), 0);
});

test("a second short pointer activation opens typed confirmation", async () => {
  const page = await guardedPage();
  for (let i = 0; i < 2; i++) {
    await page.press();
    page.release();
    page.button.click({ ...clickEvent, detail: 1 });
    assert.equal(page.node("typed-confirm").hidden, i === 0);
  }
  assert.match(page.node("hold-message").textContent, /1.5 seconds/);
  assert.equal(page.prompts(), 0);
});

test("background refresh removes missing cards while buffering new requests", async () => {
  const { node, context, intervals } = await mobilePage();
  const [first] = await (await context.fetch("/api/pending", {})).json();
  context.fetch = async () =>
    Response.json([
      {
        id: "new-request",
        title: "Delete data",
        summary: "Delete orders",
        risk: "critical",
        expiresAt: Date.now() + 10000,
      },
      first,
    ]);
  await intervals.get(15000)();
  assert.deepEqual(node("requests").children.map(card => card.id), [`card-${first.id}`]);
  assert.equal(node("new-requests").hidden, false);
  node("new-requests").click();
  assert.equal(node("requests").children[0].id, "card-new-request");
  context.fetch = async () => {
    throw Error("network");
  };
  await intervals.get(15000)();
  assert.equal(node("requests").children[0].id, "card-new-request");
  assert.equal(node("refresh-error").hidden, false);
  assert.equal(node("status").textContent, "");
});

test("navigating during a passkey prompt keeps the request and displays its outcome", async () => {
  const { context, node } = await mobilePage("#approve=request_0");
  const { promise, resolve } = Promise.withResolvers();
  const get = context.fetch;
  context.navigator.credentials.get = () => promise;
  context.fetch = async (path, init) => {
    if (path === "/api/approval/start") return Response.json({ id: "challenge", options: {} });
    if (path === "/api/approval/finish") return Response.json({ approved: true });
    if (path.startsWith("/api/history/"))
      return Response.json({
        status: "approved",
        summary: "Send €60.00 to a@example.org",
        decidedBy: "you",
        decidedAt: Date.now(),
      });
    return get(path, init);
  };
  const approval = node("approve").click(clickEvent);
  await new Promise((done) => setImmediate(done));
  const forward = test.mock.fn();
  context.history.go = forward;
  for (let i = 0; i < 2; i++) {
    context.location.hash = "#requests";
    context.window.hashchange();
    assert.equal(forward.mock.calls[i].arguments[0], 1);
    context.location.hash = "#approve=request_0";
    context.window.hashchange();
  }
  context.location.hash = "#history";
  context.window.hashchange();
  assert.notEqual(context.document.documentElement.hidden, true);
  assert.equal(node("review").hidden, false);
  resolve({ toJSON: () => ({}) });
  await approval;
  assert.equal(node("outcome").textContent, "Approved");
  assert.equal(context.location.hash, "#requests");
});

test("an ambiguous approval finish re-reads the request before reporting the result", async () => {
  const { context, node } = await mobilePage("#approve=request_0");
  context.fetch = async (path) => {
    if (path === "/api/approval/start") return Response.json({ id: "challenge", options: {} });
    if (path === "/api/approval/finish") throw Error("connection lost");
    if (path === "/api/proposal")
      return Response.json({ ...reviewFields, summary: "Send €60.00 to a@example.org", status: "approved" });
    return Response.json({ error: "not_found" }, { status: 404 });
  };
  await node("approve").click(clickEvent);
  assert.equal(node("outcome").textContent, "Approved");
  assert.equal(node("review").hidden, true);
});

test("a cancelled passkey step-up reopens the device sheet", async () => {
  const { context, node, calls } = await mobilePage("#settings");
  const flatten = item => [item, ...item.children.flatMap(flatten)];
  const find = text => flatten(node("device-list")).find(item => item.textContent === text);
  const get = context.navigator.credentials.get;
  context.navigator.credentials.get = async () => { throw new DOMException("Cancelled", "NotAllowedError"); };
  find("Remove").click();
  await node("device-form").submit(clickEvent);
  assert.equal(node("device-sheet").open, true);
  assert.equal(node("device-title").textContent, "Remove passkey?");
  assert.equal(node("device-name").textContent, "<img src=x onerror=alert(1)>");
  assert.match(node("status").textContent, /Cancelled. Nothing changed/);
  assert.equal(calls.filter(([path]) => path === "/api/devices/passkey/remove").length, 1);
  context.navigator.credentials.get = get;
  await node("device-form").submit(clickEvent);
  assert.equal(node("device-sheet").open, false);
  assert.deepEqual(calls.at(-2), ["/api/devices/passkey/remove", { id: "a" }]);
});

for (const recent of [true, false]) {
  test(`passkey removal shows sign-in without reloading devices (recent session: ${recent})`, async () => {
    const { node, calls } = await mobilePage("#settings", undefined, {}, { recent, signedOut: true });
    const flatten = item => [item, ...item.children.flatMap(flatten)];
    assert.equal(node("welcome").hidden, true);
    flatten(node("device-list")).find(item => item.textContent === "Remove").click();
    await node("device-form").submit(clickEvent);
    assert.equal(node("welcome").hidden, false);
    assert.equal(node("tabs").hidden, true);
    assert.equal(calls.at(-1)[0], "/api/devices/passkey/remove");
    assert.match(node("status").textContent, /This browser is signed out/);
  });
}

test("Settings renders device labels literally, signs out other browsers and protects the last passkey", async () => {
  const { node, calls } = await mobilePage("#settings");
  const flatten = item => [item, ...item.children.flatMap(flatten)];
  const find = text => flatten(node("device-list")).find(item => item.textContent === text);
  for (const text of ["Signed-in browsers", "This device", "Safari on iPhone", "Chrome on Windows",
    "Passkeys", "<img src=x onerror=alert(1)>", "Linked companions", "Office computer"]) assert.ok(find(text), text);
  await find("Sign out other browsers").click(clickEvent);
  assert.deepEqual(calls.at(-2), ["/api/devices/sessions/revoke-others", {}]);
  assert.equal(find("Chrome on Windows"), undefined);
  const unlink = find("Unlink");
  unlink.click();
  assert.equal(node("device-warning").textContent, "This computer can no longer run live checks for you. Its agent key stays active.");
  node("device-cancel").click(clickEvent);
  assert.ok(unlink.focused);
  find("Remove").click();
  assert.equal(node("device-sheet").open, true);
  assert.equal(node("device-title").textContent, "Remove passkey?");
  assert.equal(node("device-name").textContent, "<img src=x onerror=alert(1)>");
  await node("device-form").submit(clickEvent);
  assert.equal(node("device-sheet").open, false);
  assert.deepEqual(calls.slice(-5).map(([path]) => path), ["/api/devices/passkey/remove", "/api/session/start",
    "/api/session/finish", "/api/devices/passkey/remove", "/api/devices"]);
  assert.deepEqual(calls.at(-2)[1], { id: "a" });
  assert.equal(find("Remove").disabled, true);
  assert.equal(find("Remove")["aria-describedby"], find("You need at least one passkey").id);
  find("Rename").click();
  node("device-label").value = "  Travel key  ";
  await node("device-form").submit(clickEvent);
  assert.deepEqual(calls.at(-2), ["/api/devices/passkey/rename", { id: "b", label: "Travel key" }]);
  assert.ok(find("Travel key"));
  assert.ok(find("Rename").focused);
  find("Unlink").click();
  await node("device-form").submit(clickEvent);
  assert.deepEqual(calls.at(-2), ["/api/devices/companion/unlink", { agentId: "office" }]);
  assert.ok(find("No linked companions"));
});

test("browser cues guard and prime speech, show the arrow and give specific retry advice", () => {
  const js = readFileSync("staging/assets/app.js", "utf8");
  assert.match(js, /if \(!window\.speechSynthesis \|\| !window\.SpeechSynthesisUtterance\) return/);
  assert.match(js, /window\.speechSynthesis\.speak\(cue\)/);
  assert.match(js, /byId\("live-start"\).onclick = startLive/);
  assert.match(js, /async function startLive\(\) \{[^]*?speakLive\("Ready", 0\);/);
  assert.match(js, /byId\("live-arrow"\)[^]*?arrow.hidden = false/);
  for (const text of ["Look at the camera", "Get ready to turn left", "Get ready to turn right",
    "Turn now and hold",
    "Look back at the camera", "Hold still"]) assert.ok(js.includes(text));
  for (const [reason, message] of [
    ["no_face", "We lost your face. Keep your face in view and hold the phone steady in even light."],
    ["step_missed:", "We didn't see the whole turn. Turn when you hear 'turn now', hold until 'look back', then face the camera."],
    ["no_live_signal", "We couldn't read a live signal. Face a window or a lamp and hold still before and after the turn."],
    ["too_short", "The video was too short. Keep this page open during the check."],
  ]) assert.ok(js.split("\n").some(line => line.includes(reason) && line.includes(message)));
});

test("browser camera is hidden on 404, waits for consent, follows server tones, stops before upload and retries", async () => {
  const { context, node } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true });
  const dialog = node("live-dialog");
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  Object.assign(node("live-camera"), { play: async () => {}, currentTime: 0, videoWidth: 640, videoHeight: 480 });
  const draw = test.mock.fn();
  node("live-preview").getContext = () => ({ fillRect() {}, drawImage: draw, clearRect() {} });
  let repaint;
  Object.assign(context, {
    cameraCrop, performance,
    requestAnimationFrame(fn) { repaint = fn; return 1; },
    cancelAnimationFrame() { repaint = null; },
  });
  let cameras = 0, stops = 0, starts = 0, pass = false;
  const timers = new Map(), tones = [], uploads = [];
  const secondTimers = new Set();
  const poll = Promise.withResolvers();
  const wait = test.mock.method(context, "showLiveWait");
  let firstUpload;
  assert.match(readFileSync("staging/assets/index.html", "utf8"), /id="live-hold"/);
  const cues = [{ start: 2000, prepare: 5000, first: 7000, second: 9500, end: 11500 }];
  const spoken = [];
  Object.assign(context, {
    AbortController, Blob,
    setTimeout(fn, ms) {
      if (ms === 1000) { secondTimers.add(fn); return fn; }
      timers.set(ms, fn);
      return ms;
    },
    clearTimeout(id) { timers.delete(id); secondTimers.delete(id); },
    MediaRecorder: class {
      static isTypeSupported(type) { return type === "video/mp4"; }
      start() { this.state = "recording"; }
      stop() { this.state = "inactive"; this.ondataavailable({ data: "test" }); this.onstop(); }
    },
    AudioContext: class {
      currentTime = 0;
      async resume() {}
      close() {}
      createGain() { return { gain: {}, connect() {} }; }
      createOscillator() { return { connect() {}, start(at) { tones.push(at); }, stop() {} }; }
    },
  });
  context.navigator.mediaDevices = {
    async getUserMedia() {
      cameras++;
      return { getTracks: () => [{ stop() { stops++; } }] };
    },
  };
  context.fetch = async () => new Response(null, { status: 404 });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  vm.runInContext("syncPresence()", context);
  await flush();
  assert.equal(node("live-option").hidden, true);
  context.fetch = async (url, init) => {
    if (init.method === "HEAD") return new Response(null, { status: 204 });
    if (url === "/api/live/start") return Response.json({
      plan: [starts ? "turn-right" : "turn-left"], nonce: "nonce" + ++starts, cues, duration: 16000,
    });
    if (url.startsWith("/api/live/submit")) {
      assert.deepEqual({ ...init.headers }, { "X-Guide": "no_wasm", "X-Rec-Mime": "mp4", "X-Framed": "0" });
      uploads.push([url, init.body.type, stops]);
      if (uploads.length === 3) {
        firstUpload = init.body;
        return Response.json({ pass: false, reason: "processing_error" }, { status: 503, headers: { "Retry-After": "1" } });
      }
      pass = uploads.length === 4 && init.body === firstUpload;
      return Response.json({ pass, reason: pass ? null : uploads.length === 1 ? "no_face" : "step_missed:turn-right" });
    }
    if (url === "/api/proposal") {
      if (pass) await poll.promise;
      return Response.json({ status: "pending", presenceReady: pass });
    }
    assert.fail(url);
  };
  vm.runInContext("liveAvailable = undefined; syncPresence()", context);
  await flush();
  assert.equal(node("live-option").hidden, false);
  node("live-option").onclick();
  assert.equal(dialog.open, true);
  assert.equal(node("live-copy").hidden, false);
  assert.equal(cameras, 0);
  node("live-dismiss").onclick();
  assert.equal(cameras, 0);
  node("live-option").onclick();
  for (let i = 1; i <= 3; i++) {
    if (i === 3) {
      context.window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      context.window.speechSynthesis = { speak: cue => spoken.push(cue), cancel() {} };
    }
    const done = node("live-start").onclick();
    if (i === 3) assert.equal(spoken.shift().volume, 0);
    await flush();
    assert.equal(cameras, i);
    const frames = draw.mock.callCount();
    node("live-camera").currentTime++;
    repaint(performance.now());
    timers.get(100)();
    assert.equal(draw.mock.callCount(), frames);
    assert.equal(node("live-preview").hidden, true);
    assert.equal(starts, i - 1);
    assert.equal(node("live-status").textContent, "Look at the camera");
    assert.equal(node("live-record").hidden, false);
    assert.equal(node("live-record").disabled, false);
    node("live-record").onclick();
    await flush();
    assert.deepEqual(tones.splice(0), cues.flatMap(c => [c.first / 1000, c.second / 1000]));
    timers.get(0)();
    assert.match(node("live-status").textContent, /Starting in 2/);
    for (const cue of cues) {
      timers.get(cue.start)();
      timers.get(cue.prepare)();
      assert.equal(node("live-arrow").hidden, false);
      assert.equal(node("live-arrow").className, i === 1 ? "" : "right");
      assert.equal(node("live-status").textContent, "Get ready to turn " + (i === 1 ? "left" : "right"));
      if (i === 3) assert.equal(spoken.at(-1).text, "Get ready to turn right");
      timers.get(cue.first)();
      assert.equal(node("live-arrow").className, i === 1 ? "active" : "right active");
      assert.equal(node("live-hold").hidden, false);
      assert.equal(node("live-hold").style.animationDuration, "2500ms");
      if (i === 3) assert.equal(spoken.at(-1).text, "Turn now and hold");
      timers.get(cue.second)();
      assert.equal(node("live-hold").hidden, true);
      assert.equal(node("live-arrow").hidden, true);
      assert.match(node("live-status").textContent, /Look back at the camera/);
      timers.get(cue.end)();
    }
    if (i === 3) {
      assert.deepEqual(spoken.map(cue => cue.text), [
        "Look at the camera", "Get ready to turn right", "Turn now and hold", "Look back at the camera", "Hold still",
      ]);
      assert.ok(spoken.every(cue => cue.lang === "en-US" && cue.rate === 1));
    }
    timers.get(16000)();
    if (i === 3) {
      await flush();
      assert.match(node("live-status").textContent, /Retrying/);
      assert.equal(node("live-wait").hidden, false);
      assert.deepEqual(uploads[2], ["/api/live/submit?nonce=nonce3", "video/mp4", 3]);
      // The elapsed tick and the retry have independent handles at the same deadline.
      assert.equal(secondTimers.size, 2);
      for (const fn of [...secondTimers]) { secondTimers.delete(fn); fn(); }
      await flush();
      assert.equal(wait.mock.callCount(), 3);
      assert.equal(secondTimers.size, 0);
      assert.equal(node("live-wait").hidden, true);
      assert.match(node("live-status").textContent, /passed.*Updating/);
      poll.resolve();
    }
    await done;
    assert.deepEqual(uploads.at(-1), ["/api/live/submit?nonce=nonce" + i, "video/mp4", i]);
    assert.equal(node("live-wait").hidden, true);
    const status = node("live-status").textContent;
    if (i === 1) assert.match(status, /face in view/);
    if (i === 2) assert.equal(status, "We didn't see the whole turn. Turn when you hear 'turn now', hold until 'look back', then face the camera.");
    if (i === 3) assert.match(status, /passed/);
    assert.equal(node("live-copy").hidden, i === 3);
  }
  assert.equal(node("live-option").hidden, true);
});

test("judgeFraming names one problem at a time at the face count, size and lighting limits", async () => {
  const { context } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true });
  const frame = { width: 100, height: 200 };
  const judge = (width, dx = 0, dy = 0, face = 100, background = 100) =>
    context.judgeFraming({ width, height: 80, originX: 50 - width / 2 + dx, originY: 60 + dy },
      frame, { face, frame: background });
  assert.equal(context.judgeFraming(null, frame), "Look at the camera");
  assert.equal(context.judgeFraming(null, frame, null, true), "Only one face, please");
  assert.equal(judge(7), "Move a little closer");
  assert.equal(judge(8), null);
  assert.equal(judge(80), null);
  assert.equal(judge(81), null);
  assert.equal(judge(40, 15), null);
  assert.equal(judge(40, -16), null);
  assert.equal(judge(40, 0, 30), null);
  assert.equal(judge(40, 0, 31), null);
  assert.equal(judge(40, 0, 0, 59), "Find more light");
  assert.equal(judge(40, 0, 0, 60, 119), null);
  assert.equal(judge(40, 0, 0, 60, 120), "Turn away from bright light behind you");
});

async function guidedPage({ consent, userAgent = "desktop", height = 100, noWasm = false, gpuFails = false, unavailable = false, capture = "supported", overconstrained = false, stalled = false, brightness = 110, slow = false } = {}) {
  const { context, node } = await mobilePage("#approve=request_0", policyGuide(), { requirePresence: true });
  context.navigator.userAgent = userAgent;
  const spoken = [], requests = [], timers = new Map();
  let next, now = 0, detections, closed = 0;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const face = { boundingBox: { width: 50, height: 50, originX: 25, originY: 25 } };
  const tick = async (ms, count = 1) => {
    detections = count === null ? null : Array(count).fill(face);
    now = ms;
    if (!stalled && ms) draw(ms);
    next?.(ms);
    timers.get(250)?.();
    await flush();
  };
  const raw = { getTracks: () => [] };
  const stop = test.mock.fn();
  const framed = { getTracks: () => [{ stop }] };
  const preview = node("live-preview");
  const draws = [], recorders = [];
  let draw;
  Object.assign(node("live-camera"), {
    play: async () => {}, videoWidth: 100, videoHeight: height,
    requestVideoFrameCallback(fn) { draw = fn; return 2; },
    cancelVideoFrameCallback() { draw = null; },
  });
  preview.getContext = () => ({
    fillRect() { preview.padding = this.fillStyle; }, clearRect() {}, drawImage(video, ...rect) { draws.push(rect); },
  });
  if (capture !== "missing") preview.captureStream = test.mock.fn(() => {
    if (capture === "throws") throw Error("capture failed");
    return framed;
  });
  Object.assign(context.window, {
    WebAssembly: noWasm ? undefined : WebAssembly, SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    speechSynthesis: { speak: cue => spoken.push(cue.text), cancel() {} },
  });
  const constraints = [];
  context.navigator.mediaDevices = { async getUserMedia(options) {
    constraints.push(JSON.parse(JSON.stringify(options)));
    if (overconstrained && constraints.length === 1) throw Object.assign(Error(), { name: "OverconstrainedError" });
    return raw;
  } };
  context.document.createElement = () => {
    let source;
    return { getContext: () => ({
      drawImage(image) { source = image; },
      getImageData: () => ({ data: new Uint8Array(4096).fill(source === preview ? brightness : 110) }),
    }) };
  };
  const loaded = Promise.withResolvers();
  let reads = 0;
  Object.assign(context, {
    cameraCrop, AbortController, Blob, performance: { now: () => now },
    requestAnimationFrame(fn) { next = fn; return 1; },
    cancelAnimationFrame() { next = null; },
    setTimeout(fn, ms) { timers.set(ms, fn); return ms; },
    clearTimeout(ms) { timers.delete(ms); },
    async loadFaceDetector(attempt) {
      const detector = {
        detectForVideo() {
          reads++;
          if (!detections) throw Error("temporary camera read failure");
          return { detections };
        },
        close() { closed++; },
      };
      return context.createFaceDetector({
        async createFromOptions(files, { baseOptions }) {
          if (baseOptions.delegate === "GPU" && (gpuFails || unavailable)) throw Error("WebGL private");
          if (unavailable) throw Error("private.tflite");
          if (slow) await loaded.promise;
          return detector;
        },
      }, {}, attempt);
    },
    MediaRecorder: class {
      constructor(stream, options) {
        this.state = "inactive";
        this.stream = stream;
        this.options = options;
        recorders.push(this);
        if (capture === "reject" && stream === framed) throw Error("unsupported track");
      }
      static isTypeSupported() { return true; }
      start() {
        if (capture === "start rejection" && this.stream === framed) throw Error("unsupported track");
        this.state = "recording";
      }
      stop() { this.state = "inactive"; this.ondataavailable({ data: "original clip" }); this.onstop(); }
    },
    AudioContext: class {
      currentTime = 0;
      async resume() {}
      close() {}
      createGain() { return { gain: {}, connect() {} }; }
      createOscillator() { return { connect() {}, start() {}, stop() {} }; }
    },
    async fetch(url, init) {
      requests.push({ url, init });
      if (url === "/api/live/start") return Response.json({
        nonce: "guide", plan: ["turn-left"], duration: 16000,
        cues: [{ start: 2000, prepare: 5000, first: 7000, second: 9500, end: 11500 }],
      });
      return Response.json({ pass: false, reason: "no_face" });
    },
  });
  if (consent) {
    const upload = context.fetch;
    context.fetch = async () => new Response(null, { status: 204, headers: consent.headers });
    vm.runInContext("liveAvailable = undefined; syncPresence()", context);
    await flush();
    context.fetch = upload;
    node("live-dialog").showModal = () => {};
    node("live-option").onclick();
    assert.equal(node("clip-consent").textContent, consent.headers["X-Clip-Consent"]);
    assert.equal(node("clip-option").hidden, !consent.headers["X-Clip-Option"]);
    assert.equal(node("clip-label").textContent, consent.headers["X-Clip-Option"] || "");
    assert.equal(node("keep-clip").checked, false);
    if (consent.tick) node("keep-clip").checked = true;
  }
  const done = node("live-start").onclick();
  await flush();
  const frame = vm.runInContext("liveAttempt.frame", context);
  const hold = test.mock.method(frame, "holdCrop");
  if (unavailable && !stalled) draw(now);
  return { node, done, constraints, spoken, requests, tick, flush, button: node("live-record"),
    setTime(ms) { now = ms; },
    deferUpload(promise) {
      const fetch = context.fetch;
      context.fetch = (url, init) => url.startsWith("/api/live/submit") ? promise : fetch(url, init);
    },
    light(value) { brightness = value; }, load: loaded.resolve, reads: () => reads,
    raw, framed, preview, draws, recorders, timers, hold, face, draw: () => draw(now),
    async finish() {
    timers.get(16000)();
    await done;
    assert.equal(closed, unavailable || noWasm ? 0 : 1);
    assert.equal(draw, null);
    assert.equal(stop.mock.callCount(), ["supported", "reject", "start rejection"].includes(capture) ? 1 : 0);
  } };
}

test("camera consent names face video and only the estimate announces wait changes", () => {
  const html = readFileSync("staging/assets/index.html", "utf8");
  assert.match(html, /id="live-copy"[\s\S]*?About 16 seconds of face video, no sound\./);
  assert.match(html, /<p\b(?=[^>]*id="live-estimate")(?=[^>]*role="status")(?=[^>]*aria-live="polite")[^>]*>/);
  assert.match(html, /role="timer"[^>]*><span id="live-elapsed"/);
});

test("the camera counts down from the schedule and pending checks count up without implying success", async () => {
  const { node, done, setTime, deferUpload, button, timers, flush, tick } = await guidedPage({ unavailable: true });
  assert.equal(node("live-phase-name").textContent, "Preview");
  assert.equal(node("live-remaining").textContent, "");
  const upload = Promise.withResolvers();
  node("live-budget").textContent = "Allow about 25 seconds to send and check.";
  deferUpload(upload.promise);
  button.onclick();
  await flush();
  assert.equal(node("live-phase-name").textContent, "Recording");
  assert.equal(node("live-remaining").textContent, "16s");
  await tick(7200);
  assert.equal(node("live-remaining").textContent, "9s");
  await tick(16000);
  timers.get(16000)();
  await flush();
  assert.equal(node("live-frame").hidden, true);
  assert.equal(node("live-camera").srcObject, null);
  assert.equal(node("live-wait").hidden, false);
  assert.equal(node("live-elapsed").textContent, "0s");
  assert.equal(node("live-estimate").textContent, node("live-budget").textContent);
  setTime(90999);
  const late = timers.get(1000);
  late();
  assert.equal(node("live-elapsed").textContent, "74s");
  assert.equal(node("live-estimate").textContent, node("live-budget").textContent);
  // Rewriting the same text also triggers a live-region announcement.
  const announcements = [];
  Object.defineProperty(node("live-estimate"), "textContent", {
    set(text) { announcements.push(text); },
  });
  setTime(91000);
  late();
  assert.equal(node("live-elapsed").textContent, "75s");
  assert.match(announcements[0], /Still waiting/);
  setTime(92000);
  timers.get(1000)();
  assert.equal(node("live-elapsed").textContent, "76s");
  assert.equal(announcements.length, 1);
  assert.match(node("live-status").textContent, /checking video/);
  node("live-dialog").close = () => {};
  node("live-dismiss").onclick();
  assert.equal(node("live-wait").hidden, true);
  assert.equal(timers.has(1000), false);
  setTime(110000);
  late();
  upload.resolve(Response.json({ pass: true }));
  await done;
  assert.equal(node("live-elapsed").textContent, "76s");
  assert.equal(announcements.length, 1);
  assert.doesNotMatch(node("live-status").textContent, /passed/);
});

test("face guide maps shared loader failures to both delegates", async () => {
  const { context } = await mobilePage();
  for (const stage of ["import", "fileset"]) {
    const attempt = {};
    context.importVision = async () => {
      if (stage === "import") throw Error("private");
      return { FilesetResolver: { async forVisionTasks(path) {
        assert.equal(path, "/vision");
        throw Error("private");
      } } };
    };
    await assert.rejects(context.loadFaceDetector(attempt), /private/);
    assert.equal(attempt.guideErr, `gpu:${stage},cpu:${stage}`);
  }
});

test("face guide classifies delegate errors without copying messages", async () => {
  const { context } = await mobilePage();
  for (const [error, code] of [
    [new WebAssembly.CompileError(), "wasm_compile"], [new WebAssembly.LinkError(), "wasm_compile"],
    [new WebAssembly.RuntimeError(), "wasm_runtime"], [new EvalError(), "csp"],
    [new DOMException("private", "SecurityError"), "csp"], [new RangeError("WebGL"), "memory"],
    [{ name: "out of memory" }, "memory"], [{ name: "OutOfMemoryError" }, "memory"],
    [new DOMException("", "TimeoutError"), "timeout"],
    [Error("WebGL private"), "webgl"], [Error("lost GL context"), "webgl"],
    [Error("insecure context"), "other"], [Error("AudioContext"), "other"],
    [Error("execution context destroyed"), "other"], [Error("lost context"), "other"],
    [Error("private.TFLITE"), "model"], [Error("Failed to parse model"), "model"],
    [Error("private timeout CompileError"), "other"], [null, "other"],
  ]) assert.equal(context.guideErrorCode(error), code);
});

test("face guide retries GPU initialization on CPU with a fresh canvas", async () => {
  const { context } = await mobilePage();
  const calls = [];
  const detector = {};
  const factory = {
    async createFromOptions(files, options) {
      calls.push(options);
      if (options.baseOptions.delegate === "GPU") throw Error("WebGL");
      return detector;
    },
  };
  assert.equal(await context.createFaceDetector(factory, {}, {}), detector);
  assert.deepEqual(calls.map(c => c.baseOptions.delegate), ["GPU", "CPU"]);
  assert.ok(calls[1].canvas);
  assert.equal(calls[1].runningMode, "VIDEO");
});

test("missing guide keeps desktop framing and zooms out phones and portrait tracks", async () => {
  for (const [userAgent, height, zoom] of [["desktop", 100, false], ["iPhone", 100, true],
    ["Android", 100, true], ["desktop", 150, true]]) {
    const { button, preview, draws, requests, finish, flush } = await guidedPage({ unavailable: true, userAgent, height });
    assert.equal(preview.padding, "#808080");
    assert.deepEqual(draws.at(-1), zoom ? [0, 0, 100, height, 192, 240 - height * 1.28, 256, height * 2.56]
      : [0, 12.5, 100, 75, 0, 0, 640, 480]);
    button.onclick();
    await flush();
    await finish();
    const headers = requests[1].init.headers;
    assert.equal(headers["X-Default-Zoom"], zoom ? "1" : undefined);
    assert.equal(headers["X-Face-Size"], zoom ? "na" : undefined);
    assert.equal(headers["X-Framed"], "1");
  }
});

test("phone raw recorder fallback never claims default zoom", async () => {
  const { button, flush, finish, requests } = await guidedPage({ unavailable: true, userAgent: "iPhone", capture: "start rejection" });
  button.onclick();
  await flush();
  await finish();
  assert.equal(requests[1].init.headers["X-Framed"], "0");
  assert.equal(requests[1].init.headers["X-Default-Zoom"], undefined);
});

test("guide reports missing Wasm and detection errors and holds phone zoom after recovery", async () => {
  for (const noWasm of [true, false]) {
    const { tick, button, draws, requests, finish, flush } = await guidedPage({ userAgent: "iPhone", noWasm });
    await tick(100, null);
    button.onclick();
    await flush();
    await tick(400);
    await tick(700);
    await finish();
    assert.deepEqual(draws.at(-1), [0, 0, 100, 100, 192, 112, 256, 256]);
    const headers = requests[1].init.headers;
    assert.equal(headers["X-Guide"], noWasm ? "no_wasm" : "detect_error");
    assert.equal(headers["X-Face-Size"], "na");
    assert.equal(headers["X-Default-Zoom"], "1");
  }
});

test("face guide waits for good framing and speaks a stable hint only after two seconds", async () => {
  const { node, tick, requests, spoken, button, finish } = await guidedPage();
  for (let t = 0; t < 2000; t += 100) await tick(t, 2);
  assert.equal(node("live-status").textContent, "Only one face, please");
  assert.deepEqual(spoken, ["Ready"]);
  assert.ok(button.disabled);
  button.onclick();
  await tick(2000, 2);
  assert.deepEqual(spoken, ["Ready", "Only one face, please"]);
  assert.equal(requests.length, 0);
  for (let t = 2100; t <= 3100; t += 100) await tick(t);
  assert.equal(button.disabled, false);
  await tick(3200, 0);
  assert.equal(node("live-status").textContent, "Look at the camera");
  assert.equal(button.disabled, true);
  for (let t = 3300; t < 4300; t += 100) await tick(t);
  assert.ok(button.disabled);
  await tick(4300);
  assert.equal(button.disabled, false);
  assert.equal(node("live-preview").className, "ready");
  button.onclick();
  await tick(4400);
  assert.equal(requests.length, 1);
  await finish();
});

test("face guide auto-starts at 1.5 seconds and sends the clip, framing flag and one-decimal clientFace", async () => {
  const { node, tick, requests, spoken, finish } = await guidedPage();
  for (let t = 0; t < 1500; t += 100) await tick(t);
  assert.equal(requests.length, 0);
  await tick(1500);
  assert.equal(requests.length, 1);
  await tick(1800);
  await tick(2100, 0);
  await tick(3100, 0);
  assert.ok(node("live-warning").hidden);
  await tick(3400, 0);
  assert.equal(node("live-warning").hidden, false);
  await tick(8500, 0);
  await tick(10500, 0);
  assert.ok(node("live-warning").hidden);
  assert.deepEqual(spoken, ["Ready"]);
  await finish();
  assert.deepEqual(requests.map(r => r.url), ["/api/live/start", "/api/live/submit?nonce=guide"]);
  assert.deepEqual(Object.keys(JSON.parse(requests[0].init.body)), ["id"]);
  const upload = requests[1].init;
  assert.equal(await upload.body.text(), "original clip");
  assert.deepEqual({ ...upload.headers }, { "X-Guide": "ok", "X-Client-Face": "0.2", "X-Face-Size": "0.50", "X-Framed": "1", "X-Canvas-Luma": "110", "X-Rec-Mime": "webm" });
});

test("face guide reports ok without an error header when CPU succeeds after GPU failure", async () => {
  const { tick, requests, finish } = await guidedPage({ gpuFails: true });
  for (let t = 0; t <= 1500; t += 100) await tick(t);
  await tick(1800);
  await finish();
  const { headers } = requests[1].init;
  assert.equal(headers["X-Guide"], "ok");
  assert.ok(!Object.hasOwn(headers, "X-Guide-Error"));
});

test("face guide preserves the GPU failure code when CPU initialization times out", async () => {
  const { timers, tick, button, flush, load, finish, requests } = await guidedPage({ gpuFails: true, slow: true });
  timers.get(12000)();
  await tick(12000);
  button.onclick();
  await flush();
  load();
  await flush();
  await finish();
  const { headers } = requests[1].init;
  assert.equal(headers["X-Guide"], "timeout");
  assert.equal(headers["X-Guide-Error"], "gpu:webgl,cpu:timeout");
});

test("face guide falls back to manual Start on detector load failure", async () => {
  const { button, requests, flush, finish } = await guidedPage({ unavailable: true });
  assert.equal(requests.length, 0);
  assert.equal(button.disabled, false);
  button.onclick();
  await flush();
  await finish();
  assert.deepEqual({ ...requests[1].init.headers }, { "X-Guide": "load_failed", "X-Guide-Error": "gpu:webgl,cpu:model", "X-Framed": "1", "X-Canvas-Luma": "110", "X-Rec-Mime": "webm" });
});

test("browser preview has a readiness border and no positioning prompt", () => {
  for (const file of ["staging/assets/index.html", "staging/assets/app.js", "web/styles.css"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /\boval\b|Center your face/i);
  }
  const html = readFileSync("staging/assets/index.html", "utf8");
  assert.match(html, /<canvas id="live-preview"/);
  assert.match(html, /Keep your face in view/);
  const css = readFileSync("web/styles.css", "utf8");
  assert.match(css, /#live-preview\.ready\s*\{[^}]*border-color/);
  assert.match(css, /#live-preview\s*\{[^}]*transform: scaleX\(-1\)/);
});

for (const capture of ["supported", "missing", "throws", "reject", "start rejection"]) {
  test(`browser recorder chooses the right stream (canvas capture: ${capture})`, async () => {
    const { raw, framed, preview, draws, recorders, tick, draw, finish } = await guidedPage({ capture });
    assert.deepEqual([preview.width, preview.height], [640, 480]);
    if (preview.captureStream) assert.equal(preview.captureStream.mock.calls[0].arguments[0], 30);
    assert.equal(recorders.at(-1).stream, ["supported", "start rejection"].includes(capture) ? framed : raw);
    if (capture === "reject") {
      assert.equal(recorders[0].stream, framed);
      assert.equal(recorders[0].options.mimeType, "video/webm;codecs=vp8");
      assert.equal(recorders[1].options, recorders[0].options);
    }
    await tick(0);
    draw();
    draw();
    if (recorders.at(-1).stream === framed) {
      assert.equal(draws.length, 3);
      assert.notDeepEqual(draws[1], draws[2]);
    } else assert.ok(preview.hidden);
    for (let t = 100; t <= 1500; t += 100) await tick(t);
    assert.equal(recorders.at(-1).stream, capture === "supported" ? framed : raw);
    assert.equal(recorders.at(-1).state, "recording");
    assert.equal(preview.hidden, capture !== "supported");
    await finish();
  });
}

test("browser holds the crop from the first tone through the return window", async () => {
  const { timers, tick, draw, draws, hold, face, finish } = await guidedPage();
  for (let t = 0; t <= 1500; t += 100) {
    await tick(t);
    draw();
  }
  const calls = () => hold.mock.calls.map(call => call.arguments[0]);
  assert.deepEqual(calls(), []);
  for (let i = 0; i < 100; i++) draw();
  assert.deepEqual(draws.at(-1), draws.at(-2), "easing stops inside the deadband");
  face.boundingBox.originX = 0;
  await tick(8000);
  draw();
  assert.notDeepEqual(draws.at(-1), draws.at(-2));
  const fixed = draws.at(-1);
  timers.get(7000)();
  assert.deepEqual(calls(), [true]);
  face.boundingBox.originX = 50;
  await tick(9000);
  draw();
  assert.deepEqual(draws.at(-1), fixed);
  timers.get(9500)();
  await tick(12000);
  draw();
  assert.deepEqual(draws.at(-1), fixed);
  assert.deepEqual(calls(), [true]);
  timers.get(11500)();
  assert.deepEqual(calls(), [true, false]);
  await tick(13200);
  draw();
  assert.notDeepEqual(draws.at(-1), fixed);
  await finish();
});

test("camera source stays rendered while the canvas is visible", () => {
  const html = readFileSync("staging/assets/index.html", "utf8");
  assert.match(html, /<video autoplay muted playsinline id="live-camera"><\/video>\s*<canvas id="live-preview"/);
  const css = readFileSync("web/styles.css", "utf8");
  assert.doesNotMatch(css, /#live-camera[^{]*\{[^}]*(?:display:\s*none|visibility:\s*hidden|opacity:\s*0|(?:width|height):\s*1px)/);
  assert.match(css, /#live-camera:not\(\.plain\)\s*\{[^}]*width: min\(640px, 56dvh\);[^}]*aspect-ratio: 4 \/ 3/);
  assert.match(css, /#live-preview\s*\{\s*position: absolute;\s*inset: 0;\s*width: 100%;\s*height: 100%/);
});

test("dark canvas waits for a second of moving video before recording raw", async () => {
  const { button, tick, timers, recorders, raw, preview, requests, finish } = await guidedPage({ brightness: 7, unavailable: true });
  button.onclick();
  await tick(900);
  timers.get(100)();
  assert.equal(recorders[0].state, "inactive");
  assert.equal(requests.length, 0);
  await tick(1000);
  timers.get(100)();
  await tick(1100);
  assert.ok(preview.hidden);
  assert.equal(recorders.at(-1).stream, raw);
  assert.equal(recorders.at(-1).state, "recording");
  await finish();
  assert.equal(requests[1].init.headers["X-Framed"], "0");
  assert.equal(requests[1].init.headers["X-Canvas-Luma"], undefined);
});

test("dark canvas during recording stops moving video without upload", async () => {
  const { tick, timers, requests, node, light, flush, recorders } = await guidedPage();
  for (let t = 0; t <= 1500; t += 500) await tick(t);
  light(0);
  await tick(2500);
  timers.get(100)();
  assert.equal(recorders[0].state, "recording");
  await tick(3600);
  timers.get(100)();
  await flush();
  assert.equal(node("live-status").textContent, "The camera stopped. Try again.");
  assert.equal(recorders[0].state, "inactive");
  assert.deepEqual(requests.map(r => r.url), ["/api/live/start"]);
});

test("recording checks run without preview animation after a slow detector load", async () => {
  const { tick, timers, requests, load, button, flush, finish, light } = await guidedPage({ slow: true });
  timers.get(12000)();
  await tick(12000);
  button.onclick();
  await flush();
  load();
  await flush();
  light(8);
  await tick(13000, 0);
  timers.get(100)();
  await tick(13250);
  await finish();
  assert.equal(requests[1].init.headers["X-Guide"], "timeout");
  assert.equal(requests[1].init.headers["X-Guide-Error"], "gpu:timeout,cpu:timeout");
  assert.equal(requests[1].init.headers["X-Client-Face"], "0.5");
  assert.equal(requests[1].init.headers["X-Canvas-Luma"], "59");
});

test("camera requests ideal resolution and retries overconstrained video once", async () => {
  const { constraints, node } = await guidedPage({ overconstrained: true });
  assert.deepEqual(constraints, [
    { audio: false, video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 960 }, frameRate: { ideal: 30 } } },
    { audio: false, video: { facingMode: "user" } },
  ]);
  node("live-dialog").close = () => {};
  node("live-dismiss").onclick();
});

test("preview freeze shows plain video and selects raw before recording", async () => {
  const { node, timers, tick, raw, recorders, finish, requests, preview } = await guidedPage({ stalled: true });
  for (let t = 0; t <= 1000; t += 500) await tick(t);
  timers.get(100)();
  assert.equal(preview.hidden, true);
  assert.equal(node("live-camera").className, "plain");
  await tick(1500);
  assert.equal(recorders[0].state, "inactive");
  assert.equal(recorders.at(-1).stream, raw);
  assert.equal(recorders.at(-1).state, "recording");
  await finish();
  assert.equal(requests[1].init.headers["X-Framed"], "0");
});

test("mid-recording freeze aborts without uploading", async () => {
  const { node, timers, tick, requests, flush, draw, recorders } = await guidedPage({ stalled: true });
  for (let t = 0; t <= 1000; t += 500) await tick(t);
  draw();
  await tick(1500);
  await tick(2501);
  assert.equal(recorders[0].state, "recording");
  timers.get(100)();
  await flush();
  assert.equal(node("live-status").textContent, "The camera stopped. Try again.");
  assert.equal(recorders[0].state, "inactive");
  assert.deepEqual(requests.map(r => r.url), ["/api/live/start"]);
});

test("async recorder error keeps retry on raw for this page", async () => {
  const { node, tick, requests, done, recorders, raw, flush, timers, draw } = await guidedPage();
  for (let t = 0; t <= 1500; t += 500) await tick(t);
  recorders[0].onerror(Error());
  await done;
  assert.equal(node("live-status").textContent, "The recording failed. Try again.");
  assert.equal(requests.length, 1);
  const retry = node("live-start").onclick();
  await flush();
  draw();
  for (let t = 1600; t <= 3100; t += 500) await tick(t);
  assert.equal(recorders.at(-1).stream, raw);
  timers.get(16000)();
  await retry;
  assert.equal(requests.at(-1).init.headers["X-Framed"], "0");
});

test("guide reports detect_error when every recording read throws", async () => {
  const { tick, finish, requests } = await guidedPage();
  for (let t = 0; t <= 1500; t += 500) await tick(t);
  await tick(1750, null);
  await finish();
  assert.equal(requests[1].init.headers["X-Guide"], "detect_error");
});

test("recording checks recover after a failed camera read and count successful misses", async () => {
  const { tick, reads, finish, requests } = await guidedPage();
  for (let t = 0; t <= 1500; t += 500) await tick(t);
  const before = reads();
  await tick(1750, null);
  await tick(2000, 0);
  assert.equal(reads(), before + 2);
  await finish();
  assert.equal(requests[1].init.headers["X-Guide"], "ok");
  assert.equal(requests[1].init.headers["X-Client-Face"], "0.0");
  assert.equal(requests[1].init.headers["X-Face-Size"], undefined);
});

test("clip checkbox is unticked, optional and sends the header only on opt-in", async () => {
  const { default: { consentHeaders } } = await import("../shared/clip-copy.cjs");
  const html = readFileSync("staging/assets/index.html", "utf8");
  const inputs = html.match(/<input[^>]+id="keep-clip"[^>]*>/g);
  assert.equal(inputs.length, 1);
  assert.match(inputs[0], /type="checkbox"/);
  assert.doesNotMatch(inputs[0], /checked|required/i);
  for (const [mode, tick] of [["off", false], ["all", false], ["optin", false], ["optin", true]]) {
    const consent = { headers: consentHeaders({ mode, days: 7 }), tick };
    const { node, button, requests, flush, finish } = await guidedPage({ unavailable: true, consent });
    button.onclick();
    await flush();
    await finish();
    assert.equal(requests[1].init.headers["X-Keep-Clip"], tick ? "1" : undefined);
    assert.equal(node("keep-clip").checked, false);
  }
});

test("face size rounds the median single-face camera width during recording to 0.05", async () => {
  const { tick, face, finish, requests } = await guidedPage();
  for (let t = 0; t <= 1500; t += 100) await tick(t);
  for (const [index, width] of [90, 18, 33, 29].entries()) {
    face.boundingBox.width = width;
    await tick(1800 + index * 300);
  }
  await tick(3100, 2);
  await finish();
  assert.equal(requests[1].init.headers["X-Face-Size"], "0.30");
});
