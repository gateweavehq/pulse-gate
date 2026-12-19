import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const origin = "https://example.org";
const source = readFileSync(new URL("../staging/assets/sw.js", import.meta.url), "utf8");

function worker(script = source) {
  const listeners = {};
  const calls = [];
  const contents = new Map();
  const pathname = request => new URL(request.url ?? request, origin).pathname;
  const cache = {
    async addAll(requests) {
      for (const request of requests) contents.set(pathname(request), '<html lang="en">');
    },
    async match(request) {
      calls.push(["match", pathname(request)]);
      if (contents.has(pathname(request))) return new Response(contents.get(pathname(request)));
    },
    async put(request, response) {
      calls.push(["put", pathname(request)]);
      contents.set(pathname(request), await response.text());
    },
  };
  const caches = {
    async open(name) { calls.push(["open", name]); return cache; },
    async keys() { return ["pulsegate-root-shell-v1", "another-app", "pulsegate-root-shell-v2", "pulsegate-root-shell-v3", "pulsegate-root-shell-v4", "pulsegate-staging-shell-v1"]; },
    async delete(name) { calls.push(["delete", name]); },
  };
  const self = {
    location: { origin },
    addEventListener(type, handler) { listeners[type] = handler; },
    async skipWaiting() { calls.push(["skipWaiting"]); },
    registration: { async unregister() { calls.push(["unregister"]); }, async showNotification(...args) { calls.push(["show", ...args]); } },
    clients: {
      async openWindow(url) { calls.push(["openWindow", url]); },
      async claim() { calls.push(["claim"]); },
    },
  };
  const state = { online: true, posts: [], postStatus: 200 };
  async function fetch(request, options) {
    calls.push(["fetch", request.url ?? request, options?.cache]);
    if (options?.method === "POST") state.posts.push({ url: request, credentials: options.credentials, body: JSON.parse(options.body) });
    if (!state.online) throw new TypeError("offline");
    if (options?.method === "POST") return new Response(null, { status: state.postStatus });
    return new Response("live");
  }
  vm.runInNewContext(script, { self, caches, fetch, URL, Request, Response });
  function dispatch(type, fields = {}) {
    let result;
    const capture = promise => { result = promise; };
    listeners[type]({ ...fields, waitUntil: capture, respondWith: capture });
    return result;
  }
  function load(path, mode = "navigate", method = "GET") {
    const request = { url: origin + path, mode, method };
    return dispatch("fetch", { request }) ?? fetch(request);
  }
  return { dispatch, load, calls, contents, state, clients:self.clients, registration: self.registration };
}

test("install caches only static shell files and activation removes only old shell versions", async () => {
  const { dispatch, contents, calls } = worker();
  await dispatch("install");
  assert.deepEqual([...contents.keys()].sort(), [
    "/", "/app.js", "/styles.css", "/logo-light.svg", "/fonts/dm-sans.woff2",
    "/fonts/fraunces.woff2", "/icon-192.png", "/icon-512.png", "/icon-maskable.png",
  ].sort());
  await dispatch("activate");
  assert.deepEqual(calls.slice(1), [["delete", "pulsegate-root-shell-v1"], ["delete", "pulsegate-root-shell-v2"], ["delete", "pulsegate-root-shell-v3"], ["delete", "pulsegate-root-shell-v4"], ["claim"]]);
});

test("root and legacy API, socket and MCP paths use only the network", async () => {
  const { load, calls, state } = worker();
  for (const path of ["/api", "/api/proposal", "/agents", "/agents/abc", "/mcp",
    "/staging/api/proposal", "/staging/agents/abc", "/staging/mcp", "/?id=123", "/#approve=abcdefgh",
    "/app.js?x", "/styles.css#x"]) {
    for (const method of ["GET", "POST"]) {
      state.online = true;
      assert.equal(await (await load(path, "navigate", method)).text(), "live");
      state.online = false;
      await assert.rejects(load(path, "navigate", method), /offline/);
      assert.deepEqual(calls.splice(0), Array(2).fill(["fetch", origin + path, "no-store"]));
    }
  }
});

test("navigation tries the network first and marks the cached shell offline on failure", async () => {
  const { dispatch, calls, state, load } = worker();
  await dispatch("install");
  calls.length = 0;
  assert.equal(await (await load("/")).text(), "live");
  assert.deepEqual(calls.splice(0), [["fetch", origin + "/", "no-store"]]);
  state.online = false;
  assert.match(await (await load("/")).text(), /data-offline/);
  assert.deepEqual(calls.map(([action]) => action), ["fetch", "open", "match"]);
  assert.ok(await load("/styles.css", "cors"));
});

