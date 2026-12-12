const assert = require("node:assert/strict");
const test = require("node:test");
const worker = require("../dist/worker/index.js").default;

for (const [pathname, method] of [
  ["/challenge", "POST"],
  ["/verify", "POST"],
  ["/redeem", "POST"],
  ["/.well-known/jwks.json", "GET"],
]) {
  test(`${method} ${pathname} is unavailable in the draft Worker`, async () => {
    const request = new Request(`https://pulse.test${pathname}`, { method });
    const response = await worker.fetch(request);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "approval_unavailable" });
  });
}

test("unrelated routes return not found", async () => {
  const response = await worker.fetch(new Request("https://pulse.test/unrelated"));
  assert.equal(response.status, 404);
});
