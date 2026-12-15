const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Controller } = require("../dist/ui/controller");

const { mesh, countdown } = require("./eye-frames.cjs");

function hold(frame, ms = 900, options = {}) {
  for (let i = 0; i < ms / 100 * 3; i++) frame(i % 3 === 2 ? 34 : 33, { detected: true, ...options });
  frame(33, { bpm: options.bpm });
}

async function setup(t, calibrate = true, choice = .5) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  let emit;
  const real = () => ({ start(callback) { emit = callback; }, stop() {} });
  const ui = new Controller({ mock: { stop() {} }, real, rng: () => choice }); // left then close eyes
  ui.configure({ realAvailable: true });
  ui.selectReal(true);
  ui.start();
  await ui.continueCheck();
  t.after(ui.close);
  function frame(ms, { bpm = 72, code = 0, x = .5, detected = false, left = detected ? .2 : 1, right = left, landmarks = mesh(left, right, x) } = {}) {
    t.mock.timers.tick(ms);
    emit({ fps: 30, frameWidth: 640, pulseBpm: bpm, freshPulse: bpm !== null, breathRate: null, waveform: 0, validationCode: code,
      landmarks, blinking: [{ detected, timestamp: Date.now() * 1000 }] });
  }
  if (calibrate) countdown(t, emit, { validationCode: 0, pulseBpm: null });
  else {
    frame(0, { bpm: null });
    t.mock.timers.tick(3000);
  }
  return { ui, frame };
}

test("pulse alone cannot verify while challenges are pending", async t => {
  const { ui, frame } = await setup(t);
  frame(0); frame(1000); frame(1000);
  assert.equal(ui.snapshot().phase, "waiting");
  frame(10, { x: .57 }); frame(10);
  hold(frame);
  assert.equal(ui.snapshot().phase, "verified");
});

test("completed challenges wait for two seconds of fresh pulse", async t => {
  const { ui, frame } = await setup(t);
  const empty = { bpm: null };
  frame(0, empty); frame(50, { ...empty, x: .57 }); frame(50, empty);
  hold(frame, 900, empty);
  assert.equal(ui.snapshot().completed.length, 2);
  assert.equal(ui.snapshot().phase, "waiting");
  frame(10); frame(1000); frame(1000);
  assert.equal(ui.snapshot().phase, "verified");
});

test("turn timeout explains the direction and retry returns to consent", async t => {
  const { ui } = await setup(t);
  t.mock.timers.tick(12000);
  assert.equal(ui.snapshot().phase, "idle");
  assert.match(ui.snapshot().notice, /left, then look back/);
  ui.start();
  assert.equal(ui.snapshot().phase, "consent");
  assert.equal(ui.snapshot().real, true);
});

for (const [code, gap, preserved] of [[3, 500, true], [17, 1500, true], [3, 1501, false], [1, 500, false]]) {
  test(`turn code ${code} for ${gap} ms ${preserved ? "preserves" : "resets"} the pulse lock`, async t => {
    const { ui, frame } = await setup(t);
    frame(0); frame(1000); frame(0, { code });
    frame(gap, { x: .58 }); frame(100);
    hold(frame);
    assert.equal(ui.snapshot().completed.length, 2);
    assert.equal(ui.snapshot().phase, preserved ? "verified" : "waiting");
  });
}

test("one bad frame keeps the eye step and sustained missing eye points replace it", async t => {
  const { ui, frame } = await setup(t, true, 0);
  frame(33, { landmarks: [[.5, .4]] });
  assert.equal(ui.snapshot().challenge, "close-eyes");
  for (let i = 0; i < 10; i++) frame(100, { landmarks: [[.5, .4]] });
  assert.equal(ui.snapshot().challenge, "turn-right");
  assert.equal(ui.snapshot().fallback, true);
});

test("fewer than ten frames after three seconds replaces only the missing step", async t => {
  const { ui } = await setup(t, false, 0);
  t.mock.timers.tick(2999);
  assert.equal(ui.snapshot().challenge, "close-eyes");
  t.mock.timers.tick(1);
  assert.equal(ui.snapshot().challenge, "turn-right");
  assert.equal(ui.snapshot().fallback, true);
  assert.equal(ui.snapshot().completed.length, 0);
});

