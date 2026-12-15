const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Controller } = require("../dist/ui/controller");

const { mesh, countdown } = require("./eye-frames.cjs");

// Match the arrival clock to the synthetic SDK epoch unless a test models latency.
test.beforeEach(t => {
  t.mock.getter(performance, "timeOrigin", () => 0);
  t.mock.method(performance, "now", () => Date.now());
});

function hold(frame, ms = 1400, options = {}) {
  frame(1, options); frame(1000, options); frame(200, options);
  for (let i = 0; i < ms / 100 * 3; i++) frame(i % 3 === 2 ? 34 : 33, { detected: true, ...options });
  frame(33, { bpm: options.bpm });
}

async function setup(t, calibrate = true, choice = .5) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  let emit;
  const real = () => ({ start(callback) { emit = callback; }, stop() {} });
  const draws = [choice];
  const ui = new Controller({ mock: { stop() {} }, real, rng: () => draws.shift() ?? 0 });
  ui.configure({ realAvailable: true });
  ui.selectReal(true);
  ui.start();
  await ui.continueCheck();
  t.after(ui.close);
  function frame(ms, { bpm = 72, code = 0, x = .5, detected = false, left = detected ? .2 : 1, right = left, landmarks = mesh(left, right, x) } = {}) {
    t.mock.timers.tick(ms);
    emit({ fps: 30, frameWidth: 640, pulseBpm: bpm, freshPulse: bpm !== null, breathRate: null, waveform: 0, validationCode: code,
      landmarks, landmarkTimestamp: Date.now() * 1000, blinking: [{ detected, timestamp: Date.now() * 1000 }] });
  }
  if (calibrate) countdown(t, emit, { validationCode: 0, pulseBpm: null });
  else {
    frame(0, { bpm: null });
    t.mock.timers.tick(3000);
  }
  return { ui, frame };
}

function turn(frame, x, options = {}) {
  frame(1000, options);
  frame(200, { ...options, x });
  frame(500, { ...options, x });
  frame(250, options);
}

function renderApp(ui) {
  return require("react-dom/server").renderToStaticMarkup(require("react").createElement(
    require("../dist/ui/App").App, { controller: ui }));
}

for (const [choice, side] of [[.5, "left"], [.7, "right"]]) {
  test(`only reveal ${side} on the playback frame`, async t => {
    const { Tone } = require("../dist/ui/tone");
    const { guidePrompt } = require("../dist/ui/Guide");
    const play = t.mock.method(Tone.prototype, "play");
    const { ui, frame } = await setup(t, true, choice);
    frame(0);
    frame(999);
    assert.equal(play.mock.callCount(), 0);
    assert.equal(ui.snapshot().turnNow, false);
    assert.doesNotMatch(JSON.stringify(ui.snapshot()), /turn-left|turn-right/);
    const before = renderApp(ui);
    assert.doesNotMatch(before.replace(/<[^>]*>/g, " "), /\b(left|right)\b/i);
    assert.doesNotMatch(before, /aria-label="[^"]*(left|right)|lucide-arrow-left|data-right=/i);
    assert.equal(guidePrompt(ui.snapshot()), "Hold still. Wait for the tone.");
    frame(1);
    assert.equal(play.mock.callCount(), 1);
    assert.equal(ui.snapshot().turnNow, true);
    assert.equal(ui.snapshot().challenge, `turn-${side}`);
    assert.equal(guidePrompt(ui.snapshot()), `Turn ${side}`);
    const html = renderApp(ui);
    assert.match(html, /Turn now/);
    assert.match(html, /lucide-arrow-left/);
    assert.match(html, new RegExp(`aria-live="assertive">Turn ${side}<`));
  });
}

test("150 ms remains anticipated and the same turn retries automatically at 1500 ms", async t => {
  const { ui, frame } = await setup(t);
  frame(0);
  frame(1000);
  frame(150, { x: .58 });
  assert.equal(ui.snapshot().reason, "anticipated_turn");
  assert.match(renderApp(ui), /You turned too soon/);
  frame(1499);
  assert.equal(ui.snapshot().reason, "anticipated_turn");
  frame(1);
  assert.equal(ui.snapshot().reason, null);
  turn(frame, .58);
  assert.equal(ui.snapshot().completed[0].action, "turn-left");
});

test("a retry redraws the cue delay and ignores motion during feedback", async t => {
  const { ui, frame } = await setup(t);
  frame(0);
  frame(1000);
  frame(2100, { x: .58 });
  assert.equal(ui.snapshot().reason, "too_slow");
  const draws = [.25];
  ui.sources.rng = () => draws.shift() ?? 0;
  frame(1000, { x: .42 });
  frame(500);
  frame(1999);
  assert.equal(ui.snapshot().turnNow, false);
  frame(1);
  assert.equal(ui.snapshot().turnNow, true);
  frame(1900, { x: .58 });
  frame(500, { x: .58 });
  frame(250);
  assert.deepEqual(ui.snapshot().completed[0], { action: "turn-left", side: "left", cueDelayMs: 2000, reactionMs: 1900 });
});

