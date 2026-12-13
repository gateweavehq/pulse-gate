import { run } from "./lib.mjs";

await run("payments.refund", { currency: "EUR", amountMinor: 12900, chargeId: "ch_DEMO104892" },
  "Refund the duplicate subscription charge reported by support.");