test("one blink times out only after the countdown and twelve full seconds", async t => {
  const { ui, frame } = await setup(t, true, 0);
  assert.equal(ui.snapshot().promptedAt, 3000);
  hold(frame, 400);
  t.mock.timers.tick(11999 - 433);
  assert.equal(ui.snapshot().phase, "waiting");
  assert.equal(ui.snapshot().challenge, "close-eyes");
  t.mock.timers.tick(1);
  assert.equal(ui.snapshot().notice, "We couldn't see your eyes close. Close them fully for a moment.");
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(ui.snapshot().attention, "ok");
  const html = require("react-dom/server").renderToStaticMarkup(require("react").createElement(
    require("../dist/ui/App").App, { controller: ui }));
  assert.match(html, /Try again/);
});

test("ten ordinary blinks stay ok, even with many adjacent positive samples", async t => {
  const { ui, frame } = await setup(t);
  for (let i = 0; i < 100; i++) frame(50, { detected: i % 10 < 7 });
  frame(50, { x: .58 }); frame(50);
  hold(frame);
  assert.equal(ui.snapshot().attention, "ok");
  assert.equal(ui.snapshot().phase, "verified");
});

const { MockSignal } = require("../dist/mockSignal");

function simulated(t, transform) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  const signal = new MockSignal();
  const ui = new Controller({ mock: {
    start: emit => signal.start(sample => emit(transform({ ...sample, landmarks: [[.5, .4]] }))),
    stop: () => signal.stop(),
  } });
  t.after(ui.close);
  return ui;
}

test("photo with face and no pulse never completes even with both mock steps", async t => {
  const ui = simulated(t, s => ({ ...s, pulseBpm: null, freshPulse: false, waveform: 0, validationCode: 0 }));
  let verified = false;
  ui.subscribe(() => { if (ui.snapshot().phase === "verified") verified = true; });
  ui.start();
  await ui.continueCheck();
  for (let i = 0; i < 320; i++) t.mock.timers.tick(100);
  assert.equal(ui.snapshot().completed.length, 2);
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(verified, false);
});

test("1.5 seconds without a face shows the attention brake and enforces a ten-second pause", async t => {
  const ui = simulated(t, s => s.ts < 11000 ? s : { ...s, landmarks: undefined, validationCode: 1 });
  ui.start();
  await ui.continueCheck();
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1500);
  const state = ui.snapshot();
  assert.equal(state.attention, "low");
  assert.equal(state.phase, "paused");
  assert.equal(state.notice, "Not now: take a second look");
  const { createElement } = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const { App } = require("../dist/ui/App");
  const html = renderToStaticMarkup(createElement(App, { controller: ui }));
  assert.match(html, /Not now: take a second look/);
  assert.match(html, /Defer/);
  assert.match(html, /Re-check/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, ""), /stress|fatigue|tired|health|heart|medical|diagnos/i);
  t.mock.timers.tick(state.retryAt - Date.now() - 1);
  ui.start();
  await ui.continueCheck();
  assert.equal(ui.snapshot().phase, "paused");
  t.mock.timers.tick(1);
  ui.start();
  await ui.continueCheck();
  assert.equal(ui.snapshot().phase, "waiting");
});

test("2999 ms review pauses before camera or nonce and mock cannot attest", async t => {
  const ui = simulated(t, s => s);
  ui.review({ id: "payment", requirePresence: true });
  t.mock.timers.tick(2999);
  ui.start();
  await ui.continueCheck();
  assert.equal(ui.snapshot().attention, "low");
  t.mock.timers.tick(10000);
  ui.start();
  await ui.continueCheck();
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(ui.snapshot().error, true);
});

test("real check waits for acceptance and sends only completed steps and presence fields", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  const id = crypto.randomUUID(), nonce = crypto.randomUUID();
  let emit, resolve, sent;
  const ui = new Controller({ rng: () => 0, mock: new MockSignal(),
    real: () => ({ start(callback) { emit = callback; }, stop() {} }),
    presence: {
      async startPresence(value) { assert.equal(value, id); return { nonce }; },
      finishPresence(value) { sent = value; return new Promise(done => { resolve = done; }); },
    },
  });
  t.after(ui.close);
  ui.configure({ realAvailable: true });
  ui.review({ id, requirePresence: true });
  ui.selectReal(true);
  t.mock.timers.tick(3000);
  ui.start();
  await ui.continueCheck();
  emit({ fps: 30, validationCode: 0 });
  await Promise.resolve();
  countdown(t, emit, { validationCode: 0, pulseBpm: null });
  for (let i = 0; i < 8; i++) {
    if (i) t.mock.timers.tick(300);
    emit({ fps: 30, frameWidth: 640, pulseBpm: 72, freshPulse: true, breathRate: null, waveform: .3, validationCode: 0,
      landmarks: mesh(i < 4 ? .2 : 1, undefined, i === 5 ? .6 : .5) });
  }
  assert.equal(ui.snapshot().phase, "submitting");
  assert.deepEqual(sent, { id, nonce, result: { method: "smartspectra", attention: "ok", completedAt: 18100,
    liveSignal: true, challenge: [{ action: "close-eyes", duration: 1200 }, { action: "turn-left", duration: 600 }] } });
  resolve({ expiresAt: Date.now() + 45000 });
  await Promise.resolve();
  assert.equal(ui.snapshot().phase, "verified");
  assert.equal(ui.snapshot().remaining, 45000);
});

