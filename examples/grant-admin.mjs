import { run } from "./lib.mjs";

await run("access.grant", { user: "oncall@atelier.example", role: "admin" },
  "Grant the incident lead admin access for recovery.");