for (const reason of ["closed_early", "early_return"]) {
  test(`${reason} retries the same step and cancel clears a pending retry`, async t => {
    const eye = reason === "closed_early";
    const { ui, frame } = await setup(t, true, eye ? 0 : .5);
    const miss = () => {
      frame(1);
      frame(1000);
      if (eye) frame(100, { detected: true });
      else {
        frame(200, { x: .58 });
        frame(350);
      }
      assert.equal(ui.snapshot().reason, reason);
      assert.equal(ui.snapshot().offerTurns, eye);
      assert.equal(ui.snapshot().phase, "waiting");
    };
    miss();
    t.mock.timers.tick(1500);
    assert.equal(ui.snapshot().challenge, eye ? "close-eyes" : "turn");
    miss();
    ui.close();
    t.mock.timers.tick(2000);
    assert.equal(ui.snapshot().phase, "idle");
    assert.equal(ui.snapshot().challenge, null);
  });
}

test("a nonce expiring during feedback prevents a restart", async t => {
  const { ui, sample, emit, signal } = await preflight(t, async () => ({
    nonce: crypto.randomUUID(), plan: ["close-eyes", "turn-left", "turn-right"], expiresAt: Date.now() + 5000,
  }));
  sample(30);
  await Promise.resolve();
  countdown(t, emit, { validationCode: 0, pulseBpm: null });
  const frame = left => emit({ fps: 30, validationCode: 0, frameWidth: 640, landmarks: mesh(left), landmarkTimestamp: Date.now() * 1000 });
  frame(1);
  t.mock.timers.tick(1000);
  frame(.2);
  assert.equal(ui.snapshot().reason, "closed_early");
  assert.equal(ui.snapshot().phase, "idle");
  t.mock.timers.tick(1500);
  assert.equal(signal.stop.mock.callCount(), 1);
  assert.equal(ui.snapshot().challenge, null);
});

test("the fourth timing miss ends the check with one Try again button", async t => {
  const { ui, frame } = await setup(t);
  for (let i = 0; i < 4; i++) {
    frame(1);
    frame(1000);
    frame(250, { x: .42 });
    assert.equal(ui.snapshot().reason, "wrong_side");
    if (i < 3) {
      assert.equal(ui.snapshot().phase, "waiting");
      assert.doesNotMatch(renderApp(ui), /Try again/);
      t.mock.timers.tick(1500);
    }
  }
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(renderApp(ui).match(/Try again/g)?.length, 1);
});

