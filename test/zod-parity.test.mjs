// The Valibot schemas must answer as the Zod 4.6.7 schemas they replaced (AGT-391). Seeded random
// inputs go through both: the catalog's details, the presence schemas' outputs (hashed and stored),
// and each MCP tool's input, as the SDK words its problems for the agent, and its JSON Schema byte
// for byte. The old schemas are kept in test/zod-reference. PARITY_CASES=40000 runs more.
import assert from "node:assert/strict";
import test from "node:test";
import * as oldActions from "./zod-reference/actions.mjs";
import * as oldPresence from "./zod-reference/presence.mjs";
import { toolInputs as oldToolInputs } from "./zod-reference/staging-mcp.mjs";

const { validateAction, actionNames } = await import("../dist/worker/actions.mjs");
const { presenceSchemas } = await import("../dist/worker/presence.mjs");
const { toolInputs } = await import("../dist/worker/staging-mcp.mjs");
const { timing, sideOf } = await import("../dist/src/presencePlan.js");

const CASES = Number(process.env.PARITY_CASES ?? 4000);

function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, list) => list[Math.floor(r() * list.length)];
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));

// Values that tell types, lengths and odd keys apart. `__proto__` comes as JSON gives it: an own key.
const odd = [undefined, null, true, false, 0, 1, -1, 1.5, 2 ** 53, -(2 ** 53), Number.NaN, Infinity, -Infinity,
  "", "x", [], [1], {}, { a: 1 }, new Date(0)];
const unknownKeys = ["extra", "constructor", "toString", "prototype", "__proto__", 'a"b', "a\\b", "tab\there", "ü", ""];
function withKey(object, key, value) {
  if (key === "__proto__") return Object.assign(JSON.parse(`{"__proto__": ${JSON.stringify(value ?? 1)}}`), object);
  return { ...object, [key]: value };
}
const emoji = "😀";
function text(r, around) {
  const n = Math.max(0, around + int(r, -2, 2));
  switch (int(r, 0, 5)) {
    case 0: return "a".repeat(n);
    case 1: return emoji.repeat(n);
    case 2: return "a".repeat(Math.max(0, n - 1)) + "\uD800";
    case 3: return "ab\ncd\tef";
    case 4: return "x\u0007y";
    default: return "a\u202Eb";
  }
}

// Change a valid object in one or a few places, or replace it.
function mutate(r, base, fieldValues) {
  if (r() < 0.06) return pick(r, odd);
  if (r() < 0.04) return [base];
  let out = { ...base };
  const times = int(r, 0, 3);
  for (let i = 0; i < times; i++) {
    const keys = Object.keys(fieldValues);
    const key = pick(r, keys);
    const roll = r();
    if (roll < 0.15) delete out[key];
    else if (roll < 0.35) out[key] = pick(r, odd);
    else if (roll < 0.8) out[key] = fieldValues[key](r);
    else out = withKey(out, pick(r, unknownKeys), pick(r, ["v", 1, null]));
  }
  return out;
}