test("push shows only the generic approval notification", async () => {
  const { dispatch, calls } = worker();
  await dispatch("push", { data: { json: () => ({ type: "approval-waiting", id: "opaque_123", body: "private" }) } });
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["show", "A request is waiting for your approval", { data: { id: "opaque_123" }, tag: "opaque_123" }],
  ]);
});

test("notification clicks validate opaque ids before opening an approval", async () => {
  const { dispatch, calls } = worker();
  for (const id of ["opaque_123-A", "../x", "<script>", null, "a".repeat(65)]) {
    await dispatch("notificationclick", { notification: { close() {}, data: { id } } });
    assert.deepEqual(calls.pop(), ["openWindow", id === "opaque_123-A" ? "/#approve=opaque_123-A" : "/#pending"]);
  }
});

test("malformed and unknown push data open the authenticated inbox", async () => {
  const { dispatch, calls } = worker();
  for (const json of [() => { throw new SyntaxError(); }, () => ({ type: "unknown", id: "opaque_123" })]) {
    await dispatch("push", { data: { json } });
    const [show] = calls.splice(0);
    await dispatch("notificationclick", { notification: { close() {}, data: show[2].data } });
    assert.deepEqual(calls.pop(), ["openWindow", "/#pending"]);
  }
});

test("static shell files come from the network while online and from the cache only offline", async () => {
  const { dispatch, calls, state, load } = worker();
  await dispatch("install");
  calls.length = 0;
  assert.equal(await (await load("/app.js", "no-cors")).text(), "live");
  assert.deepEqual(calls.splice(0), [["fetch", origin + "/app.js", "no-cache"]]);
  state.online = false;
  assert.equal(await (await load("/app.js", "no-cors")).text(), '<html lang="en">');
  assert.deepEqual(calls.map(([action]) => action), ["fetch", "open", "match"]);
});

test("empty push shows the generic notice and opens the waiting request", async () => {
  const { dispatch, calls } = worker();
  await dispatch("push", { data: null });
  const [[action, title, options]] = calls;
  assert.equal(action, "show");
  assert.equal(title, "A request is waiting for your approval");
  assert.deepEqual(JSON.parse(JSON.stringify(options)), { data: { id: null } });
  await dispatch("notificationclick", { notification: { ...options, close() {} } });
  assert.deepEqual(calls[1], ["openWindow", "/#pending"]);
});


test("legacy service worker clears its shell caches and unregisters", async () => {
  const script = readFileSync(new URL("../staging/assets/staging/sw.js", import.meta.url), "utf8");
  const { dispatch, calls } = worker(script);
  await dispatch("install");
  await dispatch("activate");
  assert.deepEqual(calls, [["skipWaiting"], ["delete", "pulsegate-staging-shell-v1"], ["unregister"]]);
});

test("POST to a cached asset uses only the network", async () => {
  const { load, calls } = worker();
  await load("/app.js", "cors", "POST");
  assert.deepEqual(calls, [["fetch", origin + "/app.js", "no-store"]]);
});

test("SKIP_WAITING activates the waiting worker on request", async () => {
  const { dispatch, calls } = worker();
  await dispatch("message", { data: { type: "other" } });
  assert.deepEqual(calls, []);
  await dispatch("message", { data: { type: "SKIP_WAITING" } });
  assert.deepEqual(calls, [["skipWaiting"]]);
});

test("push sets a count-free badge when supported", async () => {
  const { dispatch, registration } = worker();
  const badges = [];
  registration.setAppBadge = (...args) => badges.push(args);
  await dispatch("push", { data: { json: () => ({ type: "approval-waiting" }) } });
  assert.deepEqual(badges, [[]]);
});

test("the installed #pending start URL falls back to the offline shell", async () => {
  const { dispatch, load, state } = worker();
  await dispatch("install");
  state.online = false;
  assert.match(await (await load("/#pending")).text(), /data-offline/);
});

