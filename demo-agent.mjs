// Demo agent: proposes an irreversible action, PulseGate blocks until a live
// human approves. Run: PULSEGATE_URL=http://localhost:8787 node demo-agent.mjs
import { createHash } from "node:crypto";
const base = process.env.PULSEGATE_URL ?? "http://localhost:8787";
const action = { tool: "payments.send", args: { to: "vendor@example.com", amount: 4900, currency: "EUR" } };
const canonical = JSON.stringify(action, Object.keys(action).sort());
const actionHash = createHash("sha256").update(canonical).digest("hex");
console.log("Agent proposes:", action);
const ch = await (await fetch(`${base}/challenge`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actionHash, summary: "Send €4,900 to vendor@example.com" }) })).json();
console.log("PulseGate challenge:", ch.prompt, "expires", new Date(ch.expiresAt).toISOString());
console.log("Waiting for live human approval in companion app… (demo: auto-verify)");
const v = await (await fetch(`${base}/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challengeId: ch.challengeId, decision: "approved", signals: { pulseLock: true, challengeDone: true } }) })).json();
console.log("Decision:", v.decision, "token:", v.token?.slice(0, 40) + "…");
