// Bundles the liveness plan for the live-check Container. CI also builds without optional
// dependencies, where the native esbuild binary is missing, so this falls back to esbuild-wasm
// the same way scripts/bundle-companion.cjs does.
const path = require("node:path");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const esbuildRequire = createRequire(require.resolve("esbuild"));
const platformPackage = `@esbuild/${process.platform}-${process.arch}`;
const executable = process.platform === "win32" ? "esbuild.exe" : "bin/esbuild";
const downloaded = `./downloaded-${platformPackage.replace("/", "-")}-${path.basename(executable)}`;
function hasNativeEsbuild() {
  if (process.env.ESBUILD_BINARY_PATH && fs.existsSync(process.env.ESBUILD_BINARY_PATH)) return true;
  for (const candidate of [`${platformPackage}/${executable}`, downloaded]) {
    try {
      esbuildRequire.resolve(candidate);
      return true;
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
    }
  }
  return false;
}
const { buildSync } = require(hasNativeEsbuild() ? "esbuild" : "esbuild-wasm");
buildSync({
  entryPoints: ["src/liveness.ts"], bundle: true, platform: "node", format: "esm", outfile: "live/steps.mjs",
});