test("two seconds of continuous detected closure pauses immediately", async t => {
  const { ui, frame } = await setup(t);
  for (let i = 0; i < 41; i++) frame(50, { detected: true });
  t.mock.timers.tick(500);
  assert.equal(ui.snapshot().phase, "paused");
  assert.equal(ui.snapshot().attention, "low");
});

test("consent gates getUserMedia and nonce on every check and Cancel keeps the request pending", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  const window = {};
  const events = new (require("node:events").EventEmitter)();
  const getUserMedia = t.mock.fn(async () => ({ getVideoTracks: () => [], getTracks: () => [] }));
  require("node:vm").runInNewContext(require("node:fs").readFileSync(require.resolve("../dist/smartspectra"), "utf8"), {
    window, exports: {}, navigator: { mediaDevices: { getUserMedia } },
    require: name => name.endsWith("/renderer") ? {
      MetricType: {}, SmartSpectraSDK: class {
        on = events.on.bind(events);
        useMediaStream() {}
        start() {}
        destroy() { events.removeAllListeners(); }
      },
    } : {},
  });
  const id = crypto.randomUUID();
  const startPresence = t.mock.fn(async () => ({ nonce: crypto.randomUUID() }));
  const finishPresence = t.mock.fn(async () => ({}));
  const ui = new Controller({ mock: new MockSignal(), real: window.createRealSignal, presence: { startPresence, finishPresence } });
  t.after(ui.close);
  ui.configure({ realAvailable: true });
  ui.review({ id, requirePresence: true });
  ui.selectReal(true);
  t.mock.timers.tick(3000);
  function consent(count) {
    ui.start();
    assert.equal(getUserMedia.mock.callCount(), count);
    assert.equal(startPresence.mock.callCount(), count);
    assert.equal(ui.snapshot().phase, "consent");
    const html = require("react-dom/server").renderToStaticMarkup(require("react").createElement(
      require("../dist/ui/App").App, { controller: ui }));
    assert.match(html, /Continue/);
    assert.match(html, /Cancel/);
    assert.match(html, /<ul id="consent-summary"><li>Camera used only for this check<.*Video stays on this computer.*Required checks send pass or fail, step names and timing.*Continue.*<details><summary>Details.*id="consent-text"/s);
    const browser = require("node:fs").readFileSync("staging/assets/index.html", "utf8");
    assert.match(browser, /Camera used only for this check.*<details id="camera-details"><summary>Details<.*id="consent-text"/s);
    const copy = html.match(/id="consent-text">([^<]+)/)[1].replaceAll("&#x27;", "\u0027");
    assert.equal(copy, "The camera is used only for this check. Video is processed on this computer and never leaves it. The SmartSpectra software checks its license with Presage's servers; video and images never leave this computer. The check measures a live presence signal. It cannot tell who you are or how well you are. For required checks, the companion sends the pass or fail result, challenge step names and durations, and completion time. You can cancel at any time.");
    assert.equal(copy, require("../shared/consent.cjs").consentText);
  }
  consent(0);
  ui.close();
  await ui.continueCheck();
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(finishPresence.mock.callCount(), 0);
  consent(0);
  await ui.continueCheck();
  const pass = () => {
    require("./eye-frames.cjs").preview(ui);
    events.emit("validationStatus", 0);
  };
  assert.equal(startPresence.mock.callCount(), 0);
  pass();
  await Promise.resolve();
  assert.equal(startPresence.mock.calls[0].arguments[0], id);
  assert.equal(getUserMedia.mock.callCount(), 1);
  events.emit("validationStatus", 1);
  t.mock.timers.tick(1001);
  assert.equal(ui.snapshot().phase, "paused");
  const low = finishPresence.mock.calls[0].arguments[0];
  assert.equal(low.result.attention, "low");
  assert.equal(low.result.liveSignal, false);
  assert.equal(low.nonce, (await startPresence.mock.calls[0].result).nonce);
  t.mock.timers.tick(10000);
  consent(1);
  await ui.continueCheck();
  assert.equal(getUserMedia.mock.callCount(), 2);
  pass();
  await Promise.resolve();
  ui.close();
  assert.equal(finishPresence.mock.calls[1].arguments[0].result.attention, "low");
  ui.selectReal(true);
  consent(2);
  await ui.continueCheck();
  pass();
  ui.close();
  await Promise.resolve();
  assert.equal(getUserMedia.mock.callCount(), 3);
  assert.equal(finishPresence.mock.calls[2].arguments[0].nonce, (await startPresence.mock.calls[2].result).nonce);
});

