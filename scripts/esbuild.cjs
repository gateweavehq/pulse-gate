// CI can omit optional platform binaries. Prefer native builds where available.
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
module.exports = require(hasNativeEsbuild() ? "esbuild" : "esbuild-wasm");
