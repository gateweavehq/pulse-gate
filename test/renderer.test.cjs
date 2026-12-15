const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createElement } = require("react");
const { renderToString } = require("react-dom/server");
const { App } = require("../dist/ui/App");
const { Controller } = require("../dist/ui/controller");

const render = controller => renderToString(createElement(App, { controller }));

test("Approve button is disabled before the pulse lock", () => {
  const html = render(new Controller({ mock: {} }));
  const button = html.match(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*?Approve<\/button>/)?.[0];
  assert.ok(button);
  assert.match(button, /\sdisabled=""/);
});

test("real switch is disabled when real measurement is unavailable", () => {
  const controller = new Controller({ mock: {}, real() {} });
  controller.configure({ realAvailable: false });
  const html = render(controller);
  assert.match(html, /Real measurement unavailable/);
  const control = html.match(/<[^>]+role="switch"[^>]*>/)?.[0];
  assert.ok(control);
  assert.match(control, /aria-disabled="true"/);
  assert.match(control, /aria-checked="false"/);
});

test("verified shows the camera-off status, countdown and enabled Approve in the motion-aware view", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  let emit;
  const controller = new Controller({ mock: {
    start(callback) { emit = callback; }, stop() {},
  } });
  controller.start();
  await controller.continueCheck();
  for (let i = 0; i < 10; i++) {
    if (i) t.mock.timers.tick(1000);
    emit({ freshPulse: true, pulseBpm: 72, validationCode: 0, breathRate: null, waveform: 0 });
  }
  const html = render(controller);
  assert.match(html, /Camera off · live presence signal detected/);
  assert.match(html, /Approval expires in/);
  assert.match(html, /class="presence-motion" data-phase="verified"/);
  const approve = html.match(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*?Approve<\/button>/)?.[0];
  assert.ok(approve);
  assert.doesNotMatch(approve, /\sdisabled=/);
  controller.close();
});

test("real proposal shows its summary and gates QR handoff on verification", () => {
  const { StagingConfirmation } = require("../dist/ui/StagingConfirmation");
  const proposal = { id: "proposal", approverName: "Alex", summary: "Send €12.34 to vendor@gateweave.com (test only)",
    args: { amountMinor: 1234, recipient: "vendor@gateweave.com" }, expiresAt: Date.now() + 60000 };
  const large = renderToString(createElement(StagingConfirmation, {
    proposal: { ...proposal, args: { ...proposal.args, amountMinor: 490000 } }, waiting: 0, status: "pending", dismiss() {}, verified: false,
  }));
  assert.match(large, /€4,900.00/);
  const card = verified => renderToString(createElement(StagingConfirmation, {
    proposal, waiting: 2, status: "pending", dismiss() {}, verified,
  }));
  assert.match(card(false), /aria-label="Send €12.34 to vendor@gateweave.com \(test only\)"/);
  assert.match(card(false), />Agent request: (<!-- -->)?Send €12.34 to vendor@gateweave.com \(test only\)</);
  assert.match(card(false), /class="request-amount">€12.34</);
  assert.match(card(false), /class="request-recipient">.*vendor@gateweave.com</);
  assert.doesNotMatch(card(false), /Approve as|Open approval page/);
  assert.match(card(true), /Approve as Alex.*Open approval page.*Or scan with the phone signed in as Alex.*Reject on the approval page/s);
});

