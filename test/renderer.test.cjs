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
