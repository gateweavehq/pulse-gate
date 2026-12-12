// Electron's sandbox can require "electron", but cannot resolve npm modules.
const path = require("node:path");
const { execFileSync } = require("node:child_process");
let esbuild = require("esbuild");
try {
  esbuild.formatMessagesSync([], { kind: "warning" });
} catch {
  esbuild = require("esbuild-wasm");
}
const { buildSync } = esbuild;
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

buildSync({
  entryPoints: ["src/ui/main.tsx"], outfile: "dist/ui.js", bundle: true,
  platform: "browser", jsx: "automatic", tsconfig: "tsconfig.json", minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
});
const cli = path.dirname(require.resolve("@tailwindcss/cli/package.json"));
execFileSync(process.execPath, ["--require", "./scripts/css-bindings.cjs",
  path.join(cli, "dist/index.mjs"), "-i", "src/styles/globals.css", "-o", "dist/ui.css", "--minify"], { stdio: "inherit" });
fs.copyFileSync(require.resolve("@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2"), "dist/dm-sans.woff2");
fs.copyFileSync(require.resolve("@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2"), "dist/instrument-serif.woff2");
for (const [family, pkg] of [["dm-sans", "@fontsource-variable/dm-sans"], ["instrument-serif", "@fontsource/instrument-serif"]]) {
  fs.copyFileSync(path.join(path.dirname(require.resolve(pkg + "/package.json")), "LICENSE"), `dist/${family}-LICENSE.txt`);
}
