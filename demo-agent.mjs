import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { actionHash } from "./shared/action.mjs";

export function parseAction(argv) {
  let amount = "12.34";
  let recipient = "vendor@gateweave.com";
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === "--amount") amount = argv[i + 1];
    else if (argv[i] === "--to") recipient = argv[i + 1];
    else throw new Error("Expected --amount or --to");
  }
  if (!/^\d{1,5}(?:\.\d{1,2})?$/.test(amount)) throw new Error("Invalid euro amount");
  const [euros, cents = ""] = amount.split(".");
  const amountMinor = Number(euros) * 100 + Number(cents.padEnd(2, "0"));
  if (amountMinor < 1 || amountMinor > 1_000_000) throw new Error("Amount outside staging range");
  if (!recipient || recipient.length > 254 || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(recipient)) {
    throw new Error("Invalid recipient");
  }
  return { tool: "payments.send", args: { currency: "EUR", amountMinor, recipient } };
}

export async function simulate(action, post, wait = sleep, log = console.log) {
  const deadline = Date.now() + 300_000;
  const { id, digest, summary, approvalUrl } = await post("propose", action);
  if (await actionHash(action.tool, action.args) !== digest) throw new Error("Proposed action digest mismatch");
  log(summary);
  log(approvalUrl);
  while (Date.now() < deadline) {
    await wait(Math.min(2000, deadline - Date.now()));
    if (Date.now() >= deadline) break;
    const { status, token } = await post("status", { id });
    if (status === "pending") continue;
    if (status === "approved" && token) {
      log(`receipt received (${Buffer.byteLength(token)} bytes)`);
      if (await actionHash(action.tool, action.args) !== digest) throw new Error("Execution action changed");
      const result = await post("redeem", { id, token, tool: action.tool, args: action.args });
      if (result.simulated !== true) throw new Error("Simulation refused");
      log("Simulated payment redeemed.");
    } else if (status === "approved") throw new Error("Receipt already claimed");
    else log(status);
    return;
  }
  log("Proposal timed out.");
}

async function main() {
  if (process.argv[2] === "--staging") {
    const origin = new URL(process.env.PULSEGATE_STAGING_URL);
    const key = process.env.PULSEGATE_AGENT_KEY;
    if (!key || origin.href !== origin.origin + "/" || (origin.protocol !== "https:"
      && !(origin.protocol === "http:" && origin.hostname === "localhost" && origin.port))) {
      throw new Error("Set a valid staging origin and agent key");
    }
    const signal = AbortSignal.timeout(300_000);
    return simulate(parseAction(process.argv.slice(3)), async (route, body) => {
      const response = await fetch(origin.origin + "/staging/api/agent/" + route, {
        method: "POST", redirect: "error", signal, body: JSON.stringify(body),
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      });
      if (!response.ok) throw new Error(`Staging ${route} failed (HTTP ${response.status})`);
      return response.json();
    });
  }
  const action = {
    tool: "payments.send",
    args: { to: "vendor@gateweave.com", amount: 4900, currency: "EUR" },
  };

  console.log("Example proposal:", action);
  console.log("Action SHA-256:", await actionHash(action.tool, action.args));
  console.log("Run npm start to try the local mock approval screen.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
