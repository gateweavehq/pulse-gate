import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const site = new URL("../site/", import.meta.url);
const staging = new URL("../site-staging/", import.meta.url);
const read = (file, output = site) => readFileSync(new URL(file, output), "utf8");
execFileSync(process.execPath, ["scripts/build-site.cjs"], { cwd: new URL("../", import.meta.url) });

for (const [host, output, required] of [
  ["marketing", site, ["example.js", "logo-wordmark.svg"]],
  ["staging", staging, ["app.js", "sw.js", "staging/sw.js"]],
]) {
  test(host + " root page and its assets are present in the deployment", () => {
    const files = readdirSync(output, { recursive: true }).map(name => String(name).replaceAll("\\", "/"));
    for (const file of [...required, "index.html", "styles.css", "logo-light.svg", "fonts/dm-sans.woff2",
      "fonts/fraunces.woff2", "fonts/dm-sans-LICENSE.txt", "fonts/fraunces-LICENSE.txt", "_headers"]) {
      assert.ok(files.includes(file), file);
    }
    const html = read("index.html", output);
    if (host === "staging") assert.match(html, /<h1>Review an approval<\/h1>/);
    assert.doesNotMatch(html, /<style\b|\s(?:style|on\w+)\s*=/i);
    for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(script[1], /\bsrc="\/[^"]+"/);
      assert.equal(script[2].trim(), "");
    }
    for (const [, asset] of html.matchAll(/(?:href|src)="\/([^"]+)"/g)) {
      assert.ok(files.includes(asset), asset);
    }
  });
}

test("each matching path serves a single copy of each expected header", () => {
  const base = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  const paths = [[site, "/"], [staging, "/"], [staging, "/styles.css"], [staging, "/app.js"],
    [staging, "/sw.js"], [staging, "/staging/sw.js"]];
  for (const [output, path] of paths) {
    const headers = {};
    let matches = false;
    for (const line of read("_headers", output).split("\n")) {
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
      "content-security-policy": [base + (output === staging ? "; worker-src 'self'; manifest-src 'self'" : "")],
      "permissions-policy": ["camera=(), microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)"],
      "referrer-policy": ["no-referrer"],
      "x-content-type-options": ["nosniff"],
      ...(path.endsWith("/sw.js") && { "cache-control": ["no-cache"] }),
    }, path);
  }
});

test("approval manifest points to installable PNG icons in the built site", () => {
  const { icons, ...settings } = JSON.parse(read("manifest.webmanifest", staging));
  assert.deepEqual(settings, {
    name: "PulseGate Staging", short_name: "PulseGate", start_url: "/#pending", scope: "/",
    display: "standalone", theme_color: "#f7f5f1", background_color: "#f7f5f1",
    shortcuts: [{ name: "Waiting requests", url: "/#pending" }],
  });
  assert.deepEqual(icons.map(icon => [icon.sizes, icon.purpose ?? "any"]).sort(),
    [["192x192", "any"], ["512x512", "any"], ["512x512", "maskable"]]);
  for (const icon of icons) {
    assert.equal(icon.type, "image/png");
    const png = readFileSync(new URL(icon.src, staging));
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

test("built approval page fits safe areas and keeps decision buttons within reach", () => {
  const css = read("styles.css", staging);
  assert.match(read("index.html", staging), /name="viewport" content="[^"]*viewport-fit=cover/);
  for (const selector of ["#tabs", ".action-bar"]) {
    const bar = css.split(".approve-app " + selector + " {")[1].split("}")[0];
    assert.match(bar, /position: fixed/);
    assert.match(bar, /env\(safe-area-inset-bottom\)/);
  }
  for (const [selector, minimum] of [["button", 48], [".action-bar button", 56]]) {
    const block = css.split(".approve-app " + selector)[1].split("}")[0];
    assert.ok(Number(block.match(/min-height: (\d+)px/)[1]) >= minimum);
  }
});

test("staging sets light and dark theme colors and uses two columns on desktop", () => {
  const html = read("index.html", staging);
  assert.match(html, /name="theme-color" content="#f7f5f1" media="\(prefers-color-scheme: light\)"/);
  assert.match(html, /name="theme-color" content="#181c19" media="\(prefers-color-scheme: dark\)"/);
  const desktop = read("styles.css", staging).split("@media (min-width: 960px)")[1];
  assert.match(desktop, /\.approve-app #tabs \{[^}]*flex-direction: column/);
  assert.match(desktop, /\.approve-app \.workspace \{[^}]*grid-template-columns: minmax\([^)]+\) minmax\(/);
});
