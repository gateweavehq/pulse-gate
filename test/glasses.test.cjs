const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { GlassesWindow, bridgePatch, edgeEnergy } = require("../dist/glasses");
const { eyeRatios } = require("../dist/liveness");
const { App, GlassesHint } = require("../dist/ui/App");
const { Controller } = require("../dist/ui/controller");
const { mesh } = require("./eye-frames.cjs");

function patch(w, h, contrast = 120) {
  const data = new Uint8ClampedArray(w * h * 4).fill(190);
  const start = 4 * w * Math.floor(h / 2);
  data.fill(190 - contrast, start, start + 8 * w);
  return data;
}

test("bridge crop matches normalized and pixel meshes and rejects invalid input", () => {
  const landmarks = mesh();
  const rect = bridgePatch({ landmarks }, 640, 480);
  assert.deepEqual(rect, { x: 295, y: 166, w: 50, h: 43 });
  assert.deepEqual(bridgePatch({ landmarks: landmarks.map(([x, y]) => [x / 640, y / 480]) }, 640, 480), rect);
  assert.equal(bridgePatch({ landmarks, invalidMesh: true }, 640, 480), undefined);
  assert.equal(bridgePatch({ landmarks: mesh(1, 1, 0) }, 640, 480), undefined);
});

test("offline RGB crops match preview energy and reject vertical edges", () => {
  const rgb = new Uint8Array(60 * 43 * 3);
  const rgba = patch(50, 43);
  for (let i = 0; i < 50 * 43; i++) {
    const start = (Math.floor(i / 50) * 60 + (i % 50)) * 3;
    rgb.set(rgba.subarray(i * 4, i * 4 + 3), start);
  }
  assert.equal(edgeEnergy(rgb, 50, 43, 3, 60), edgeEnergy(rgba, 50, 43));
  for (let row = 0; row < 43; row++) rgb.fill(0, row * 180, row * 180 + 75);
  for (let row = 0; row < 43; row++) rgb.fill(255, row * 180 + 75, row * 180 + 150);
  assert.equal(edgeEnergy(rgb, 50, 43, 3, 60), 0);
});

test("a sustained band suffices, noise needs a supporting edge in the same window", () => {
  function score(contrast, noise = 0, n = 20) {
    const window = new GlassesWindow();
    for (let i = 0; i < n; i++) {
      const pair = eyeRatios({ landmarks: mesh(1 + (i % 2 ? noise : -noise)) });
      window.observe(pair, edgeEnergy(patch(50, 43, contrast), 50, 43));
    }
    return window.scores();
  }
  assert.equal(score(120).likelyGlasses, true);
  assert.equal(score(120, 0, 1).likelyGlasses, false);
  assert.equal(score(0).likelyGlasses, false);
  assert.equal(score(0, 0.25).likelyGlasses, false);
  assert.equal(score(32).likelyGlasses, false);
  const noisy = score(32, 0.2);
  assert.ok(Math.abs(noisy.left - 0.2) < 1e-6 && Math.abs(noisy.right - 0.2) < 1e-6);
  assert.equal(noisy.likelyGlasses, true);
});

function replaceGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

async function calibrate(t, { enabled = false, issued = false, broken = false } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const writes = [],
    calls = [],
    draws = [];
  replaceGlobal(t, "localStorage", {
    getItem: (key) => (key === "turnsOnly" ? String(enabled) : null),
    setItem: (...args) => writes.push(args),
  });
  replaceGlobal(
    t,
    "OffscreenCanvas",
    class {
      getContext() {
        if (broken) throw Error();
        return {
          canvas: this,
          drawImage: (_video, ...args) => draws.push(args),
          getImageData: (_x, _y, w, h) => ({ data: patch(w, h) }),
        };
      }
    },
  );
  let emit;
  const ui = new Controller({
    mock: { stop() {} },
    rng: () => 0,
    real: () => ({
      start(fn) {
        emit = fn;
      },
      stop() {},
    }),
    presence: {
      async startPresence(...args) {
        calls.push(args);
        return { nonce: "nonce", plan: ["close-eyes", "turn-left", "turn-right"] };
      },
      async finishPresence(...args) {
        calls.push(args);
        return { expiresAt: Date.now() + 45000 };
      },
    },
  });
  t.after(ui.close);
  if (issued) ui.review({ id: "test", requirePresence: true }, false);
  ui.configure({ realAvailable: true });
  ui.selectReal(true);
  ui.start();
  await ui.continueCheck();
  ui.attachPreview(
    { videoWidth: 640, videoHeight: 480, readyState: 4, play: async () => {} },
    ui.snapshot().stream,
  );
  let shown = 0,
    previous = false;
  ui.subscribe(() => {
    const visible = ui.snapshot().glassesHint;
    if (visible && !previous) shown++;
    previous = visible;
  });
  function frame() {
    emit({
      fps: 30,
      validationCode: 0,
      pulseBpm: null,
      landmarkTimestamp: Date.now() * 1000,
      landmarks: mesh(),
    });
    t.mock.timers.tick(33);
  }
  frame();
  await Promise.resolve();
  for (let i = 0; i < 15; i++) frame();
  return { ui, frame, emit, calls, writes, draws, shown: () => shown };
}

