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

test("each matching path serves a single copy of each expected header", () => {
  const base = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  for (const path of ["/", "/styles.css", "/staging/", "/staging/app.js", "/staging/sw.js"]) {
    const headers = {};
    let matches = false;
    for (const line of read("_headers").split("\n")) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      if (line.startsWith("/")) {
        matches = line.endsWith("*") ? path.startsWith(line.slice(0, -1)) : path === line;
      } else if (matches) {
        const directive = line.trim();
        if (directive.startsWith("! ")) {
          delete headers[directive.slice(2).toLowerCase()];
        } else {
          const [key, value] = directive.split(/: (.*)/);
          (headers[key.toLowerCase()] ??= []).push(value);
        }
      }
    }
    assert.deepEqual(headers, {
      "content-security-policy": [base + (path.startsWith("/staging/") ? "; worker-src 'self'; manifest-src 'self'" : "")],
      "permissions-policy": ["camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)"],
      "referrer-policy": ["no-referrer"],
      "x-content-type-options": ["nosniff"],
      ...(path === "/staging/sw.js" && { "cache-control": ["no-cache"] }),
    }, path);
  }
});

test("approval manifest points to installable PNG icons in the built site", () => {
  const { icons, ...settings } = JSON.parse(read("staging/manifest.webmanifest"));
  assert.deepEqual(settings, {
    name: "PulseGate Approvals", short_name: "PulseGate", start_url: "/staging/", scope: "/staging/",
    display: "standalone", theme_color: "#0b7a45", background_color: "#f7f5f1",
  });
  assert.deepEqual(icons.map(icon => [icon.sizes, icon.purpose ?? "any"]).sort(),
    [["192x192", "any"], ["512x512", "any"], ["512x512", "maskable"]]);
  for (const icon of icons) {
    assert.equal(icon.type, "image/png");
    const png = readFileSync(new URL(icon.src, new URL("staging/", site)));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16) + "x" + png.readUInt32BE(20), icon.sizes);
  }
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
