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
  for (let i = 0; i < 3; i++) {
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
  const proposal = { id: "proposal", summary: "Send €12.34 to vendor@gateweave.com (test only)",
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
  assert.doesNotMatch(card(false), /Scan with your phone|Open on this computer/);
  assert.match(card(true), /Approve with your passkey/);
  assert.match(card(true), /Scan with your phone/);
  assert.match(card(true), /Open on this computer/);
});