test("spoken guide respects persistent mute and skips unavailable speech", t => {
  const { guidePrompt, speak, saveVoiceMuted, voiceMuted } = require("../dist/ui/Guide");
  const saved = new Map();
  const spoken = [];
  const names = ["localStorage", "speechSynthesis", "SpeechSynthesisUtterance"];
  const originals = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  t.after(() => names.forEach((name, i) => {
    if (originals[i]) Object.defineProperty(globalThis, name, originals[i]);
    else delete globalThis[name];
  }));
  Object.defineProperty(globalThis, "localStorage", { configurable: true,
    value: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) } });
  assert.equal(voiceMuted(), false);
  speak("Close your eyes", false);
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  globalThis.speechSynthesis = { cancel() {}, speak(message) { spoken.push(message.text); } };
  function sequence() {
    for (const state of [{ challenge: "close-eyes" }, { challenge: "close-eyes", closing: true }, { challenge: "close-eyes", openEyes: true }, { challenge: "turn-left" }, { challenge: "turn-left", turnNow: true },
      { challenge: "turn-left", returning: true }, { challenge: "turn-right", turnNow: true }, { completed: [{}, {}, {}] }]) {
      speak(guidePrompt({ phase: "waiting", completed: [], ...state }), voiceMuted());
    }
  }
  saveVoiceMuted(true);
  const { Guide } = require("../dist/ui/Guide");
  assert.match(renderToString(createElement(Guide, { state: { phase: "consent", completed: [] } })), /aria-label="Unmute voice"/);
  sequence();
  assert.deepEqual(spoken, []);
  const cue = { phase: "waiting", completed: [], challenge: "turn-right", turnNow: true };
  assert.match(renderToString(createElement(Guide, { state: cue })), /aria-live="assertive">Turn right/);
  saveVoiceMuted(false);
  assert.doesNotMatch(renderToString(createElement(Guide, { state: cue })), /aria-live="assertive">Turn right/);
  sequence();
  assert.deepEqual(spoken, ["Close your eyes at the tone, open them at the next tone.", "Close your eyes", "Open your eyes", "Hold still. Wait for the tone.", "Turn left", "Face forward", "Turn right", "Done"]);
});

test("reduced motion keeps static cues, sound waves and mute control", t => {
  const controller = new Controller({ mock: {} });
  const state = { ...controller.snapshot(), phase: "waiting", challenge: "close-eyes", closing: true };
  controller.snapshot = () => state;
  assert.match(render(controller), /animate-guide/);
  globalThis.matchMedia = () => ({ matches: true });
  t.after(() => { delete globalThis.matchMedia; });
  const html = render(controller);
  assert.doesNotMatch(html, /animate-guide|presence-motion/);
  assert.match(html, /lucide-eye-closed/);
  assert.match(html, /lucide-audio-lines/);
  assert.match(html, /aria-live="assertive">Close your eyes</);
  assert.match(html, /Mute voice/);
  assert.match(html.split("<details")[0], /Close your eyes/);
  state.challenge = null;
  state.countdown = 3;
  assert.match(render(controller), /<b aria-hidden="true">3<\/b>/);
  assert.match(render(controller), /Watch the camera\.<br\/>When you hear the tone, do what the screen says\./);
  state.countdown = 0;
  state.challenge = "turn-right";
  assert.match(render(controller), /Hold still. Wait for the tone/);
  assert.doesNotMatch(render(controller), /lucide-arrow-left/);
  state.turnNow = true;
  assert.match(render(controller), /lucide-arrow-left/);
  assert.match(render(controller), /aria-live="assertive">Turn right<.*data-cue="true"/);
  assert.match(render(controller), /data-right="true"/);
});

test("glasses option persists and switching after a miss returns to consent", t => {
  const values = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true,
    value: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) } });
  t.after(() => original ? Object.defineProperty(globalThis, "localStorage", original) : delete globalThis.localStorage);
  const ui = new Controller({ mock: {} });
  assert.match(render(ui), /Head turns only \(better with glasses\)/);
  ui.update({ offerTurns: true });
  assert.match(render(ui), /Wearing glasses\? Switch to head turns/);
  ui.switchToTurns();
  assert.equal(ui.snapshot().phase, "consent");
  const next = new Controller({ mock: {} });
  assert.equal(next.snapshot().turnsOnly, true);
  next.setTurnsOnly(false);
  assert.equal(new Controller({ mock: {} }).snapshot().turnsOnly, false);
});