test("automatic retries stop at the SDK cap even after delayed nonce issuance", async t => {
  let issue;
  const { ui, signal, sample, emit } = await preflight(t, () => new Promise(resolve => { issue = resolve; }));
  sample(30);
  t.mock.timers.tick(38000);
  issue({ nonce: crypto.randomUUID(), plan: ["turn-left", "turn-right", "close-eyes"] });
  await Promise.resolve();
  countdown(t, emit, { validationCode: 0, pulseBpm: null });
  const frame = x => emit({ fps: 30, validationCode: 0, frameWidth: 640, landmarks: mesh(1, 1, x), landmarkTimestamp: Date.now() * 1000 });
  frame(.5);
  t.mock.timers.tick(500);
  frame(.58);
  t.mock.timers.tick(1500);
  assert.equal(ui.snapshot().promptedAt, 43000);
  t.mock.timers.tick(1999);
  assert.equal(signal.stop.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(ui.snapshot().phase, "idle");
  assert.equal(signal.stop.mock.callCount(), 1);
  t.mock.timers.tick(5000);
  assert.equal(ui.snapshot().challenge, null);
});

test("completing a step does not replenish the check's retry budget", async t => {
  const { ui, frame } = await setup(t, true, .4);
  frame(0);
  frame(500, { x: .58 });
  frame(1500);
  turn(frame, .58);
  assert.equal(ui.snapshot().completed.length, 1);
  assert.equal(ui.snapshot().challenge, "turn");
  for (let i = 0; i < 3; i++) {
    frame(500, { x: .42 });
    assert.equal(ui.snapshot().reason, "anticipated_turn");
    if (i < 2) frame(1500);
  }
  assert.equal(ui.snapshot().phase, "idle");
});

test("pulse alone cannot verify while challenges are pending", async t => {
  const { ui, frame } = await setup(t);
  frame(0); frame(1000); frame(1000);
  assert.equal(ui.snapshot().phase, "waiting");
  frame(10, { x: .57 }); frame(500, { x: .57 }); frame(250);
  hold(frame);
  turn(frame, .42);
  assert.equal(ui.snapshot().phase, "verified");
});

test("completed challenges wait for two seconds of fresh pulse", async t => {
  const { ui, frame } = await setup(t);
  const empty = { bpm: null };
  frame(0, empty); turn(frame, .57, empty);
  hold(frame, 1400, empty);
  turn(frame, .42, empty);
  assert.equal(ui.snapshot().completed.length, 3);
  assert.equal(ui.snapshot().phase, "waiting");
  frame(10); frame(1000); frame(1000);
  assert.equal(ui.snapshot().phase, "verified");
});

test("turn timeout stays neutral and terminal retry returns to consent", async t => {
  const { ui } = await setup(t);
  t.mock.timers.tick(12000);
  assert.equal(ui.snapshot().reason, "too_slow");
  t.mock.timers.tick(30000);
  assert.equal(ui.snapshot().phase, "idle");
  assert.doesNotMatch(ui.snapshot().notice, /left|right/);
  ui.start();
  assert.equal(ui.snapshot().phase, "consent");
  assert.equal(ui.snapshot().real, true);
});

for (const [code, gap, preserved] of [[3, 500, true], [17, 1500, true], [3, 1501, false], [1, 500, false]]) {
  test(`turn code ${code} for ${gap} ms ${preserved ? "preserves" : "resets"} the pulse lock`, async t => {
    const { ui, frame } = await setup(t);
    frame(0); turn(frame, .58);
    hold(frame);
    frame(1000); frame(250, { x: .42 }); frame(0, { code, x: .42 });
    frame(gap, { x: .42 }); frame(200);
    assert.equal(ui.snapshot().completed.length, 3);
    assert.equal(ui.snapshot().phase, preserved ? "verified" : "waiting");
  });
}

test("one bad frame keeps the eye step and sustained missing eye points replace it", async t => {
  const { ui, frame } = await setup(t, true, 0);
  frame(33, { landmarks: [[.5, .4]] });
  assert.equal(ui.snapshot().challenge, "close-eyes");
  for (let i = 0; i < 10; i++) frame(100, { landmarks: [[.5, .4]] });
  assert.equal(ui.snapshot().challenge, "turn");
  assert.equal(ui.snapshot().fallback, true);
});

test("fewer than ten frames after three seconds replaces only the missing step", async t => {
  const { ui } = await setup(t, false, 0);
  t.mock.timers.tick(2999);
  assert.equal(ui.snapshot().challenge, "close-eyes");
  t.mock.timers.tick(1);
  assert.equal(ui.snapshot().challenge, "turn");
  assert.equal(ui.snapshot().fallback, true);
  assert.equal(ui.snapshot().completed.length, 0);
});

test("early reopening explains when to open both eyes", async t => {
  const { ui, frame } = await setup(t, true, 0);
  assert.equal(ui.snapshot().promptedAt, 3000);
  hold(frame, 400);
  assert.equal(ui.snapshot().reason, "reopened_early");
  assert.match(ui.snapshot().retryMessage, /second tone/);
  assert.equal(ui.snapshot().phase, "waiting");
  assert.equal(ui.snapshot().attention, "ok");
  t.mock.timers.tick(1500);
  assert.equal(ui.snapshot().challenge, "close-eyes");
});

test("ten ordinary blinks stay ok, even with many adjacent positive samples", async t => {
  const { ui, frame } = await setup(t);
  for (let i = 0; i < 100; i++) frame(20, { detected: i % 10 < 7 });
  frame(50, { x: .58 }); frame(500, { x: .58 }); frame(250);
  hold(frame);
  turn(frame, .42);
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

test("photo with face and no pulse never completes even with all mock steps", async t => {
  const ui = simulated(t, s => ({ ...s, pulseBpm: null, freshPulse: false, waveform: 0, validationCode: 0 }));
  let verified = false;
  ui.subscribe(() => { if (ui.snapshot().phase === "verified") verified = true; });
  ui.start();
  await ui.continueCheck();
  for (let i = 0; i < 410; i++) t.mock.timers.tick(100);
  assert.equal(ui.snapshot().completed.length, 3);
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
      async startPresence(value) { assert.equal(value, id); return { nonce, plan: ["close-eyes", "turn-right", "turn-left"] }; },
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
  emit({ fps: 30, validationCode: 0, landmarks: mesh() });
  await Promise.resolve();
  countdown(t, emit, { validationCode: 0, pulseBpm: null });
  for (let i = 0; i <= 26; i++) {
    if (i) t.mock.timers.tick(300);
    emit({ fps: 30, frameWidth: 640, pulseBpm: 72, freshPulse: true, breathRate: null, waveform: .3, validationCode: 0,
      landmarkTimestamp: Date.now() * 1000, landmarks: mesh(i >= 5 && i < 10 ? .2 : 1, undefined, i >= 15 && i < 18 ? .4 : i >= 23 && i < 26 ? .6 : .5) });
  }
  assert.equal(ui.snapshot().phase, "submitting");
  assert.deepEqual(sent, { id, nonce, result: { method: "smartspectra", attention: "ok", completedAt: 23800,
    liveSignal: true, challenge: [
      { action: "close-eyes", side: null, cueDelayMs: 1000, reactionMs: 300 },
      { action: "turn-right", side: "right", cueDelayMs: 1000, reactionMs: 300 },
      { action: "turn-left", side: "left", cueDelayMs: 1000, reactionMs: 300 },
    ] } });
  resolve({ expiresAt: Date.now() + 180000 });
  await Promise.resolve();
  assert.equal(ui.snapshot().phase, "verified");
  assert.equal(ui.snapshot().remaining, 180000);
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
    } : { decodeMetrics: value => value },
  });
  const id = crypto.randomUUID();
  const startPresence = t.mock.fn(async () => ({ plan: ["close-eyes", "turn-left", "turn-right"], nonce: crypto.randomUUID() }));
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
    assert.match(browser, /id="camera-summary".*<details id="camera-details"><summary>Camera and privacy terms<.*id="consent-text"/s);
    const copy = html.match(/id="consent-text">([^<]+)/)[1].replaceAll("&#x27;", "\u0027");
    assert.equal(copy, "The camera is used only for this check. Video is processed on this computer and never leaves it. The SmartSpectra software checks its license with Presage's servers; video and images never leave this computer. The check measures a live presence signal. It cannot tell who you are or how well you are. For required checks, the companion sends the pass or fail result, challenge step names, sides, cue delays and reaction times, and completion time. You can cancel at any time.");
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
    events.emit("metrics", { face: { landmarks: Array.from({ length: 31 }, (_, i) => ({
      timestamp: i * 33334, value: [{ x: 1, y: 2 }],
    })) } });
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
  frame(0); turn(frame, .58);
  const completed = ui.snapshot().completed;
  assert.equal(ui.snapshot().challenge, "close-eyes");
  frame(33, { landmarks: [[.5, .4]] });
  assert.equal(ui.snapshot().challenge, "close-eyes");
  for (let i = 0; i < 10; i++) frame(100, { landmarks: [[.5, .4]] });
  assert.equal(ui.snapshot().challenge, "turn");
  assert.deepEqual(ui.snapshot().completed, completed);
  const { guidePrompt } = require("../dist/ui/Guide");
  assert.equal(guidePrompt(ui.snapshot()), "Hold still. Wait for the tone.");
  frame(1000);
  assert.equal(guidePrompt(ui.snapshot()), "Turn right");
  frame(200, { x: .42 });
  assert.equal(guidePrompt(ui.snapshot()), "Hold until the next tone");
  frame(500, { x: .42 });
  assert.equal(guidePrompt(ui.snapshot()), "Face forward");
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

test("closure cues tone and voice at 1000 ms and passes only on reopening", async t => {
  const { Guide } = require("../dist/ui/Guide");
  const React = require("react");
  const events = [];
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
  const { ui, frame } = await setup(t, true, 0);
  const start = Date.now();
  let opening = false;
  ui.subscribe(() => {
    const state = ui.snapshot();
    if (state.openEyes && !opening) Guide({ state, reduced: false });
    opening = state.openEyes;
  });
  frame(0); frame(999);
  assert.equal(ui.snapshot().closing, false);
  assert.deepEqual(events, []);
  frame(1);
  assert.equal(ui.snapshot().closing, true);
  assert.deepEqual(events, [["tone", 1000]]);
  frame(299);
  for (let i = 0; i < 33; i++) frame(i === 0 ? 1 : i % 3 === 0 ? 34 : 33, { detected: true });
  assert.deepEqual(events, [["tone", 1000], ["tone", 2300], ["Open your eyes", 2300]]);
  assert.equal(ui.snapshot().completed.length, 0);
  frame(234);
  assert.equal(ui.snapshot().completed[0].reactionMs, 300);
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
  frame(0); frame(1000); frame(299);
  for (let i = 0; i < 45; i++) frame(33, { left: i % 2 ? .54 : .56 });
  frame(33);
  assert.equal(ui.snapshot().completed.length, 0);
  assert.equal(ui.snapshot().openEyes, false);
});

test("no reopening fails three seconds after the cue even when frames stop", async t => {
  const { ui, frame } = await setup(t, true, 0);
  frame(0); frame(1000); frame(299);
  for (let i = 0; i <= 33; i++) frame(i === 0 ? 1 : i % 3 === 0 ? 34 : 33, { detected: true });
  t.mock.timers.tick(2899);
  assert.equal(ui.snapshot().challenge, "close-eyes");
  t.mock.timers.tick(1);
  assert.equal(ui.snapshot().retryMessage, "Open your eyes at the second tone.");
  assert.equal(ui.snapshot().completed.length, 0);
  assert.equal(ui.snapshot().attention, "ok");
});

test("requested two-second closure keeps attention ok through verification", async t => {
  const { ui, frame } = await setup(t, true, 0);
  hold(frame, 2000);
  turn(frame, .58);
  turn(frame, .42);
  assert.equal(ui.snapshot().attention, "ok");
  assert.equal(ui.snapshot().phase, "verified");
});

async function preflight(t, response = async () => ({ plan: ["close-eyes", "turn-left", "turn-right"], nonce: crypto.randomUUID(), approverName: "Alex" })) {
  t.mock.timers.enable({ apis: ["Date","setTimeout","setInterval"], now: 5000 });
  let emit;
  const startPresence = t.mock.fn(response);
  const signal = {
    start: t.mock.fn((callback, fail, opened) => { emit = callback; opened({ getVideoTracks: () => [] }); }),
    stopProcessing: t.mock.fn(), stop: t.mock.fn(),
  };
  const ui = new Controller({ rng: () => 0, mock: new MockSignal(), real: () => signal,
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
  return { ui, signal, startPresence, emit, sample: (fps, validationCode = 0) => emit({ fps, validationCode, landmarks: mesh(), pulseBpm: null }) };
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
  const html = require("react-dom/server").renderToStaticMarkup(require("react").createElement(
    require("../dist/ui/Camera").Camera, { controller: ui, state: ui.snapshot() }));
  assert.match(html, /Preview only/);
  assert.equal(require("../dist/ui/Guide").guidePrompt(ui.snapshot()),
    "The camera is sending too few frames (17 fps). Turn on a light facing you, or close other apps that use the camera.");
  ui.start();
  assert.equal(signal.stop.mock.callCount(), 1);
  assert.equal(ui.snapshot().phase, "consent");
  assert.equal(signal.start.mock.callCount(), 1);
  t.mock.timers.tick(45000);
  assert.equal(ui.snapshot().notice, "");
  assert.equal(signal.stop.mock.callCount(), 1);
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
  assert.equal(ui.snapshot().notice, "Can't see a face. Center your face in the frame.");
  assert.equal(startPresence.mock.callCount(), 0);
});

test("the SDK session cap stops a pending nonce request below the insight interval", async t => {
  const { SESSION_MS } = require("../dist/session");
  const { ui, sample, signal } = await preflight(t, () => new Promise(() => {}));
  sample(30);
  t.mock.timers.tick(require("../dist/session").SESSION_MS - 1);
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
  frame(9500, { code: 5 });
  assert.equal(require("../dist/ui/Guide").guidePrompt(ui.snapshot()), "Too dark. Turn on a light facing you.");
  frame(4800);
  turn(frame, .58);
  assert.equal(ui.snapshot().completed[0].reactionMs, 200);
  assert.equal(ui.snapshot().challenge, "close-eyes");
});

test("low light for five seconds fails with the spoken reason even during an eye step", async t => {
  const { ui, frame } = await setup(t, true, 0);
  frame(33, { code: 5 });
  frame(4999, { code: 5 });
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
  frame(0); turn(frame, .58);
  frame(100, { landmarks: [[.5,.4]] });
  for (let i = 0; i < 7; i++) frame(100, { code: 17 });
  frame(33, { landmarks: [] });
  assert.equal(ui.snapshot().challenge, "close-eyes");
  hold(frame);
  assert.equal(ui.snapshot().completed[1].action, "close-eyes");
});

test("missing face restarts the eye step once before the first cue", async t => {
  const { ui, frame } = await setup(t, true, 0);
  frame(33, { code: 1 });
  t.mock.timers.tick(1001);
  assert.equal(ui.snapshot().phase, "waiting");
  assert.equal(ui.snapshot().reason, "face_lost");
  t.mock.timers.tick(1001);
  assert.equal(ui.snapshot().phase, "idle");
});

test("one marginal frame is tolerated but an invalid mesh breaks the closed run", async t => {
  const { ui, frame } = await setup(t, true, 0);
  frame(0); frame(1000); frame(100);
  for (let i = 0; i < 5; i++) frame(100, { left: .3 });
  frame(33, { landmarks: [[.5,.4]] });
  for (let i = 0; i < 4; i++) frame(100, { left: .3 });
  assert.equal(ui.snapshot().openEyes, false);
  frame(100, { left: .56 });
  for (let i = 0; i < 7; i++) frame(100, { left: .3 });
  assert.equal(ui.snapshot().openEyes, true);
});

test("one fixed replay passes fewer than 2 percent of 200 random plans", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  // One synthetic recording at 25 fps, with a continuous fresh signal.
  // No frame, direction or timestamp is chosen in response to a prompt.
  const recording = Array.from({ length: 201 }, (_, i) => {
    const ms = i * 40;
    const closed = ms >= 1320 && ms < 2640;
    const x = ms >= 3960 && ms < 4800 ? .58 : ms >= 6120 && ms < 6960 ? .42 : .5;
    return { fps: 25, frameWidth: 640, landmarks: mesh(closed ? .2 : 1, undefined, x),
      landmarkTimestamp: (ms + 3000) * 1000, validationCode: 0, freshPulse: true, pulseBpm: 72 };
  });
  async function replay(...draws) {
    const rng = () => draws.shift() ?? 0;
    let emit;
    const ui = new Controller({ mock: { stop() {} }, rng,
      real: () => ({ start(fn) { emit = fn; }, stop() {} }) });
    ui.configure({ realAvailable: true });
    ui.selectReal(true);
    ui.start();
    await ui.continueCheck();
    const origin = Date.now();
    countdown(t, emit, { validationCode: 0, pulseBpm: null });
    for (const sample of recording) {
      t.mock.timers.tick(40);
      emit({ ...sample, landmarkTimestamp: origin * 1000 + sample.landmarkTimestamp });
    }
    const passed = ui.snapshot().phase === "verified";
    ui.close();
    return passed;
  }
  assert.equal(await replay(0, 0, 0, 0), true, "aligned control must verify");
  assert.equal(await replay(0, .99, 0, 0), false, "same plan with late tone");
  assert.equal(await replay(0, 0, 0, 0, 0, .99), false, "same plan with late final turn cue");
  let seed = 12345;
  const rng = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  let passes = 0;
  for (let i = 0; i < 200; i++) if (await replay(...Array.from({ length: 7 }, rng))) passes++;
  t.diagnostic(`${passes}/200 fixed replays passed`);
  assert.ok(passes / 200 < .02);
});

test("selected virtual camera is refused before a nonce unless both debug flags are set", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 10000 });
  for (const [debug, allowVirtualCamera, label, allowed] of [
    [false, false, "fake_device_0", false],
    [false, true, "OBS camera", false],
    [true, false, "DroidCam", false],
    [true, true, "fake_device_0", true],
    [false, false, "USB camera", true],
    [false, false, "OBSBOT Tiny 2", true],
    [false, false, "Community Camera", true],
    ...["OBS Virtual Camera", "OBS-Camera", "ManyCam", "Snap Camera", "e2eSoft VCam",
      "Unity Video Capture", "OBSBOT Virtual Camera", "Fake Camera"].map(label => [false, false, label, false]),
  ]) {
    const window = {};
    const events = new (require("node:events").EventEmitter)();
    const track = { stop: t.mock.fn(), getSettings: () => ({ deviceId: "chosen" }),
      label: label === "fake_device_0" ? label : "" };
    const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
    const enumerateDevices = t.mock.fn(async () => [
      { kind: "videoinput", deviceId: "other", label: "ManyCam" },
      { kind: "videoinput", deviceId: "chosen", label: track.label ? "" : label },
    ]);
    const useMediaStream = t.mock.fn();
    require("node:vm").runInNewContext(require("node:fs").readFileSync(require.resolve("../dist/smartspectra"), "utf8"), {
      window, exports: {}, navigator: { mediaDevices: { enumerateDevices, getUserMedia: async () => stream } },
      require: name => name.endsWith("/renderer") ? {
        MetricType: {}, SmartSpectraSDK: class {
          on = events.on.bind(events);
          useMediaStream = useMediaStream;
          start() {}
          destroy() { events.removeAllListeners(); }
        },
      } : { decodeMetrics: value => value },
    });
    const startPresence = t.mock.fn(async () => ({ limited: true }));
    const ui = new Controller({ mock: new MockSignal(), real: window.createRealSignal, presence: { startPresence } });
    ui.configure({ realAvailable: true, debug, allowVirtualCamera });
    ui.review({ id: crypto.randomUUID(), requirePresence: true });
    ui.selectReal(true);
    t.mock.timers.tick(3000);
    ui.start();
    await ui.continueCheck();
    assert.equal(enumerateDevices.mock.callCount(), 1);
    assert.equal(useMediaStream.mock.callCount(), Number(allowed));
    if (allowed) {
      const html = require("react-dom/server").renderToStaticMarkup(require("react").createElement(
        require("../dist/ui/App").App, { controller: ui }));
      assert.equal(html.includes("Virtual camera allowed (debug)"), debug && allowVirtualCamera);
      require("./eye-frames.cjs").preview(ui);
    } else {
      assert.equal(ui.snapshot().notice, "This camera looks like a virtual camera. Use your computer's built-in or USB camera.");
      assert.equal(track.stop.mock.callCount(), 1);
    }
    events.emit("validationStatus", 0);
    events.emit("metrics", { face: { landmarks: Array.from({ length: 31 }, (_, i) => ({
      timestamp: i * 33334, value: [{ x: 1, y: 2 }],
    })) } });
    assert.equal(startPresence.mock.callCount(), Number(allowed));
    ui.close();
  }
});

