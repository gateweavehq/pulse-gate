// The tool inputs of worker/staging-mcp.mts as they were on main at 9247ecc: the Zod reference for
// test/zod-parity.test.mjs. Do not change them; they are what the Valibot inputs must match.
import { z } from "zod";

export function toolInputs(actionNames) {
  const requirePresence = z.boolean().optional().describe("Require a SmartSpectra check and a passkey.");
  const requireHuman = z.boolean().optional().describe("Require a passkey decision even if an auto-approval rule matches.");
  const id = z.string().max(2048);
  return {
    requestPayment: z.strictObject({ amountMinor: z.number(), recipient: z.string(), requireHuman, requirePresence }),
    status: z.strictObject({ id, claim: z.boolean().optional() }),
    redeem: z.strictObject({ id, receipt: z.string().max(2048) }),
    requestHuman: z.strictObject({
      action: z.string().meta({ enum: actionNames }), args: z.record(z.string(), z.unknown()),
      reason: z.string().optional(), requireHuman, requirePresence,
    }),
  };
}