test("the action catalog gives Zod's details", () => {
  const r = random(1);
  const email = r => pick(r, ["vendor@example.com", "a.b+c@x-y.io", "x@y", "a@b.c", "VENDOR@EXAMPLE.COM", "a b@c.de", "a".repeat(242) + "@example.com", "a".repeat(243) + "@example.com", 5]);
  const amount = r => pick(r, [1, 100, 999_999, 1_000_000, 1_000_001, 0, -1, 1.5, 2 ** 53, "1", Infinity]);
  const tools = {
    "shell.command": [{ command: "pwd", cwd: "/tmp", agent: "claude-code" }, {
      command: r => pick(r, ["npm publish", "", "ls\n-la", text(r, 2000), text(r, 1)]),
      cwd: r => pick(r, ["/tmp", "", "C:\\x", text(r, 300), "a\u200Bb"]),
      agent: r => pick(r, ["claude-code", "codex", ""]),
    }],
    "payments.send": [{ amountMinor: 100, currency: "EUR", recipient: "vendor@example.com" }, {
      amountMinor: amount, currency: r => pick(r, ["EUR", "USD", "eur"]), recipient: email,
    }],
    "payments.refund": [{ amountMinor: 100, currency: "EUR", chargeId: "ch_abc123" }, {
      amountMinor: amount, currency: r => pick(r, ["EUR", "USD"]),
      chargeId: r => pick(r, ["ch_abc123", "ch_abc", "ch_" + "a".repeat(40), "ch_" + "a".repeat(41), "cx_abcdef"]),
    }],
    "email.send": [{ to: "a@b.co", subject: "Hello", recipientsCount: 1 }, {
      to: email, subject: r => pick(r, ["Hello", "", text(r, 120), "line\nbreak", "\uD83D"]),
      recipientsCount: r => pick(r, [1, 2, 100_000, 100_001, 0, 2.5]),
    }],
    "data.delete": [{ resource: "orders", count: 1, environment: "staging" }, {
      resource: r => pick(r, ["customers", "orders", "invoices", "files", "users"]),
      count: r => pick(r, [1, 10_000_000, 10_000_001, 0]), environment: r => pick(r, ["staging", "production", "prod"]),
    }],
    "deploy.production": [{ service: "web", version: "v1" }, {
      service: r => pick(r, ["web", "Web", "a".repeat(40), "a".repeat(41), "web_1"]),
      version: r => pick(r, ["v1", "1.2.3-rc_1", "", "a".repeat(41), "v 1"]),
    }],
    "access.grant": [{ user: "user@example.com", role: "admin" }, {
      user: email, role: r => pick(r, ["viewer", "editor", "admin", "owner"]),
    }],
  };
  let failures = 0;
  for (let i = 0; i < CASES; i++) {
    const tool = r() < 0.03 ? pick(r, ["shell", "", 5, "toString"]) : pick(r, Object.keys(tools));
    const [base, fields] = Object.hasOwn(tools, tool) ? tools[tool] : tools["payments.send"];
    const args = mutate(r, base, fields);
    const want = oldActions.validateAction(tool, args);
    const got = validateAction(tool, args);
    assert.deepEqual(got, want, `case ${i}: ${String(tool)} ${JSON.stringify(args)}`);
    if (want.view === null) failures++;
  }
  // Both kinds must be well represented, or the test proves little.
  assert.ok(failures > CASES / 4 && failures < CASES * 0.9, `refused ${failures} of ${CASES}`);
  assert.deepEqual(actionNames, Object.keys({ "shell.command": 0, "payments.send": 0, "payments.refund": 0, "email.send": 0, "data.delete": 0, "deploy.production": 0, "access.grant": 0 }));
});

const actions = ["close-eyes", "turn-left", "turn-right"];
function step(r) {
  const action = r() < 0.03 ? pick(r, ["smile", null]) : pick(r, actions);
  const t = actions.includes(action) ? timing(action) : timing("turn-left");
  const out = {
    action,
    side: r() < 0.05 ? pick(r, ["left", "right", null, "up"]) : actions.includes(action) ? sideOf(action) : null,
    // Mostly inside the window, sometimes just past either end of it.
    cueDelayMs: r() < 0.03 ? pick(r, odd) : r() < 0.92 ? int(r, t.minDelay, t.maxDelay) : pick(r, [t.minDelay - 1, t.maxDelay + 1]),
    reactionMs: r() < 0.03 ? pick(r, odd) : r() < 0.92 ? int(r, t.minReaction - 20, t.maxReaction + 20) : pick(r, [t.minReaction - 21, t.maxReaction + 21]),
  };
  if (r() < 0.04) return withKey(out, pick(r, unknownKeys), 1);
  if (r() < 0.03) delete out[pick(r, Object.keys(out))];
  return out;
}
const steps = (r, n) => Array.from({ length: n }, () => step(r));
function presenceResult(r) {
  const attention = r() < 0.9 ? pick(r, ["ok", "ok", "low"]) : pick(r, ["", "none", 1]);
  const out = {
    method: r() < 0.95 ? "smartspectra" : pick(r, ["smartspectra-server", "other"]),
    liveSignal: r() < 0.85 ? true : pick(r, [false, "true", 1]),
    challenge: steps(r, r() < 0.8 ? 3 : int(r, 0, 4)),
    completedAt: r() < 0.7 ? Date.now() : pick(r, [1, 0, -1, 1.5, 2 ** 53, Number.MAX_SAFE_INTEGER, "1"]),
    attention,
  };
  if (r() < 0.04) return withKey(out, pick(r, unknownKeys), 1);
  if (r() < 0.03) delete out[pick(r, Object.keys(out))];
  return out;
}

function compareParse(label, oldSchema, newSchema, input) {
  const want = oldSchema.safeParse(input);
  const got = newSchema["~standard"].validate(input);
  assert.equal(!got.issues, want.success, `${label}: pass or fail of ${JSON.stringify(input)}`);
  if (want.success) assert.deepEqual(got.value, want.data, `${label}: output of ${JSON.stringify(input)}`);
  return want.success;
}

