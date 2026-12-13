import { run } from "./lib.mjs";

await run("payments.send", { currency: "EUR", amountMinor: 490000, recipient: "billing@atelier.example" },
  "Pay invoice AT-108 for the November design work.");
