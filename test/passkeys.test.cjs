const assert = require("node:assert/strict");
const test = require("node:test");
// Public data from an isolated Chromium virtual authenticator at https://pulse.test.
const fixture = require("./fixtures/passkey.json");
const { verifyApprovalPasskey } = require("../dist/worker/passkeys.js");

const credential = {
  ...fixture.credential,
  publicKey: Buffer.from(fixture.credential.publicKey, "base64url"),
};
const { response, challenge } = fixture.withVerification;
const context = {
  challenge,
  origin: fixture.origin,
  rpID: fixture.rpID,
  userHandle: fixture.userHandle,
  credential,
};

test("a signed Chromium assertion verifies with user verification", async () => {
  const result = await verifyApprovalPasskey(response, context);
  assert.ok(result?.newCounter > credential.counter);
});

test("passkey assertion binds the server challenge, origin, relying party and user", async () => {
  for (const change of [
    { challenge: fixture.withoutVerification.challenge },
    { origin: "https://different.test" },
    { rpID: "different.test" },
    { userHandle: "another-user" },
    { credential: { ...credential, id: "another-credential" } },
  ]) {
    assert.equal(await verifyApprovalPasskey(response, { ...context, ...change }), null);
  }
});

test("a signed Chromium assertion without user verification is refused", async () => {
  const { challenge, response } = fixture.withoutVerification;
  assert.equal(await verifyApprovalPasskey(response, { ...context, challenge }), null);
});

test("a stale positive counter or altered signature fails verification", async () => {
  const valid = await verifyApprovalPasskey(response, context);
  assert.ok(valid);
  assert.equal(await verifyApprovalPasskey(response, {
    ...context, credential: { ...credential, counter: valid.newCounter },
  }), null);

  const signature = Buffer.from(response.response.signature, "base64url");
  signature[signature.length - 1] ^= 1;
  assert.equal(await verifyApprovalPasskey({
    ...response,
    response: { ...response.response, signature: signature.toString("base64url") },
  }, context), null);
});

test("malformed assertions fail closed", async () => {
  assert.equal(await verifyApprovalPasskey({
    ...response,
    response: { ...response.response, signature: "" },
  }, context), null);
  assert.equal(await verifyApprovalPasskey({}, context), null);
});
