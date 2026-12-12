// npm --omit=optional removes the native binaries. Use the same CLI with
// portable bindings in that case. Oxide discovers its WASI binding itself.
const { registerHooks } = require("node:module");
const replacements = new Map();
for (const name of ["lightningcss", "@parcel/watcher"]) {
  try { require(name); }
  catch { replacements.set(name, name + "-wasm"); }
}
if (replacements.size) registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(replacements.get(specifier) ?? specifier, context);
  },
});
