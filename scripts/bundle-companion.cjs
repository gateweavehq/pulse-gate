// Electron's sandbox can require "electron", but cannot resolve npm modules.
const { buildSync } = require("esbuild-wasm");
const fs = require("node:fs");

let installed = true;
try {
  require.resolve("@smartspectra/node-sdk/package.json");
} catch {
  installed = false;
}
buildSync({
  stdin: { contents: [
    installed ? 'require("@smartspectra/node-sdk/preload");' : "",
    'require("./dist/preload.js");',
  ].join("\n"), resolveDir: process.cwd() },
  outfile: "dist/companion-preload.js", bundle: true, external: ["electron"],
});
if (installed) {
  buildSync({ entryPoints: ["dist/smartspectra.js"], bundle: true,
    outfile: "dist/real-signal.js", platform: "browser" });
} else {
  fs.writeFileSync("dist/real-signal.js", "// Optional SmartSpectra SDK omitted.\n");
}
