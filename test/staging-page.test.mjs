import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

for (const decision of ["approve", "reject"]) {
  test(`linked page displays server details and completes ${decision} without redeeming`, async () => {
    const id = crypto.randomUUID();
    const nodes = new Map();
    const routes = [];
    let focused;
    let status = "pending";
    const node = key => {
      if (!nodes.has(key)) nodes.set(key, { focus() { focused = key; }, addEventListener(event, callback) { this[event] = callback; } });
      return nodes.get(key);
    };
    const context = {
      setInterval: () => 1, clearInterval() {},
      location: { hash: "#approve=" + id }, document: { getElementById: node },
      localStorage: { getItem: () => "registered" }, PublicKeyCredential: { parseRequestOptionsFromJSON: x => x },
      navigator: { credentials: { get: async () => ({ toJSON: () => ({}) }) } },
      async fetch(path, init) {
        const route = path.replace("/staging/api/", "");
        const body = JSON.parse(init.body);
        routes.push(route);
        if (route === "proposal") {
          assert.deepEqual(body, { id });
          return Response.json({ status, tool: "payments.send", summary: "Send €12.34 to vendor@gateweave.com (test only)",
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
    vm.runInNewContext(readFileSync(new URL("../staging/assets/staging/app.js", import.meta.url), "utf8"), context);
    const event = { preventDefault() {} };
    await node("access").submit(event);
    assert.match(node("summary").textContent, /€12.34/);
    assert.match(node("details").textContent, /payments.send[\s\S]*"amountMinor": 1234/);
    assert.equal(node("consequences").textContent, "€12.34 will be sent to vendor@gateweave.com. Test only — no money moves.");
    assert.match(node("expiry").textContent, /Expires in/);
    assert.equal(node("redeem").hidden, true);
    await node(decision).click(event);
    assert.deepEqual(routes, ["proposal", "approval/start", "approval/" + (decision === "approve" ? "finish" : "reject"), "proposal"]);
    assert.equal(focused, "status");
    assert.match(node("status").textContent, new RegExp(status, "i"));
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
    const routes = [];
    const stored = [];
    const credential = async () => ({ toJSON: () => ({}) });
    const PublicKeyCredential = { parseCreationOptionsFromJSON: x => x, parseRequestOptionsFromJSON: x => x };
    const context = {
      location: { hash: "" }, document: { getElementById: node }, window: { PublicKeyCredential }, PublicKeyCredential,
      navigator: { credentials: { create: credential, get: credential } },
      localStorage: { getItem() {}, setItem(...entry) { stored.push(entry); } },
      async fetch(path, init) {
        const route = path.replace("/staging/api/", "");
        routes.push(route);
        const body = JSON.parse(init.body);
        assert.equal(init.headers.authorization, "Bearer example");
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
    vm.runInNewContext(readFileSync(new URL("../staging/assets/staging/app.js", import.meta.url), "utf8"), context);
    node("access-key").value = "example";
    await node("access").submit(event);
    assert.equal(node("enrollment").hidden, false);
    await node("enroll").click(event);
    assert.equal(node("review").hidden, false);
    await node("approve").click(event);
    assert.equal(node("redeem").hidden, false);
    await node("redeem").click(event);
    assert.match(node("status").textContent, expired ? /expired/ : /ran in simulation/);
    assert.equal(node("redeem").hidden, true);
    assert.equal(node("again").hidden, false);
    assert.deepEqual(stored, [["pulsegate.staging.credential", "credential"]]);
    assert.deepEqual(routes, ["enroll/start", "enroll/finish", "approval/start", "approval/finish", "redeem"]);
  });
}