test("companion and browser UI avoid forbidden wording", () => {
  const forbidden = /\bbpm\b|heart|health|stress|fatigue|tired|medical|diagnos|breathing|pulse\s+(confirmed|verified)/i;
  for (const path of ["shared/consent.cjs", "web/privacy.html", "src/ui/guidance.ts", "src/smartspectra.ts", "src/adaptive.ts", "worker/actions.mts", "worker/staging.mts", "src/ui/App.tsx", "src/ui/Guide.tsx", "src/liveness.ts", "staging/assets/index.html", "src/ui/Camera.tsx", "src/ui/Confirmation.tsx",
    "src/ui/StagingConfirmation.tsx", "src/ui/controller.ts", "staging/assets/app.js"]) {
    const source = require("node:fs").readFileSync(path, "utf8");
    assert.equal(source.match(forbidden)?.[0], undefined, path);
  }
});

test("missing second-step eye points preserves the first turn and prompts the opposite turn", async t => {
  const { ui, frame } = await setup(t);
  frame(200, { x: .58 }); frame(200);
  const completed = ui.snapshot().completed;
  assert.equal(ui.snapshot().challenge, "close-eyes");
  frame(33, { landmarks: [[.5, .4]] });
  assert.equal(ui.snapshot().challenge, "close-eyes");
  for (let i = 0; i < 10; i++) frame(100, { landmarks: [[.5, .4]] });
  assert.equal(ui.snapshot().challenge, "turn-right");
  assert.deepEqual(ui.snapshot().completed, completed);
  const { guidePrompt } = require("../dist/ui/Guide");
  assert.equal(guidePrompt(ui.snapshot()), "Eye step unavailable. Turn your head right");
  frame(200, { x: .42 });
  assert.equal(guidePrompt(ui.snapshot()), "Now look back");
  frame(200);
  assert.deepEqual(ui.snapshot().completed.map(step => step.action), ["turn-left", "turn-right"]);
});

for (const debug of [false, true]) {
  test(`timeout logging includes only the step and eye summary when debug is ${debug}`, async t => {
    const { ui, frame } = await setup(t, true, 0);
    const log = t.mock.method(console, "debug", () => {});
    ui.configure({ realAvailable: true, debug });
    frame(50); frame(200, { detected: true }); frame(300);
    t.mock.timers.tick(11450);
    assert.deepEqual(log.mock.calls.map(call => call.arguments),
      debug ? [["presence step failed: close-eyes timeout (baseline=true, longestMs=0, reopened=false)"]] : []);
  });
}

test("900 ms closure cues tone and voice at 700 ms and passes only on reopening", async t => {
  const { ui, frame } = await setup(t, true, 0);
  const { Guide } = require("../dist/ui/Guide");
  const React = require("react");
  const events = [];
  const start = Date.now();
  // Run the guide's effects at the transition using browser audio stand-ins.
  t.mock.method(React, "useEffect", effect => effect());
  t.mock.method(React, "useState", () => [false, () => {}]);
  globalThis.AudioContext = class {
    createOscillator() {
      return { frequency: {}, connect: node => node, start: () => events.push(["tone", Date.now() - start]), stop() {} };
    }
    createGain() {
      return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } };
    }
  };
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  globalThis.speechSynthesis = { cancel() {}, speak: message => events.push([message.text, Date.now() - start]) };
  t.after(() => {
    delete globalThis.AudioContext;
    delete globalThis.SpeechSynthesisUtterance;
    delete globalThis.speechSynthesis;
  });
  let opening = false;
  ui.subscribe(() => {
    const state = ui.snapshot();
    if (state.openEyes && !opening) Guide({ state, reduced: false });
    opening = state.openEyes;
  });
  for (let i = 0; i < 27; i++) frame(i === 0 ? 0 : i % 3 === 0 ? 34 : 33, { detected: true });
  assert.deepEqual(events, [["tone", 700], ["Open your eyes", 700]]);
  assert.equal(ui.snapshot().completed.length, 0);
  frame(34);
  assert.equal(ui.snapshot().completed[0].duration, 900);
});