test("idle failed preview releases the camera at 45 seconds", async t => {
  const { ui, signal, sample } = await preflight(t);
  sample(12, 5);
  t.mock.timers.tick(6000);
  assert.match(ui.snapshot().notice, /^Too dark/);
  t.mock.timers.tick(require("../dist/session").SESSION_MS - 1);
  assert.equal(signal.stop.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(signal.stop.mock.callCount(), 1);
  assert.equal(ui.snapshot().stream, null);
  assert.equal(ui.snapshot().previewOnly, false);
  assert.equal(ui.snapshot().notice, "Camera turned off. Press Start check to try again.");
});

test("code zero without landmarks cannot spend a nonce", async t => {
  const { ui, startPresence, emit } = await preflight(t);
  emit({ validationCode: 0, fps: 30 });
  t.mock.timers.tick(6000);
  assert.equal(startPresence.mock.callCount(), 0);
  assert.equal(ui.snapshot().notice, "Can't see a face. Center your face in the frame.");
});

for (const rate of [16, 25]) test(`SDK ${rate} fps takes precedence over preview`, async t => {
  const { ui, startPresence, emit } = await preflight(t);
  for (let i = 0; i <= rate; i++) {
    emit({ landmarks: mesh(), validationCode: 0, landmarkTimestamp: i * 1e6 / rate });
    if (i === 1) require("./eye-frames.cjs").preview(ui, rate === 16 ? 30 : 10);
  }
  assert.equal(startPresence.mock.callCount(), Number(rate >= 24));
  assert.equal(ui.snapshot().fps, rate);
});

test("eye calibration waits 500 ms after not-forward validation", async t => {
  const { ui, frame } = await setup(t);
  const calibrate = t.mock.method(ui.eyes, "calibrate");
  frame(10, { code: 17 });
  frame(499);
  assert.equal(calibrate.mock.callCount(), 0);
  frame(1);
  assert.equal(calibrate.mock.callCount(), 1);
});

test("ordinary throttling gives a short retry message", async t => {
  const { ui, sample } = await preflight(t, async () => ({ limited: false }));
  sample(30);
  await Promise.resolve();
  assert.equal(ui.snapshot().notice, "PulseGate is busy. Try again in a moment.");
});

test("SDK offset clamps both ends and reports clamping only in debug mode", t => {
  const { Tone } = require("../dist/ui/tone");
  const log = t.mock.method(console, "debug", () => {});
  for (const [gap, expected] of [[-10, 0], [0, 0], [400, 400], [500, 400]]) {
    const tone = new Tone();
    tone.observe(1000, 1600);
    tone.observe(1000, 1000 + gap);
    assert.equal(tone.play(2000, 2000), 2000 + expected);
    assert.equal(log.mock.callCount(), 0);
    assert.equal(tone.play(2000, 2000, true), 2000 + expected);
    assert.deepEqual(log.mock.calls[0].arguments, [expected, 0]);
    assert.equal(log.mock.callCount(), gap === expected ? 1 : 2);
    if (gap !== expected) assert.match(log.mock.calls[1].arguments[0], /clamped/);
    log.mock.resetCalls();
  }
});

test("Web Audio output time maps onto the newest SDK capture before turn onset", async t => {
  const starts = [];
  globalThis.AudioContext = class {
    currentTime = 2;
    outputLatency = .04;
    getOutputTimestamp() { return { contextTime: 1.875, performanceTime: 1000 }; }
    createOscillator() {
      return { frequency: {}, connect: node => node, start: ms => starts.push(ms), stop() {} };
    }
    createGain() {
      return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } };
    }
  };
  t.after(() => { delete globalThis.AudioContext; });
  const log = t.mock.method(console, "debug", () => {});
  let gap = 180;
  t.mock.getter(performance, "timeOrigin", () => 4180);
  t.mock.method(performance, "now", () => Date.now() + gap - performance.timeOrigin);
  const { ui, frame } = await setup(t);
  ui.configure({ realAvailable: true, debug: true });
  gap = 80;
  frame(0);
  gap = 180;
  frame(1000);
  assert.deepEqual(starts, [2]);
  assert.deepEqual(log.mock.calls[0].arguments, [80, 40]);
  frame(505, { x: .58 });
  frame(500, { x: .58 });
  frame(425);
  assert.equal(ui.snapshot().completed[0].reactionMs, 300);
});