test("notification clicks reuse a controlled approval window", async () => {
  const { clients, dispatch, calls } = worker();
  const events = [];
  clients.matchAll = async () => [
    {
      url: origin + "/#requests",
      focus() {
        events.push("focus");
      },
      postMessage({ approve }) {
        events.push(approve);
      },
    },
  ];
  await dispatch("notificationclick", { notification: { close() {}, data: { id: "opaque_123" } } });
  assert.deepEqual(events, ["focus", "opaque_123"]);
  assert.equal(calls.length, 0);
});

test("notification clicks open a window when reuse fails", async () => {
  for (const method of ["focus", "postMessage"]) {
    const { clients, dispatch, calls } = worker();
    const client = { url: `${origin}/`, focus() {}, postMessage() {} };
    client[method] = () => { throw Error("Unavailable"); };
    clients.matchAll = async () => [client];
    await dispatch("notificationclick", { notification: { close() {}, data: { id: "opaque_123" } } });
    assert.deepEqual(calls, [["openWindow", "/#approve=opaque_123"]]);
  }
});

// Neutral connectivity push (staging connectivity ping).
const connectivityText = "PulseGate connection test. No action needed.";

async function checkConnectivity(script) {
  const { dispatch, calls, registration, clients } = worker(script);
  const badges = [];
  registration.setAppBadge = (...args) => badges.push(args);
  await dispatch("push", { data: { json: () => ({ v: 2, kind: "connectivity", id: "opaque_123", body: "private" }) } });
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["show", connectivityText, { tag: "pulsegate-connectivity", data: { kind: "connectivity" } }],
  ]);
  assert.deepEqual(badges, [], "no badge");
  const [, , options] = calls.pop();

  // Click with no window open: the app root, never #pending or an approval.
  await dispatch("notificationclick", { notification: { ...options, close() {} } });
  assert.deepEqual(calls.splice(0), [["openWindow", "/"]]);

  // Click with an app window open: focus only, no inbox message.
  const events = [];
  clients.matchAll = async () => [{ url: origin + "/#requests", focus() { events.push("focus"); }, postMessage(m) { events.push(m); } }];
  await dispatch("notificationclick", { notification: { ...options, close() {} } });
  assert.deepEqual(events, ["focus"]);
  assert.deepEqual(calls, []);
}

test("connectivity push shows only neutral text, sets no badge and opens the app root", async () => {
  await checkConnectivity(source);
});

test("only the exact versioned connectivity kind takes the neutral branch", async () => {
  for (const payload of [{ kind: "connectivity" }, { v: 1, kind: "connectivity" }, { v: "2", kind: "connectivity" }, { v: 2, type: "connectivity" }]) {
    const { dispatch, calls } = worker();
    await dispatch("push", { data: { json: () => payload } });
    assert.equal(calls[0][1], "A request is waiting for your approval", JSON.stringify(payload));
  }
});

test("approval push and click are unchanged next to the connectivity branch", async () => {
  const { dispatch, calls, registration } = worker();
  const badges = [];
  registration.setAppBadge = (...args) => badges.push(args);
  await dispatch("push", { data: { json: () => ({ type: "approval-waiting", id: "opaque_123" }) } });
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["show", "A request is waiting for your approval", { data: { id: "opaque_123" }, tag: "opaque_123" }],
  ]);
  assert.deepEqual(badges, [[]]);
  const [, , options] = calls.pop();
  await dispatch("notificationclick", { notification: { ...options, close() {} } });
  assert.deepEqual(calls.pop(), ["openWindow", "/#approve=opaque_123"]);
});

test("break check: without the neutral early returns the connectivity test fails", async () => {
  const noPushReturn = source.replace(/\n[ \t]*return; \/\/ connectivity-early-return/, "");
  const noClickReturn = source.replace(/\n[ \t]*return; \/\/ connectivity-click-return/, "");
  assert.notEqual(noPushReturn, source);
  assert.notEqual(noClickReturn, source);
  await assert.rejects(checkConnectivity(noPushReturn), assert.AssertionError);
  await assert.rejects(checkConnectivity(noClickReturn), assert.AssertionError);
});

test("the worker exposes its version, which the cache name and the server ping require", async () => {
  const version = source.match(/const swVersion = "(v\d+)";/)?.[1];
  assert.ok(version);
  const { dispatch, calls } = worker();
  const replies = [];
  await dispatch("message", { data: { type: "SW_VERSION" }, ports: [{ postMessage: m => replies.push(m) }] });
  assert.deepEqual(JSON.parse(JSON.stringify(replies)), [{ swVersion: version }]);
  assert.deepEqual(calls, []);
  await dispatch("install");
  assert.deepEqual(calls[0], ["open", "pulsegate-root-shell-" + version]);
  const server = readFileSync(new URL("../worker/connectivity.mts", import.meta.url), "utf8");
  assert.match(server, new RegExp(`connectivitySwVersion = "${version}"`));
});

