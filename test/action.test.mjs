import assert from "node:assert/strict";
import test from "node:test";
import { actionHash } from "../shared/action.mjs";

test("action hash matches the canonical UTF-8 vector in any object key order", async () => {
  const expected = "3666fec71bdb03e89d5cd7cbf2e093e3451ddd47a49948e8616ecce775cc8ec6";
  const notes = ["\u00e9", "\u{1f600}", null];
  const first = { recipient: "vendor@example.com", details: { "2": false, notes, "10": true }, amount: 490000 };
  const reordered = { amount: 490000, recipient: "vendor@example.com", details: { notes, "10": true, "2": false } };
  assert.equal(await actionHash("payments.send", first), expected);
  assert.equal(await actionHash("payments.send", reordered), expected);
});

test("tool, nested argument values and array order contribute to the digest", async () => {
  const args = { payment: { amount: 490000, recipients: ["first", "second"] } };
  const expected = await actionHash("payments.send", args);
  assert.notEqual(await actionHash("payments.preview", args), expected);
  assert.notEqual(await actionHash("payments.send", { payment: { ...args.payment, amount: 490001 } }), expected);
  assert.notEqual(await actionHash("payments.send", { payment: { ...args.payment, recipients: ["second", "first"] } }), expected);
});

test("values outside the JSON action contract are rejected", async () => {
  const cyclic = {};
  cyclic.loop = cyclic;
  const accessor = { get amount() { assert.fail("Getter must not run"); } };
  for (const args of [
    [], { amount: undefined }, { amount: Infinity }, { amount: 1n },
    { date: new Date(0) }, { notes: new Array(1) }, { memo: "\uD800" }, cyclic, accessor,
  ]) {
    await assert.rejects(actionHash("payments.send", args), TypeError);
  }
  await assert.rejects(actionHash(" ", {}), TypeError);
});