test("a pre-cue face loss restarts locally with the same nonce and completed steps", async t => {
  const { ui, startPresence, sample, emit } = await preflight(t, async () =>
    ({ nonce: crypto.randomUUID(), plan: ["turn-left", "turn-right", "close-eyes"] }));
  const finish = t.mock.method(ui.sources.presence, "finishPresence");
  sample(30);
  await Promise.resolve();
  countdown(t, emit, { validationCode: 0, pulseBpm: null });
  sample(30, 1);
  t.mock.timers.tick(1001);
  assert.equal(ui.snapshot().reason, "face_lost");
  sample(30);
  assert.equal(ui.snapshot().challenge, "turn");
  assert.equal(ui.snapshot().reason, null);
  assert.equal(startPresence.mock.callCount(), 1);
  assert.equal(finish.mock.callCount(), 0);
  sample(30, 1);
  t.mock.timers.tick(1001);
  assert.equal(ui.snapshot().reason, "face_lost");
  assert.equal(finish.mock.callCount(), 1);
});

test("drift and movement away hold the cue at most three seconds", async t => {
  const { ui, frame } = await setup(t);
  frame(0);
  for (let i = 0; i < 30; i++) {
    frame(100, { x: i % 2 ? .46 : .42 });
    assert.equal(require("../dist/ui/Guide").guidePrompt(ui.snapshot()), "Hold still");
  }
  frame(100, { x: .44 });
  assert.equal(ui.snapshot().turnNow, true);
  assert.equal(ui.snapshot().reason, null);
});

