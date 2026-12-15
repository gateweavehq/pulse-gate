const { buildSync } = require("./esbuild.cjs");
buildSync({
  entryPoints: ["src/liveness.ts"], bundle: true, platform: "node", format: "esm", outfile: "live/steps.mjs",
});