function withSubscription(env, keys = { p256dh: "device-key", auth: "device-auth" }) {
  const endpoint = "https://fcm.googleapis.com/fcm/send/device";
  env.registration.pushManager = { async getSubscription() { return { endpoint, toJSON: () => ({ endpoint, keys }) }; } };
  return { endpoint, keys };
}
const reportedVersion = source.match(/const swVersion = "(v\d+)";/)[1];

test("the worker reports its version with its push subscription when it activates, once", async () => {
  const env = worker();
  const { endpoint, keys } = withSubscription(env);
  await env.dispatch("activate");
  assert.deepEqual(env.state.posts, [{ url: origin + "/api/push/subscribe", credentials: "same-origin",
    body: { endpoint, keys, swVersion: reportedVersion } }]);
  // Navigations served by the same worker do not report again.
  env.calls.length = 0;
  assert.equal(await (await env.load("/")).text(), "live");
  assert.deepEqual(env.calls, [["fetch", origin + "/", "no-store"]]);
  assert.equal(env.state.posts.length, 1);
});

test("an already active worker reports on the first app navigation and never without a subscription", async () => {
  const env = worker();
  const { endpoint, keys } = withSubscription(env);
  assert.equal(await (await env.load("/")).text(), "live");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(env.state.posts.map(post => post.body), [{ endpoint, keys, swVersion: reportedVersion }]);
  await env.load("/index.html");
  await env.load("/app.js", "no-cors");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.state.posts.length, 1);

  for (const pushManager of [undefined, { async getSubscription() { return null; } }]) {
    const bare = worker();
    bare.registration.pushManager = pushManager;
    await bare.dispatch("activate");
    await bare.load("/");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(bare.state.posts, []);
  }
});

const settle = () => new Promise(resolve => setImmediate(resolve));

// Each case fails the first report, then checks that a later signed-in app navigation reports.
const retryCases = {
  async offline(env) {
    env.state.online = false;
    await env.dispatch("activate");
    await settle();
    env.state.online = true;
  },
  async "signed out (401)"(env) {
    env.state.postStatus = 401;
    await env.dispatch("activate");
    await env.load("/");
    await settle();
    env.state.postStatus = 200;
  },
  async "server error (500)"(env) {
    env.state.postStatus = 500;
    await env.dispatch("activate");
    await settle();
    env.state.postStatus = 200;
  },
  async "no subscription yet"(env) {
    const pushManager = env.registration.pushManager;
    env.registration.pushManager = { async getSubscription() { return null; } };
    await env.dispatch("activate");
    await env.load("/");
    await settle();
    assert.equal(env.state.posts.length, 0);
    env.registration.pushManager = pushManager;
  },
};

async function checkRetry(script, name) {
  const env = worker(script);
  const { endpoint, keys } = withSubscription(env);
  await retryCases[name](env);
  const failed = env.state.posts.length;
  // The next signed-in navigation reports, and once it has succeeded nothing reports again.
  await env.load("/");
  await settle();
  assert.equal(env.state.posts.length, failed + 1, name);
  assert.deepEqual(env.state.posts.at(-1).body, { endpoint, keys, swVersion: reportedVersion });
  await env.load("/");
  await env.load("/index.html");
  await settle();
  assert.equal(env.state.posts.length, failed + 1, name + ": no report after a success");
}

for (const name of Object.keys(retryCases)) {
  test(`a version report that fails (${name}) is retried on the next app navigation`, async () => {
    await checkRetry(source, name);
  });
}

test("concurrent navigations share one version report", async () => {
  const env = worker();
  withSubscription(env);
  await Promise.all([env.load("/"), env.load("/"), env.load("/index.html")]);
  await settle();
  assert.equal(env.state.posts.length, 1);
});

test("break check: latching on the first attempt breaks the retry", async () => {
  const latched = source.replace(/(if \(reported\) return Promise\.resolve\(\);)/, "$1\n  reported = true;");
  assert.notEqual(latched, source);
  for (const name of Object.keys(retryCases)) {
    await assert.rejects(checkRetry(latched, name), assert.AssertionError, name);
  }
});