test("mid-step low fps shows neutral guidance and its own failure code", async t => {
  const { ui, frame } = await setup(t);
  frame(33, { code: 11 });
  const prompt = require("../dist/ui/Guide").guidePrompt(ui.snapshot());
  assert.match(prompt, /too few frames/);
  assert.doesNotMatch(prompt, /dark/i);
  t.mock.timers.tick(5000);
  assert.equal(ui.snapshot().notice, prompt);
  assert.equal(ui.snapshot().reason, "low_fps");
});

for (const eye of [true, false]) {
  test(`late ${eye ? "closure" : "return"} retries three times, then fails`, async t => {
    const { ui, frame } = await setup(t, true, eye ? 0 : .5);
    const miss = () => {
      frame(33);
      frame(1000);
      if (!eye) {
        frame(250, { x: .58 });
        frame(500, { x: .58 });
      }
      frame(2001);
    };
    for (let i = 0; i < 3; i++) {
      miss();
      assert.equal(ui.snapshot().phase, "waiting");
      assert.equal(ui.snapshot().reason, "too_slow");
      assert.equal(ui.snapshot().completed.length, 0);
      t.mock.timers.tick(1500);
    }
    miss();
    assert.equal(ui.snapshot().phase, "idle");
    assert.equal(ui.snapshot().reason, "too_slow");
    assert.match(ui.snapshot().notice, /too long/);
  });
}