test("the presence submission passes and gives what Zod gave", () => {
  const r = random(2);
  const uuids = ["3fa85f64-5717-4562-b3fc-2c963f66afa6", "3FA85F64-5717-4562-B3FC-2C963F66AFA6", "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff", "3fa85f64-5717-9562-b3fc-2c963f66afa6", "3fa85f64-5717-4562-c3fc-2c963f66afa6", "x", 5];
  let passed = 0;
  for (let i = 0; i < CASES; i++) {
    let input = { id: r() < 0.95 ? "prop_1" : pick(r, [5, null]), nonce: pick(r, uuids), result: presenceResult(r) };
    if (r() < 0.03) input = withKey(input, pick(r, unknownKeys), 1);
    if (r() < 0.02) input = pick(r, odd);
    if (compareParse(`case ${i}`, oldPresence.submission, presenceSchemas.submission, input)) passed++;
  }
  assert.ok(passed > CASES / 20, `passed ${passed} of ${CASES}`);
});

test("a stored presence result reads back as Zod read it", () => {
  const r = random(3);
  let passed = 0;
  for (let i = 0; i < CASES; i++) {
    let input;
    if (r() < 0.5) {
      input = presenceResult(r);
      if (r() < 0.4) input.plan = pick(r, ["turns", "turns", "all", undefined]);
    } else {
      const turns = () => ({ action: pick(r, ["turn-left", "turn-right", "turn-right", "close-eyes", "up"]) });
      input = {
        method: r() < 0.9 ? "smartspectra-server" : "smartspectra", liveSignal: r() < 0.9 ? true : false,
        attention: r() < 0.9 ? "ok" : "low", completedAt: pick(r, [Date.now(), 0, -5, 1.5, 2 ** 53]),
        challenge: r() < 0.1 ? pick(r, odd) : Array.from({ length: pick(r, [1, 1, 3, 3, 2, 4, 0]) }, () => r() < 0.05 ? withKey(turns(), "extra", 1) : turns()),
      };
      if (r() < 0.04) input = withKey(input, pick(r, unknownKeys), 1);
    }
    if (compareParse(`case ${i}`, oldPresence.storedPass, presenceSchemas.storedPass, input)) passed++;
  }
  assert.ok(passed > CASES / 10, `passed ${passed} of ${CASES}`);
});

// The SDK's words for a refused tool input (`formatIssue` in @modelcontextprotocol/server).
const sdkWords = issues => issues.map(issue => issue.path?.length
  ? `${issue.path.map(p => String(typeof p === "object" ? p.key : p)).join(".")}: ${issue.message}` : issue.message).join(", ");

test("each MCP tool lists the same JSON Schema and refuses with the same words", async () => {
  const before = oldToolInputs(actionNames);
  const r = random(4);
  const flag = r => pick(r, [true, false, "true", 1, null]);
  const long = r => pick(r, ["id", "", text(r, 2048), Array(int(r, 2047, 2049)).fill(0), { length: 3000 }, 5, null]);
  const fields = {
    requestPayment: [{ amountMinor: 100, recipient: "a@b.co" }, {
      amountMinor: r => pick(r, [100, 1.5, "100", null, -1]), recipient: r => pick(r, ["a@b.co", 5, "", [1]]),
      requireHuman: flag, requirePresence: flag,
    }],
    status: [{ id: "prop_1" }, { id: long, claim: flag }],
    redeem: [{ id: "prop_1", receipt: "r" }, { id: long, receipt: long }],
    requestHuman: [{ action: "payments.send", args: { amountMinor: 1 } }, {
      action: r => pick(r, ["payments.send", "nope", 5, null]),
      args: r => pick(r, [{}, { a: 1 }, [], null, "x", JSON.parse('{"__proto__": {"x": 1}, "constructor": 2, "prototype": 3, "b": 4}')]),
      reason: r => pick(r, ["because", "", 5]), requireHuman: flag, requirePresence: flag,
    }],
  };
  for (const name of Object.keys(fields)) {
    const options = { target: "draft-2020-12" };
    assert.equal(JSON.stringify(toolInputs[name]["~standard"].jsonSchema.input(options)),
      JSON.stringify(before[name]["~standard"].jsonSchema.input(options)), `${name}: JSON Schema`);
    let refused = 0;
    for (let i = 0; i < CASES; i++) {
      const [base, values] = fields[name];
      const input = mutate(r, base, values);
      const want = await before[name]["~standard"].validate(input);
      const got = await toolInputs[name]["~standard"].validate(input);
      const label = `${name} case ${i}: ${JSON.stringify(input)}`;
      assert.equal(got.issues ? sdkWords(got.issues) : null, want.issues ? sdkWords(want.issues) : null, label);
      if (!want.issues) assert.deepEqual(got.value, want.value, label);
      else refused++;
    }
    assert.ok(refused > CASES / 4 && refused < CASES * 0.95, `${name}: refused ${refused} of ${CASES}`);
  }
});
