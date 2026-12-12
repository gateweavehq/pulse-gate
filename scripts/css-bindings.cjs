// Let each package locate its own platform binary. Some loaders catch dlopen
// errors internally and try WASM even when a native binary was installed.
const { registerHooks } = require("node:module");
const replacements = new Map();
delete process.env.NAPI_RS_FORCE_WASI;
for (const name of ["@tailwindcss/oxide", "lightningcss", "@parcel/watcher"]) {
  let nativePath;
  const probe = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (nativePath && name === "@tailwindcss/oxide" && /wasi/.test(specifier)) {
        throw new Error(`Could not load native Tailwind binding ${nativePath}`);
      }
      const result = nextResolve(specifier, context);
      if (result.url.endsWith(".node")) nativePath = result.url;
      return result;
    },
  });
  try {
    require(name);
  } catch (error) {
    const missing = error.code === "MODULE_NOT_FOUND" || error.message.startsWith("No prebuild or local build of @parcel/watcher found");
    if (nativePath || !missing || name === "@tailwindcss/oxide") throw error;
    replacements.set(name, name + "-wasm");
  } finally {
    probe.deregister();
  }
}
if (replacements.size) registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(replacements.get(specifier) ?? specifier, context);
  },
});