for (const early of [true, false]) {
  test(`${early ? "early turn" : "late return"} keeps the nonce until the fourth miss`, async t => {
    const nonce = crypto.randomUUID();
    const { ui, startPresence, sample, emit } = await preflight(t, async () =>
      ({ nonce, plan: ["turn-left", "turn-right", "close-eyes"] }));
    const finish = t.mock.method(ui.sources.presence, "finishPresence");
    sample(30);
    await Promise.resolve();
    countdown(t, emit, { validationCode: 0, pulseBpm: null });
    const frame = (ms, x = .5) => {
      t.mock.timers.tick(ms);
      emit({ fps: 30, validationCode: 0, frameWidth: 640, landmarks: mesh(1, 1, x), landmarkTimestamp: Date.now() * 1000 });
    };
    const miss = () => {
      frame(33);
      frame(1000);
      frame(early ? 199 : 200, .58);
      if (!early) {
        frame(500, .58);
        frame(2001);
      }
    };
    for (let i = 0; i < 3; i++) {
      miss();
      assert.equal(ui.snapshot().phase, "waiting");
      assert.equal(finish.mock.callCount(), 0);
      t.mock.timers.tick(1500);
    }
    miss();
    assert.equal(startPresence.mock.callCount(), 1);
    assert.equal(finish.mock.callCount(), 1);
    assert.equal(finish.mock.calls[0].arguments[0].nonce, nonce);
    assert.equal(ui.snapshot().reason, early ? "anticipated_turn" : "too_slow");
  });
}

