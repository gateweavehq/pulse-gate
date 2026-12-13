import { run } from "./lib.mjs";

await run("email.send", { to: "subscribers@atelier.example", subject: "December newsletter", recipientsCount: 12480 },
  "Send the December product update to opted-in subscribers.");