for (const choice of [true, false])
  test(`one polite hint, setting choice ${choice} applies before step one`, async (t) => {
    const { ui, writes, frame, shown, draws } = await calibrate(t);
    assert.deepEqual(draws[0], [295, 166, 50, 43, 0, 0, 50, 43]);
    const html = renderToStaticMarkup(createElement(App, { controller: ui }));
    assert.equal(html.match(/Looks like/g)?.length, 1);
    assert.match(
      html,
      /aria-live="polite">Looks like you&#x27;re wearing glasses\. Head turns work better\./,
    );
    assert.match(html, /Use head turns/);
    assert.match(html, /Keep eye step/);
    const hint = GlassesHint({ visible: true, choose: ui.chooseTurnsOnly });
    const buttons = hint.props.children[1].props.children[1].props.children;
    buttons.find((b) => b.props.children === (choice ? "Use head turns" : "Keep eye step")).props.onClick();
    assert.equal(ui.snapshot().glassesHint, false);
    for (let i = 0; i < 20; i++) frame();
    assert.equal(shown(), 1);
    assert.deepEqual(writes, [["turnsOnly", String(choice)]]);
    t.mock.timers.tick(3000 - 36 * 33);
    assert.equal(ui.snapshot().challenge, choice ? "turn" : "close-eyes");
    assert.equal(ui.plan.includes("close-eyes"), !choice);
  });

for (const options of [{ enabled: true }, { broken: true }, {}])
  test(`countdown stays nonblocking ${JSON.stringify(options)}`, async (t) => {
    const { ui, shown, writes, draws } = await calibrate(t, options);
    assert.equal(shown(), options.enabled || options.broken ? 0 : 1);
    if (options.enabled) assert.equal(draws.length, 0);
    t.mock.timers.tick(3000 - 16 * 33);
    assert.equal(ui.snapshot().glassesHint, false);
    assert.equal(ui.snapshot().challenge, options.enabled ? "turn" : "close-eyes");
    ui.chooseTurnsOnly(true);
    assert.deepEqual(writes, []);
  });

test("issued plan stays intact and only an explicit boolean goes to storage", async (t) => {
  const { ui, calls, writes, shown } = await calibrate(t, { issued: true });
  assert.equal(shown(), 1);
  assert.deepEqual(writes, []);
  ui.chooseTurnsOnly(true);
  t.mock.timers.tick(3000);
  assert.equal(ui.snapshot().challenge, "close-eyes");
  ui.close();
  assert.deepEqual(writes, [["turnsOnly", "true"]]);
  assert.deepEqual(calls, [
    ["test"],
    [
      {
        id: "test",
        nonce: "nonce",
        result: {
          method: "smartspectra",
          liveSignal: false,
          attention: "low",
          challenge: [],
          completedAt: Date.now(),
        },
      },
    ],
  ]);
});

test("successful staging submission excludes preview pixels and calibration values", async (t) => {
  t.mock.getter(performance, "timeOrigin", () => 0);
  t.mock.method(performance, "now", () => Date.now());
  const { emit, calls, writes, shown } = await calibrate(t, { issued: true });
  assert.equal(shown(), 1);
  t.mock.timers.tick(3000 - 15 * 33);
  for (let i = 0; i <= 26; i++) {
    if (i) t.mock.timers.tick(300);
    const x = i >= 15 && i < 18 ? 0.6 : i >= 23 && i < 26 ? 0.4 : 0.5;
    emit({
      fps: 30,
      frameWidth: 640,
      validationCode: 0,
      pulseBpm: 72,
      freshPulse: true,
      landmarkTimestamp: Date.now() * 1000,
      landmarks: mesh(i >= 5 && i < 10 ? 0.2 : 1, undefined, x),
    });
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(calls, [
    ["test"],
    [
      {
        id: "test",
        nonce: "nonce",
        result: {
          method: "smartspectra",
          liveSignal: true,
          attention: "ok",
          completedAt: Date.now(),
          challenge: [
            { action: "close-eyes", side: null, cueDelayMs: 1000, reactionMs: 300 },
            { action: "turn-left", side: "left", cueDelayMs: 1000, reactionMs: 300 },
            { action: "turn-right", side: "right", cueDelayMs: 1000, reactionMs: 300 },
          ],
        },
      },
    ],
  ]);
});

test("scorer refuses URLs and directories without printing anything", () => {
  for (const input of ["https://example.invalid/clip.webm", "file:///tmp/clip.mp4", "."]) {
    const result = spawnSync(process.execPath, ["scripts/glasses-score.mjs", input]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.length + result.stderr.length, 0);
  }
});
