import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const site = new URL("../site/", import.meta.url);
const read = file => readFileSync(new URL(file, site), "utf8");
execFileSync(process.execPath, ["scripts/build-site.cjs"], { cwd: new URL("../", import.meta.url) });

test("site contains the pages, scripts, local fonts, licences and brand assets", () => {
  const files = readdirSync(site, { recursive: true }).map(name => String(name).replaceAll("\\", "/"));
  for (const file of ["index.html", "styles.css", "example.js", "staging/index.html", "staging/app.js",
    "logo-light.svg", "logo-wordmark.svg", "fonts/dm-sans.woff2", "fonts/fraunces.woff2",
    "fonts/dm-sans-LICENSE.txt", "fonts/fraunces-LICENSE.txt", "_headers"]) {
    assert.ok(files.includes(file), file);
  }
  for (const file of files.filter(name => name.endsWith(".html"))) {
    const html = read(file);
    assert.doesNotMatch(html, /<style\b|\s(?:style|on\w+)\s*=/i);
    for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(script[1], /\bsrc="\/[^"]+"/);
      assert.equal(script[2].trim(), "");
    }
    for (const [, asset] of html.matchAll(/(?:href|src)="\/([^"]+)"/g)) {
      assert.ok(files.includes(asset), asset);
    }
  }
});

test("both asset routes enforce the site security headers", () => {
  const policy = [
    "Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy: no-referrer",
    "X-Content-Type-Options: nosniff",
    "Permissions-Policy: camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)",
  ];
  const blocks = read("_headers").trim().split(/\n\s*\n/).map(block => block.split("\n").map(line => line.trim()));
  assert.deepEqual(blocks, [["/*", ...policy], ["/staging/*", ...policy]]);
});

test("homepage example switches between both decisions", () => {
  const nodes = new Map();
  for (const [, id] of read("index.html").matchAll(/ id="([^"]+)"/g)) {
    nodes.set(id, { addEventListener(type, handler) { this[type] = handler; } });
  }
  vm.runInNewContext(read("example.js"), { document: { getElementById: id => nodes.get(id) } });
  for (const [button, outcome] of [["approve", "Approved"], ["reject", "Rejected"], ["approve", "Approved"]]) {
    nodes.get(button).click();
    assert.ok(nodes.get("state").textContent.startsWith(outcome));
  }
});