test("one-eye wink cannot pass", async t => {
  const { ui, frame } = await setup(t, true, 0);
  hold(frame, 900, { right: 1 });
  hold(frame, 900, { left: 1, right: .2 });
  assert.equal(ui.snapshot().completed.length, 0);
  assert.equal(ui.snapshot().openEyes, false);
});

test("jitter across the closed threshold cannot earn a cue", async t => {
  const { ui, frame } = await setup(t, true, 0);
  for (let i = 0; i < 45; i++) frame(33, { left: i % 2 ? .54 : .56 });
  frame(33);
  assert.equal(ui.snapshot().completed.length, 0);
  assert.equal(ui.snapshot().openEyes, false);
});

test("no reopening fails three seconds after the cue even when frames stop", async t => {
  const { ui, frame } = await setup(t, true, 0);
  for (let i = 0; i <= 27; i++) frame(i === 0 ? 0 : i % 3 === 0 ? 34 : 33, { detected: true });
  t.mock.timers.tick(2799);
  assert.equal(ui.snapshot().challenge, "close-eyes");
  t.mock.timers.tick(1);
  assert.equal(ui.snapshot().notice, "Open your eyes when you hear the tone.");
  assert.equal(ui.snapshot().completed.length, 0);
  assert.equal(ui.snapshot().attention, "ok");
});

test("requested two-second closure keeps attention ok through verification", async t => {
  const { ui, frame } = await setup(t, true, 0);
  hold(frame, 2000);
  frame(100, { x: .58 });
  frame(100);
  assert.equal(ui.snapshot().attention, "ok");
  assert.equal(ui.snapshot().phase, "verified");
});

async function preflight(t, response = async () => ({ nonce: crypto.randomUUID(), approverName: "Alex" })) {
  t.mock.timers.enable({ apis: ["Date","setTimeout","setInterval"], now: 5000 });
  let emit;
  const startPresence = t.mock.fn(response);
  const signal = {
    start: t.mock.fn((callback, fail, opened) => { emit = callback; opened({ getVideoTracks: () => [] }); }),
    stopProcessing: t.mock.fn(), stop: t.mock.fn(),
  };
  const ui = new Controller({ mock: new MockSignal(), real: () => signal,
    presence: { startPresence, finishPresence: async () => ({}) } });
  t.after(ui.close);
  ui.configure({ realAvailable: true });
  ui.review({ id: crypto.randomUUID(), requirePresence: true });
  t.mock.timers.tick(3000);
  ui.selectReal(true);
  ui.start();
  assert.equal(signal.start.mock.callCount(), 0);
  assert.equal(startPresence.mock.callCount(), 0);
  await ui.continueCheck();
  assert.equal(startPresence.mock.callCount(), 0);
  return { ui, signal, startPresence, sample: (fps, validationCode = 0) => emit({ fps, validationCode, pulseBpm: null }) };
}

test("low frame rate never requests a nonce and leaves only the preview until retry", async t => {
  const { ui, signal, startPresence, sample } = await preflight(t);
  sample(undefined);
  require("./eye-frames.cjs").preview(ui, 17);
  t.mock.timers.tick(6000);
  assert.equal(startPresence.mock.callCount(), 0);
  assert.equal(signal.stopProcessing.mock.callCount(), 1);
  assert.equal(ui.snapshot().previewOnly, true);
  assert.ok(ui.snapshot().stream);
  assert.equal(require("../dist/ui/Guide").guidePrompt(ui.snapshot()),
    "Too dark for the camera. Turn on a light facing you, then try again.");
  ui.start();
  assert.equal(signal.stop.mock.callCount(), 1);
  assert.equal(ui.snapshot().phase, "consent");
  assert.equal(signal.start.mock.callCount(), 1);
});

