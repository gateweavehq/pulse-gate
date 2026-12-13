import { run } from "./lib.mjs";

await run("deploy.production", { service: "checkout-api", version: "v2.14.3" },
  "Release the checkout timeout fix after staging verification.");
