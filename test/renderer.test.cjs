const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { runInContext, createContext } = require("node:vm");

test("desktop renderer starts without Node globals", async () => {
  const root = new URL("../", pathToFileURL(__filename));
  const page = readFileSync(new URL("index.html", root), "utf8");
  const mode = {};
  const controls = [];
  const button = { addEventListener: (event) => controls.push(event) };
  const canvas = {
    width: 160, height: 80,
    getContext: () => ({ clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} }),
  };
  const elements = { mode, real: {}, wave: canvas, start: button, approve: button, reject: button };
  const context = createContext({
    document: { getElementById: (id) => elements[id] },
    window: { pulsegate: { config: async () => ({ realAvailable: false }) }, addEventListener() {} },
  });

  for (const [, source] of page.matchAll(/<script src="([^"]+)"><\/script>/g)) {
    const script = readFileSync(new URL(source, root), "utf8");
    runInContext(script, context, { filename: source, timeout: 1_000 });
  }

  await Promise.resolve();
  assert.equal(mode.textContent, "Mock · real measurement unavailable");
  assert.deepEqual(controls, ["click", "click", "click"]);
});
