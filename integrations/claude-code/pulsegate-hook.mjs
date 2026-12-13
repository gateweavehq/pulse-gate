#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

function decide(permissionDecision, permissionDecisionReason) {
  console.log(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason,
  } }));
}

const timeout = () => decide("deny", "PulseGate approval timed out. Ask the user.");
const unavailable = () => decide("ask", "PulseGate was unreachable. Review the command in Claude Code.");

async function main() {
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
  const { tool_name, tool_input, cwd } = JSON.parse(input);
  if (tool_name !== "Bash") return;
  const { command } = tool_input;
  if (typeof command !== "string") return unavailable();
  const { isRisky } = await import("./patterns.mjs");
  const env = process.env;
  if (!isRisky(command)) {
    if (!env.PULSEGATE_HOOK_PATTERNS) return;
    const lines = await readFile(env.PULSEGATE_HOOK_PATTERNS, "utf8");
    if (!lines.split(/\r?\n/).some(line => line.trim() && new RegExp(line, "i").test(command))) return;
  }

  const key = env.PULSEGATE_EXECUTOR_KEY;
  if (!key) return unavailable();
  const base = env.PULSEGATE_URL || "https://pulse-staging.gateweave.com";
  const wait = Number(env.PULSEGATE_HOOK_WAIT_S ?? 240);
  if (!Number.isFinite(wait) || wait < 0) return unavailable();
  const deadline = Date.now() + Math.min(wait, 540) * 1000;
  async function post(route, body) {
    const response = await fetch(new URL("/api/agent/" + route, base), {
      method: "POST", redirect: "manual",
      signal: AbortSignal.timeout(Math.max(1, Math.min(15000, deadline - Date.now()))),
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("Request failed");
    return response.json();
  }

  const action = { tool: "shell.command", args: { command, cwd, agent: "claude-code" } };
  try {
    const { id } = await post("propose", { ...action, reason: "Claude Code wants to run a risky command" });
    if (typeof id !== "string" || !id) return unavailable();
    console.error("Waiting for PulseGate approval on your phone…");
    while (Date.now() < deadline) {
      const { status, token } = await post("status", { id });
      if (status === "rejected") return decide("deny", "Rejected in PulseGate. Do not retry this command; ask the user.");
      if (status === "expired") return decide("deny", "PulseGate approval expired. Ask the user.");
      if (status === "approved" && typeof token === "string" && token) {
        const result = await post("redeem", { id, token, ...action });
        if (Date.now() >= deadline) return timeout();
        if (result.simulated !== true || result.executed !== "simulated" || result.action !== action.tool) return unavailable();
        return decide("allow", "Approved on your phone with PulseGate");
      }
      if (status !== "pending") return unavailable();
      await sleep(Math.min(2000, deadline - Date.now()));
    }
    return timeout();
  } catch {
    return Date.now() >= deadline ? timeout() : unavailable();
  }
}

main().catch(unavailable);