test("preflight needs both 24 fps and forward validation before a single nonce and countdown", async t => {
  const { ui, startPresence, sample } = await preflight(t);
  sample(17);
  sample(24, 17);
  sample(30, 11);
  t.mock.timers.tick(5500);
  assert.equal(startPresence.mock.callCount(), 0);
  sample(17);
  require("./eye-frames.cjs").preview(ui, 24);
  assert.equal(startPresence.mock.callCount(), 1);
  sample(25);
  assert.equal(ui.snapshot().countdown, 0);
  await Promise.resolve();
  assert.equal(startPresence.mock.callCount(), 1);
  assert.equal(ui.snapshot().countdown, 3);
  assert.equal(ui.snapshot().approverName, "Alex");
});

test("no face spends no nonce and gives centering guidance", async t => {
  const { ui, startPresence, sample } = await preflight(t);
  sample(30, 1);
  t.mock.timers.tick(6000);
  assert.equal(ui.snapshot().notice, "Center your face in the frame.");
  assert.equal(startPresence.mock.callCount(), 0);
});

test("the SDK session cap stops a pending nonce request below the insight interval", async t => {
  const { SESSION_MS } = require("../dist/session");
  const { ui, sample, signal } = await preflight(t, () => new Promise(() => {}));
  sample(30);
  t.mock.timers.tick(44999);
  assert.equal(signal.stop.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(signal.stop.mock.callCount(), 1);
  assert.equal(ui.snapshot().notice, "Took too long. Start a new check.");
  assert.ok(SESSION_MS < 60000);
});

test("nonce limit explains how long to wait", async t => {
  const { ui, sample } = await preflight(t, async () => ({ limited: true }));
  sample(30);
  await Promise.resolve();
  assert.match(ui.snapshot().notice, /Wait two minutes/);
});

test("low light pauses a turn and excludes the pause from its duration", async t => {
  const { ui, frame } = await setup(t);
  frame(11000, { code: 11 });
  assert.equal(require("../dist/ui/Guide").guidePrompt(ui.snapshot()), "Too dark. Turn on a light facing you.");
  frame(4800, { x: .58 });
  frame(300);
  assert.equal(ui.snapshot().completed[0].duration, 11300);
  assert.equal(ui.snapshot().challenge, "close-eyes");
});

test("low light for five seconds fails with the spoken reason even during an eye step", async t => {
  const { ui, frame } = await setup(t, true, 0);
  frame(33, { code: 11 });
  frame(4999, { code: 11 });
  assert.equal(ui.snapshot().challenge, "close-eyes");
  t.mock.timers.tick(1);
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(ui.snapshot().notice, "Too dark. Turn on a light facing you.");
});

test("tilted photo cannot cue or pass the eye step", async t => {
  const { ui, frame } = await setup(t, true, 0);
  const landmarks = mesh().map(([x, y]) => [x, .5 * y]);
  for (let i = 0; i <= 27; i++) frame(i % 3 ? 33 : 34, { landmarks });
  frame(33);
  assert.equal(ui.snapshot().completed.length, 0);
  assert.equal(ui.snapshot().openEyes, false);
});

test("post-turn noise and one bad mesh do not replace a genuine closure", async t => {
  const { ui, frame } = await setup(t);
  frame(100, { x: .58 });
  frame(100, { landmarks: [[.5,.4]] });
  for (let i = 0; i < 7; i++) frame(100, { code: 17 });
  frame(33, { landmarks: [] });
  assert.equal(ui.snapshot().challenge, "close-eyes");
  hold(frame);
  assert.equal(ui.snapshot().completed[1].action, "close-eyes");
});

test("missing face still pauses the eye step", async t => {
  const { ui, frame } = await setup(t, true, 0);
  frame(33, { code: 1 });
  t.mock.timers.tick(1001);
  assert.equal(ui.snapshot().phase, "paused");
});

test("one marginal frame is tolerated but an invalid mesh breaks the closed run", async t => {
  const { ui, frame } = await setup(t, true, 0);
  for (let i = 0; i < 5; i++) frame(100, { left: .3 });
  frame(33, { landmarks: [[.5,.4]] });
  for (let i = 0; i < 4; i++) frame(100, { left: .3 });
  assert.equal(ui.snapshot().openEyes, false);
  frame(100, { left: .56 });
  for (let i = 0; i < 3; i++) frame(100, { left: .3 });
  assert.equal(ui.snapshot().openEyes, true);
});
