import { setTimeout as sleep } from "node:timers/promises";
import { connectMcp } from "../llm-agent.mjs";

export async function run(action, args, reason) {
  const key = process.env.PULSEGATE_EXECUTOR_KEY;
  if (!key?.trim()) {
    console.error("Set PULSEGATE_EXECUTOR_KEY before running this example.");
    process.exitCode = 1;
    return;
  }
  let client;
  try {
    const url = new URL(process.env.PULSEGATE_MCP_URL || "https://pulse-staging.gateweave.com/mcp");
    client = await connectMcp(url, key, false);
    const signal = AbortSignal.timeout(300_000);
    const call = (name, args) => client.callTool({ name, arguments: args }, { signal });
    const proposed = await call("request_human_approval", { action, args, reason });
    if (proposed.isError || !proposed.structuredContent?.id) throw new Error();
    const { id } = proposed.structuredContent;
    console.log("Request", id);
    while (true) {
      const reply = await call("get_approval_status", { id });
      if (reply.isError || !reply.structuredContent) throw new Error();
      const { status, receipt } = reply.structuredContent;
      console.log("Status", status);
      if (status === "pending") {
        await sleep(3000, undefined, { signal });
        continue;
      }
      if (status !== "approved" || !receipt) return;
      const redeem = () => call("redeem_approved_action", { id, receipt });
      const first = await redeem();
      console.log("First redeem", first.isError ? "refused" : first.structuredContent);
      const second = await redeem();
      const refused = second.isError && second.content?.[0]?.text === "receipt_refused";
      console.log("Second redeem", refused ? "receipt_refused" : second.isError ? "failed" : second.structuredContent);
      if (first.isError || !refused) process.exitCode = 1;
      return;
    }
  } catch {
    console.error("The approval flow failed or timed out.");
    process.exitCode = 1;
  } finally {
    await client?.close();
  }
}
