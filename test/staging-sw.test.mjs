import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const origin = "https://example.org";
const source = readFileSync(new URL("../staging/assets/staging/sw.js", import.meta.url), "utf8");

function worker() {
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
    async keys() { return ["pulsegate-staging-shell-v0", "another-app", "pulsegate-staging-shell-v1"]; },
    async delete(name) { calls.push(["delete", name]); },
  };
  const self = {
    location: { origin },
    addEventListener(type, handler) { listeners[type] = handler; },
    registration: { async showNotification(...args) { calls.push(["show", ...args]); } },
    clients: {
      async openWindow(url) { calls.push(["openWindow", url]); },
      async claim() { calls.push(["claim"]); },
    },
  };
  const state = { online: true };
  async function fetch(request, options) {
    calls.push(["fetch", request.url, options?.cache]);
    if (!state.online) throw new TypeError("offline");
    return new Response("live");
  }
  vm.runInNewContext(source, { self, caches, fetch, URL, Request, Response });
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
  return { dispatch, load, calls, contents, state };
}

test("install caches only static shell files and activation removes only old shell versions", async () => {
  const { dispatch, contents, calls } = worker();
  await dispatch("install");
  assert.deepEqual([...contents.keys()].sort(), [
    "/staging/", "/staging/app.js", "/styles.css", "/logo-light.svg", "/fonts/dm-sans.woff2",
    "/fonts/fraunces.woff2", "/staging/icon-192.png", "/staging/icon-512.png", "/staging/icon-maskable.png",
  ].sort());
  await dispatch("activate");
  assert.deepEqual(calls.slice(1), [["delete", "pulsegate-staging-shell-v0"], ["claim"]]);
});

test("API, agents, query and fragment requests use only the network", async () => {
  const { load, calls, state } = worker();
  for (const path of ["/staging/api/proposal", "/staging/agents/abc", "/staging/?id=123", "/staging/#approve=abcdefgh",
    "/staging/app.js?x", "/styles.css#x"]) {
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
  assert.equal(await (await load("/staging/")).text(), "live");
  assert.deepEqual(calls.splice(0), [["fetch", origin + "/staging/", "no-store"]]);
  state.online = false;
  assert.match(await (await load("/staging/")).text(), /data-offline/);
  assert.deepEqual(calls.map(([action]) => action), ["fetch", "open", "match"]);
  assert.ok(await load("/styles.css", "cors"));
});

test("push shows only the generic approval notification", async () => {
  const { dispatch, calls } = worker();
  await dispatch("push", { data: { json: () => ({ type: "approval-waiting", id: "opaque_123", body: "private" }) } });
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["show", "A request is waiting for your approval", { data: { id: "opaque_123" } }],
  ]);
});

test("notification clicks validate opaque ids before opening an approval", async () => {
  const { dispatch, calls } = worker();
  for (const id of ["opaque_123-A", "../x", "<script>", null, "a".repeat(65)]) {
    await dispatch("notificationclick", { notification: { close() {}, data: { id } } });
    assert.deepEqual(calls.pop(), ["openWindow", id === "opaque_123-A" ? "/staging/#approve=opaque_123-A" : "/staging/"]);
  }
});

test("static shell files come from the network while online and from the cache only offline", async () => {
  const { dispatch, calls, state, load } = worker();
  await dispatch("install");
  calls.length = 0;
  assert.equal(await (await load("/staging/app.js", "no-cors")).text(), "live");
  assert.deepEqual(calls.splice(0), [["fetch", origin + "/staging/app.js", "no-cache"]]);
  state.online = false;
  assert.equal(await (await load("/staging/app.js", "no-cors")).text(), '<html lang="en">');
  assert.deepEqual(calls.map(([action]) => action), ["fetch", "open", "match"]);
});

test("empty push shows the generic notice and opens staging", async () => {
  const { dispatch, calls } = worker();
  await dispatch("push", { data: null });
  const [[action, title, options]] = calls;
  assert.equal(action, "show");
  assert.equal(title, "A request is waiting for your approval");
  assert.deepEqual(JSON.parse(JSON.stringify(options)), { data: { id: null } });
  await dispatch("notificationclick", { notification: { ...options, close() {} } });
  assert.deepEqual(calls[1], ["openWindow", "/staging/"]);
});
