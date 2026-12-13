import { run } from "./lib.mjs";

await run("data.delete", { resource: "files", count: 3200, environment: "production" },
  "Remove expired exports under the 90-day retention policy.");
