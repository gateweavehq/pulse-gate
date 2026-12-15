const assert = require("node:assert/strict");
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

test("one blink stays quiet throughout a countdown with a supporting edge", () => {
  const window = new GlassesWindow();
  for (let i = 0; i < 90; i++) {
    const ratio = i >= 40 && i < 45 ? 0.2 : 1;
    window.observe([ratio, ratio], 0.5);
    const { left, right, likelyGlasses } = window.scores();
    assert.ok(left < 0.12 && right < 0.12);
    assert.equal(likelyGlasses, false);
  }
});

test("a dip on either side excludes the pair and isolated spikes do not count as jitter", () => {
  const window = new GlassesWindow();
  for (let i = 0; i < 20; i++) {
    const ratio = i % 2 ? 1.2 : 0.8;
    window.observe([ratio, ratio], 0.5);
  }
  const noisy = window.scores();
  assert.equal(noisy.likelyGlasses, true);
  window.observe([0.2, 1], 0.5);
  assert.deepEqual(window.scores(), noisy);
  window.observe([1, 0.2], 0.5);
  assert.deepEqual(window.scores(), noisy);

  const steady = new GlassesWindow();
  for (let i = 0; i < 19; i++) steady.observe([1, 1], 0.5);
  steady.observe([1.8, 1.8], 0.5);
  assert.equal(steady.scores().likelyGlasses, false);
});

function replaceGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

async function calibrate(t, { enabled, issued = false, broken = false, recording, rng = () => 0 } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const writes = [],
    calls = [],
    draws = [];
  replaceGlobal(t, "localStorage", {
    getItem: (key) =>
      key === "pulsegate.turnsOnly" && enabled !== undefined ? String(Number(enabled)) : null,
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
    rng,
    record: () => recording,
    real: () => ({
      start(fn, _fail, opened) {
        if (recording) opened({ getVideoTracks: () => [] });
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
  ui.configure({ realAvailable: true, record: !!recording });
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
      frameWidth: 640,
      validationCode: 0,
      pulseBpm: null,
      landmarkTimestamp: Date.now() * 1000,
      landmarks: mesh(),
    });
    t.mock.timers.tick(33);
  }
  frame();
  const initialEvents = ui.snapshot().log;
  await Promise.resolve();
  for (let i = 0; i < 15; i++) frame();
  return { ui, frame, emit, calls, writes, draws, initialEvents, shown: () => shown };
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
    assert.deepEqual(writes, [["pulsegate.turnsOnly", String(Number(choice))]]);
    t.mock.timers.tick(3000 - 36 * 33);
    assert.equal(ui.snapshot().challenge, choice ? "turn" : "close-eyes");
    assert.equal(ui.plan.includes("close-eyes"), !choice);
  });

for (const options of [{ enabled: true }, { enabled: false }, { broken: true }])
  test(`countdown stays nonblocking ${JSON.stringify(options)}`, async (t) => {
    const { ui, shown, writes, draws } = await calibrate(t, options);
    assert.equal(shown(), 0);
    assert.equal(draws.length, 0);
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
  const hint = createElement(GlassesHint, { visible: true, issued: true, choose: ui.chooseTurnsOnly });
  assert.match(renderToStaticMarkup(hint), /This choice applies from your next check\./);
  ui.chooseTurnsOnly(true);
  t.mock.timers.tick(3000);
  assert.equal(ui.snapshot().challenge, "close-eyes");
  ui.close();
  assert.deepEqual(writes, [["pulsegate.turnsOnly", "1"]]);
  assert.deepEqual(calls, [
    ["test", false],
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
    ["test", false],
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

test("hint and scores stay out of events and developer recording", async (t) => {
  const samples = [];
  let recorded;
  const { ui, shown, initialEvents } = await calibrate(t, {
    recording: {
      id: "test",
      sample: (sample) => samples.push(sample),
      stop: (log) => {
        recorded = log;
      },
    },
  });
  assert.equal(shown(), 1);
  const events = ui.snapshot().log;
  assert.deepEqual(events, initialEvents);
  assert.doesNotMatch(events.join("\n"), /glasses|edge|score|noise|variation|left|right/i);
  ui.close();
  assert.deepEqual(recorded, ui.snapshot().log);
  assert.deepEqual(recorded.slice(1), events);
  assert.equal(samples.length, 16);
  for (const sample of samples)
    assert.deepEqual(Object.keys(sample).sort(), [
      "fps",
      "frameWidth",
      "landmarkTimestamp",
      "landmarks",
      "pulseBpm",
      "validationCode",
    ]);
});

test("Keep eye step survives another check and settings can still enable turns", async (t) => {
  const { ui, frame, shown, writes } = await calibrate(t);
  ui.chooseTurnsOnly(false);
  for (const turns of [false, true]) {
    ui.close();
    if (turns) ui.setTurnsOnly(true);
    ui.selectReal(true);
    ui.start();
    await ui.continueCheck();
    ui.attachPreview(
      { videoWidth: 640, videoHeight: 480, readyState: 4, play: async () => {} },
      ui.snapshot().stream,
    );
    for (let i = 0; i < 16; i++) frame();
    assert.equal(shown(), 1);
    t.mock.timers.tick(3000);
    assert.equal(ui.snapshot().challenge, turns ? "turn" : "close-eyes");
  }
  assert.deepEqual(writes, [
    ["pulsegate.turnsOnly", "0"],
    ["pulsegate.turnsOnly", "1"],
  ]);
});

for (const rng of [0, 0.25])
  test(`hint remains actionable until the first cue (rng ${rng})`, async (t) => {
    const { ui, frame, writes } = await calibrate(t, { rng: () => rng });
    t.mock.timers.tick(3000 - 16 * 33);
    assert.equal(ui.snapshot().challenge, rng ? "turn" : "close-eyes");
    const html = renderToStaticMarkup(createElement(App, { controller: ui }));
    assert.match(html, /This choice applies from your next check\./);
    assert.match(html, /Keep eye step/);
    for (let i = 0; i < 150; i++) {
      const s = ui.snapshot();
      if (s.turnNow || s.closing) break;
      assert.equal(s.glassesHint, true);
      frame();
    }
    assert.ok(ui.snapshot().turnNow || ui.snapshot().closing);
    assert.equal(ui.snapshot().glassesHint, false);
    ui.chooseTurnsOnly(true);
    assert.deepEqual(writes, []);
  });

test("a choice after step one starts leaves the current plan intact", async (t) => {
  const { ui, writes } = await calibrate(t);
  t.mock.timers.tick(3000);
  ui.chooseTurnsOnly(true);
  assert.equal(ui.snapshot().glassesHint, false);
  assert.equal(ui.snapshot().turnsOnly, true);
  assert.equal(ui.plan[0], "close-eyes");
  assert.deepEqual(writes, [["pulsegate.turnsOnly", "1"]]);
});