test("relaxing beyond 3% prompts a hold and still allows a fresh return", async t => {
  const { ui, frame } = await setup(t);
  const { guidePrompt } = require("../dist/ui/Guide");
  frame(0);
  frame(1000);
  frame(250, { x: .60 });
  frame(300, { x: .57 });
  assert.equal(guidePrompt(ui.snapshot()), "Hold until the next tone");
  frame(100, { x: .56 });
  assert.equal(guidePrompt(ui.snapshot()), "Hold the turn");
  frame(100, { x: .56 });
  assert.equal(guidePrompt(ui.snapshot()), "Face forward");
  frame(1000);
  assert.equal(ui.snapshot().completed.length, 1);
});

test("a late closure can recover without repeating the previous turn", async t => {
  const { ui, frame } = await setup(t);
  frame(0);
  turn(frame, .58);
  frame(33);
  frame(1000);
  frame(2001);
  t.mock.timers.tick(1500);
  hold(frame);
  assert.deepEqual(ui.snapshot().completed.map(step => step.action), ["turn-left", "close-eyes"]);
});

test("switching during an eye retry stops the camera and requires new consent and preflight", async t => {
  const { ui, sample, emit, startPresence, signal } = await preflight(t, async () => ({
    nonce: crypto.randomUUID(), plan: ["close-eyes", "turn-left", "turn-right"],
  }));
  const finish = t.mock.method(ui.sources.presence, "finishPresence");
  sample(30);
  await Promise.resolve();
  countdown(t, emit, { validationCode: 0, pulseBpm: null });
  const frame = left => emit({ fps: 30, validationCode: 0, frameWidth: 640, landmarks: mesh(left), landmarkTimestamp: Date.now() * 1000 });
  frame(1);
  t.mock.timers.tick(1000);
  frame(.2);
  assert.match(renderApp(ui), /Wearing glasses\? Switch to head turns/);
  ui.switchToTurns();
  t.mock.timers.tick(2000);
  assert.equal(finish.mock.calls[0].arguments[0].result.attention, "low");
  assert.equal(ui.snapshot().phase, "consent");
  assert.equal(signal.stop.mock.callCount(), 1);
  assert.equal(signal.start.mock.callCount(), 1);
  await ui.continueCheck();
  assert.equal(startPresence.mock.callCount(), 1);
  sample(30);
  assert.deepEqual(startPresence.mock.calls[1].arguments, [startPresence.mock.calls[0].arguments[0], true]);
});
