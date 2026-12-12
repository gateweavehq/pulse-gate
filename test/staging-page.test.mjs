import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

for (const decision of ["approve", "reject"]) {
  test(`linked page displays server details and completes ${decision} without redeeming`, async () => {
    const id = crypto.randomUUID();
    const nodes = new Map();
    const routes = [];
    let status = "pending";
    const node = key => {
      if (!nodes.has(key)) nodes.set(key, { addEventListener(event, callback) { this[event] = callback; } });
      return nodes.get(key);
    };
    const context = {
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
    await node("begin").click();
    assert.match(node("summary").textContent, /€12.34/);
    assert.match(node("details").textContent, /payments.send[\s\S]*"amountMinor": 1234/);
    assert.equal(node("redeem").hidden, true);
    await node(decision).click();
    assert.deepEqual(routes, ["proposal", "approval/start", "approval/" + (decision === "approve" ? "finish" : "reject"), "proposal"]);
    assert.match(node("status").textContent, new RegExp(status));
  });
}
