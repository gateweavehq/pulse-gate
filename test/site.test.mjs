import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { consentSummary, consentText } from "../shared/consent.cjs";
import vm from "node:vm";
import clipCopy from "../shared/clip-copy.cjs";

const site = new URL("../site/", import.meta.url);
const staging = new URL("../site-staging/", import.meta.url);
const read = (file, output = site) => readFileSync(new URL(file, output), "utf8");
execFileSync(process.execPath, ["scripts/build-site.cjs"], { cwd: new URL("../", import.meta.url) });

for (const [host, output, required] of [
  ["marketing", site, ["example.js", "logo-wordmark.svg", "fonts/inter-LICENSE.txt", "fonts/plus-jakarta-sans-LICENSE.txt"]],
  ["staging", staging, ["app.js", "vision/vision_bundle.mjs", "vision/blaze_face_short_range.tflite",
    "vision/vision_wasm_internal.js", "vision/vision_wasm_internal.wasm",
    "vision/vision_wasm_nosimd_internal.js", "vision/vision_wasm_nosimd_internal.wasm", "sw.js", "staging/sw.js", "fonts/dm-sans.woff2",
    "fonts/fraunces.woff2", "fonts/dm-sans-LICENSE.txt", "fonts/fraunces-LICENSE.txt"]],
]) {
  test(host + " root page and its assets are present in the deployment", () => {
    const files = readdirSync(output, { recursive: true }).map(name => String(name).replaceAll("\\", "/"));
    for (const file of [...required, "index.html", "styles.css", "logo-light.svg", "_headers"]) {
      assert.ok(files.includes(file), file);
    }
    for (const page of host === "marketing" ? ["index.html", "privacy.html"] : ["index.html"]) {
      const html = read(page, output);
      if (host === "staging") assert.match(html, /<h1>Review an approval<\/h1>/);
      assert.doesNotMatch(html, /<style\b|\s(?:style|on\w+)\s*=/i);
      for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        if (host === "marketing" && script[1].trim() === 'type="application/ld+json"') {
          JSON.parse(script[2]);
          continue;
        }
        assert.match(script[1], /\bsrc="\/[^"]+"/);
        assert.equal(script[2].trim(), "");
      }
      for (const [, asset] of html.matchAll(/(?:href|src)="\/([^"]+)"/g)) {
        assert.ok(files.includes(host === "marketing" && (asset === "privacy" || asset === "beta") ? asset + ".html" : asset), asset);
      }
    }
  });
}

test("each matching path serves a single copy of each expected header", () => {
  const base = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  const paths = [[site, "/"], [site, "/privacy"], [staging, "/"], [staging, "/vision/vision_bundle.mjs"],
    [staging, "/vision/vision_wasm_internal.wasm"], [staging, "/vision/vision_wasm_nosimd_internal.wasm"], [staging, "/styles.css"], [staging, "/app.js"],
    [staging, "/sw.js"], [staging, "/staging/sw.js"]];
  for (const [output, path] of paths) {
    const headers = {};
    let matches = false;
    for (const line of read("_headers", output).split(/\r?\n/)) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      if (line.startsWith("/")) {
        matches = line.endsWith("*") ? path.startsWith(line.slice(0, -1)) : path === line;
      } else if (matches) {
        const directive = line.trim();
        if (directive.startsWith("! ")) {
          delete headers[directive.slice(2).toLowerCase()];
        } else {
          const [key, value] = directive.split(/: (.*)/);
          headers[key.toLowerCase()] ??= [];
          headers[key.toLowerCase()].push(value);
        }
      }
    }
    assert.deepEqual(headers, {
      "content-security-policy": [(output === staging && path === "/"
        ? base.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'") : base) + (output === staging ? "; worker-src 'self'; manifest-src 'self'" : "")],
      "permissions-policy": [`camera=${output === staging ? "(self)" : "()"}, microphone=(), geolocation=(), publickey-credentials-get=(self), publickey-credentials-create=(self)`],
      "referrer-policy": ["no-referrer"],
      "x-content-type-options": ["nosniff"],
      ...(path.endsWith(".mjs") && { "content-type": ["text/javascript"] }),
      ...(path.endsWith(".wasm") && { "content-type": ["application/wasm"] }),
      ...(path.endsWith("/sw.js") && { "cache-control": ["no-cache"] }),
    }, path);
  }
});

test("approval manifest points to installable PNG icons in the built site", () => {
  const { icons, ...settings } = JSON.parse(read("manifest.webmanifest", staging));
  assert.deepEqual(settings, {
    id:"/", lang:"en", name: "PulseGate Staging", short_name: "PulseGate", start_url: "/#pending", scope: "/",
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

test("marketing status lists features without dates, test counts, release or price claims", () => {
  const html = read("index.html");
  const status = html.match(/<h2>Status<\/h2>(.*?)<\/section>/s)[1];
  for (const feature of ["live check", "Phone approval", "History", "reject reasons"]) assert.ok(status.includes(feature));
  assert.doesNotMatch(status, /\d/);
  assert.doesNotMatch(html, /\d+ (?:automated )?tests|2026-12-14|14 December 2026/i);
  assert.doesNotMatch(html, /available now|launched|general availability|pricing|\$|€\/month/i);
});

test("the hero leads to the beta and design partner links appear in the hero and at the end", () => {
  const html = read("index.html");
  const hero = html.match(/<div class="hero">([\s\S]*?)<\/div>/)[1];
  const closing = html.match(/<div class="closing">([\s\S]*?)<\/div>\s*<\/main>/)[1];
  const url = "https://github.com/gateweavehq/pulse-gate/issues/new?title=Design%20partner%3A%20&labels=design-partner";
  assert.equal(html.match(/class="[^"]*\bprimary\b[^"]*"/g).length, 2);
  assert.ok(hero.includes('<a class="primary" href="/beta">Join the Founding Beta<small>'));
  assert.ok(hero.replaceAll("&amp;", "&").includes('<a href="' + url + '">Become a design partner <span'));
  assert.ok(closing.replaceAll("&amp;", "&").includes('<a class="primary" href="' + url + '">Become a design partner <span'));
});

test("marketing build includes privacy routing and crawl files", () => {
  assert.ok(readdirSync(site).includes("privacy.html"));
  // Workers static assets serve /privacy from privacy.html by default; a /privacy rewrite would loop with that redirect.
  assert.ok(!readdirSync(site).includes("_redirects"));
  assert.match(read("robots.txt"), /^Sitemap: https:\/\/pulse\.gateweave\.com\/sitemap\.xml$/m);
  const urls = [...read("sitemap.xml").matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]);
  assert.deepEqual(urls.sort(), ["https://pulse.gateweave.com/", "https://pulse.gateweave.com/beta", "https://pulse.gateweave.com/privacy"]);
});

test("marketing pages describe and identify the application without commercial claims", () => {
  for (const [file, path] of [["index.html", "/"], ["privacy.html", "/privacy"]]) {
    const html = read(file);
    assert.match(html, /<meta name="description" content="[^"]+">/);
    assert.ok(html.includes('<link rel="canonical" href="https://pulse.gateweave.com' + path + '">'));
    const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 1);
    const app = JSON.parse(scripts[0][1]);
    assert.equal(app["@type"], "SoftwareApplication");
    for (const key of ["offers", "aggregateRating", "review", "reviews"]) assert.ok(!(key in app), key);
  }
});

test("demo section stays hidden until the video is recorded", () => {
  assert.match(read("index.html"), /<section\b[^>]*\shidden(?=\s|>)[^>]*>\s*<h2>See it in 60 seconds<\/h2>/);
});

test("built 404 is branded, noindex and links back to start", () => {
  const html = read("404.html");
  assert.match(html, /class="brand".*PulseGate/);
  assert.match(html, /href="\/styles.css"/);
  assert.match(html, /name="robots" content="noindex"/);
  assert.match(html, /<h1>Page not found<\/h1>/);
  assert.match(html, /href="\/">Back to start<\/a>/);
});

test("browser consent qualifies Presage traffic and privacy descriptions distinguish processing paths", () => {
  const consent = read("index.html", staging).split('id="live-copy"')[1].split("</div>")[0];
  assert.match(consent, /Only measurements without video may reach Presage\. We still need to verify this traffic independently\./);
  assert.match(consent, /may resend the same clip once/);
  const html = read("privacy.html");
  for (const tag of ['name="description"', 'property="og:description"']) {
    const description = html.split(tag + ' content="')[1].split('"')[0];
    assert.match(description, /desktop companion.*on your device.*browser.*in memory on our server/i);
  }
});

test("privacy separates live check validity from receipt expiry", () => {
  const html = read("privacy.html");
  assert.match(html, /accepted live check result[^.]*single-use[^.]*180 seconds/i);
  assert.match(html, /approval receipt is separate\. It expires at most 120 seconds/i);
  assert.match(html, /consent before opening the camera every time.*Cancel leaves the request pending/);
  assert.match(html, /contacts Presage to validate its API key/);
  assert.match(html, /completed step names and timing[^.]*\. It also sends[^.]*the pass or fail result of the check/);
  assert.match(html, /developer recording is off by default/i);
});

function example() {
  const nodes = new Map();
  for (const [tag, id] of read("index.html").matchAll(/<[^>]+ id="([^"]+)"[^>]*>/g)) {
    nodes.set(id, {
      hidden: /\shidden\b/.test(tag), focus() {},
      setAttribute(name, value) { this[name] = value; },
      removeAttribute(name) { delete this[name]; },
      addEventListener(type, handler) { this[type] = handler; },
    });
  }
  const node = id => nodes.get(id);
  const clock = { now: 0 };
  vm.runInNewContext(read("example.js"), {
    window: {
      addEventListener() {}, setTimeout(fn, ms) { clock.delay = ms; clock.complete = fn; },
      clearTimeout() {}, clearInterval() {},
    },
    document: { addEventListener() {}, getElementById: node },
    Date: { now: () => clock.now },
    setInterval(handler, delay) { assert.equal(delay, 1000); clock.tick = handler; return 1; },
    clearInterval(id) { if (id === 1) clock.tick = undefined; },
  });
  return { node, clock };
}

function recognise(node, checked) {
  node("recognise-recipient").checked = checked;
  node("recognise-recipient").change();
}

test("both reviews label the first-payment choice and explain disabled approval", () => {
  for (const output of [site, staging]) {
    const html = read("index.html", output);
    assert.match(read("styles.css", output), /#review:has\(#recognise-recipient:checked\) #recipient-help \{ visibility: hidden;/);
    assert.match(html, /id="first-payment"[^>]*>[^<]+<\/strong>\s*(?:<div id="review" hidden>\s*)?<div id="recipient-check" hidden>/);
    assert.match(html, /<label for="recognise-recipient"><input id="recognise-recipient" type="checkbox"[^>]*>I recognise this recipient and expected this payment<\/label>\s*<button id="wrong-recipient"[^>]*>I don't recognise them</);
    assert.match(html, /id="recipient-help" hidden>Confirm you recognise the recipient to approve\.</);
  }
});

test("homepage places the warning immediately after the payment recipient", () => {
  assert.match(read("index.html"), /id="request-title"[^>]*>[^<]*<span>to vendor@gateweave\.com<\/span><\/h2>\s*<strong id="first-payment"/);
});

for (const key of ["Enter", " "]) {
  test(`homepage ignores ${key.trim() || "Space"} holds without recipient recognition`, () => {
    const { node, clock } = example();
    node("review-payment").click();
    const button = node("approve");
    button.disabled = false; // Exercise the gesture guard even if key events reach the button.
    button.keydown({ type: "keydown", key, preventDefault() {} });
    assert.equal(clock.delay, undefined);
    button.keyup({ key });
    assert.equal(node("receipt").hidden, true);
  });
}

test("homepage requires recognition for both paths and cancels a hold or typed approval on uncheck", () => {
  const { node, clock } = example();
  const button = node("approve"), toggle = node("type-instead");
  const check = blocked => {
    for (const control of [button, toggle]) {
      assert.equal(control.disabled, blocked);
      assert.equal(control["aria-disabled"], String(blocked));
      assert.equal(control["aria-describedby"], blocked ? "recipient-help" : undefined);
    }
  };
  node("review-payment").click();
  assert.equal(node("recipient-check").hidden, false);
  assert.equal(node("recognise-recipient").checked, false);
  assert.equal(node("recipient-help").hidden, false);
  check(true);
  button.disabled = false; // Exercise the hold guard independently of native disabled handling.
  button.pointerdown({ button: 0 });
  assert.equal(clock.delay, undefined);
  node("approval-value").focus = test.mock.fn();
  toggle.click({ preventDefault() {} });
  assert.equal(node("typed-confirm").hidden, true);
  assert.equal(node("approval-value").focus.mock.callCount(), 0);
  recognise(node, true);
  check(false);
  button.pointerdown({ button: 0 });
  assert.equal(button["data-holding"], "true");
  recognise(node, false);
  check(true);
  assert.equal(button["data-holding"], "false");
  recognise(node, true);
  clock.complete();
  button.pointerup({});
  assert.equal(node("receipt").hidden, true);
  toggle.click({ preventDefault() {} });
  node("approval-value").value = "4900";
  node("approval-value").input();
  assert.equal(node("typed-approve").disabled, false);
  recognise(node, false);
  assert.equal(node("typed-confirm").hidden, true);
  assert.equal(node("typed-approve").disabled, true);
  node("typed-approve").click();
  assert.equal(node("receipt").hidden, true);
});

test("homepage wrong recipient rejection is terminal and reset clears recognition", () => {
  const { node } = example();
  node("review-payment").click();
  node("wrong-recipient").click();
  const result = "Rejected. Wrong recipient. The agent receives no receipt.";
  assert.equal(node("state").textContent, result);
  node("review-payment").click();
  node("reject").click();
  assert.equal(node("state").textContent, result);
  assert.equal(node("receipt").hidden, true);
  assert.equal(node("review").hidden, true);
  assert.equal(node("reset").hidden, false);
  node("reset").click();
  node("review-payment").click();
  recognise(node, true);
  node("reject").click();
  node("reset").click();
  assert.equal(node("recognise-recipient").checked, false);
  node("review-payment").click();
  assert.equal(node("approve").disabled, true);
});

test("homepage shows the first-recipient warning and requires review and a 1.5 second hold", () => {
  const html = read("index.html");
  assert.match(html, /Send €4,900.00 .*to vendor@gateweave.com/);
  assert.match(html, /id="first-payment">First time paying this recipient/);
  assert.match(html, /id="review" hidden>.*Four thousand nine hundred euros.*demo-agent.*invoice.*Why PulseGate asks.*€100.*cannot be undone/s);
  const { node, clock } = example();
  const approve = node("approve");
  assert.equal(node("first-payment").hidden, false);
  for (const id of ["review", "approve", "type-instead", "reset"]) assert.equal(node(id).hidden, true);
  approve.pointerdown({ button: 0 });
  assert.equal(clock.delay, undefined);
  node("review-payment").click();
  recognise(node, true);
  assert.equal(node("review").hidden, false);
  assert.equal(approve.hidden, false);
  approve.click({ preventDefault() {} });
  assert.equal(node("receipt").hidden, true);
  approve.pointerdown({ button: 0 });
  assert.equal(clock.delay, 1500);
  approve.pointerup({});
  assert.equal(node("receipt").hidden, true);
  approve.keydown({ type: "keydown", key: " ", preventDefault() {} });
  assert.equal(clock.delay, 1500);
  clock.complete();
  assert.equal(node("receipt").hidden, true);
  approve.keyup({ key: " " });
  assert.match(node("state").textContent, /^Approved/);
});

test("homepage locks both decisions until Reset example", () => {
  assert.match(read("index.html"), /id="reset"[^>]*>Reset example/);
  const { node, clock } = example();
  node("review-payment").click();
  recognise(node, true);
  node("approve").pointerdown({ button: 0 });
  clock.complete();
  node("approve").pointerup({});
  node("reject").click();
  assert.match(node("state").textContent, /^Approved/);
  assert.equal(node("receipt").hidden, false);
  for (const id of ["approve", "reject", "review-payment", "type-instead"]) assert.equal(node(id).hidden, true);
  assert.equal(node("reset").hidden, false);
  node("reset").click();
  assert.equal(clock.tick, undefined);
  assert.equal(node("receipt").hidden, true);
  assert.equal(node("approve").hidden, true);
  assert.equal(node("reject").hidden, false);
  assert.equal(node("review-payment").hidden, false);
  node("reject").click();
  node("review-payment").click();
  node("approve").click({ preventDefault() {} });
  assert.equal(node("state").textContent, "Rejected. The agent receives no receipt.");
  assert.equal(node("receipt").hidden, true);
  for (const id of ["approve", "reject", "review-payment"]) assert.equal(node(id).hidden, true);
  node("reset").click();
  assert.equal(node("review-payment").hidden, false);
});

test("homepage example shows a simulated receipt and refuses reuse", () => {
  const html = read("index.html");
  assert.match(html, /<div id="receipt" hidden>\s*<h3>Simulated receipt<\/h3>/);
  assert.match(html, /id="state" role="status"/);
  const { node, clock } = example();
  node("review-payment").click();
  recognise(node, true);
  // A release arriving before the overdue timer runs must still expire.
  node("approve").pointerdown({ button: 0 });
  clock.complete();
  assert.equal(clock.delay, 4000);
  clock.now += clock.delay;
  node("approve").pointerup({});
  assert.equal(node("approve").textContent, "Hold again to approve");
  assert.equal(clock.tick, undefined);
  node("approve").pointerdown({ button: 0 });
  clock.complete();
  node("approve").pointerup({});
  assert.equal(node("receipt").hidden, false);
  assert.match(node("countdown").textContent, /expires in 120 s/);
  node("redeem").click();
  assert.equal(node("reuse-result").textContent, "Refused: this receipt was already used.");
  clock.now += 119000;
  clock.tick();
  assert.match(node("countdown").textContent, /expires in 1 s$/);
  clock.now += 1000;
  clock.tick();
  assert.equal(node("countdown").textContent, "Expired");
  assert.equal(clock.tick, undefined);
  node("redeem").click();
  assert.equal(node("reuse-result").textContent, "This receipt expired");
  assert.match(node("state").textContent, /^Approved/);
});

test("built approval page fits safe areas and keeps decision buttons within reach", () => {
  const css = read("styles.css", staging);
  assert.match(read("index.html", staging), /name="viewport" content="[^"]*viewport-fit=cover/);
  for (const selector of ["#tabs", ".action-bar"]) {
    const bar=css.match(new RegExp("\\.approve-app "+selector+"\\s*\\{[^}]+position:\\s*(?:sticky|fixed)[^}]+"))[0];
    assert.match(bar,selector==="#tabs"?/position:\s*fixed/:/position:\s*sticky/);
    assert.match(bar, /env\(safe-area-inset-bottom\)/);
  }
  for (const [selector, minimum] of [["button", 48], [".action-bar button", 56]]) {
    const block = css.split(".approve-app " + selector)[1].split("}")[0];
    assert.ok(Number(block.match(/min-height:\s*(\d+)px/)[1]) >= minimum);
  }
});

test("staging sets light and dark theme colors and uses two columns on desktop", () => {
  const html = read("index.html", staging);
  assert.match(html, /name="theme-color" content="#f7f5f1" media="\(prefers-color-scheme: light\)"/);
  assert.match(html, /name="theme-color" content="#181c19" media="\(prefers-color-scheme: dark\)"/);
  const desktop = read("styles.css", staging).split("@media (min-width: 960px)")[1];
  assert.match(desktop, /\.approve-app #tabs \{[^}]*flex-direction:\s*column/);
  assert.match(desktop, /\.approve-app \.workspace:has\(#review:not\(\[hidden\]\)\)\s*\{[^}]*grid-template-columns:\s*minmax\([^)]+\) minmax\(/);
});

test("the built browser shell embeds the companion consent and documents the SDK interval", () => {
  assert.ok(read("app.js", staging).includes(JSON.stringify(consentText)));
  const summary = read("index.html", staging).match(/id="camera-summary">(.+?)<\/ul>/)[1];
  assert.equal(summary, consentSummary.map(line => `<li>${line}</li>`).join(""));
  assert.doesNotMatch(read("app.js", staging), /—/);
  for (const text of [read("privacy.html"), readFileSync("PRIVACY.md", "utf8"), readFileSync("README.md", "utf8")]) {
    assert.match(text, /telemetry is off/i);
    assert.match(text, /request[s]? no insights.*45 seconds.*60-second/s);
    assert.match(text, /presagetech.com\/docs\/smartspectra-sdk\/llm-insights.md/);
  }
});

test("external destinations, staging footer and accessible hold feedback ship in both builds", () => {
  for (const page of [read("index.html"), read("privacy.html")]) {
    assert.doesNotMatch(page, /—|>Private staging</);
    const links = [...page.matchAll(/<a [^>]*href="https:\/\/([^"]+)"[^>]*>(.*?)<\/a>/gs)];
    assert.ok(links.length);
    for (const [, url, content] of links) {
      assert.match(content, /aria-hidden="true">↗/);
      if (url.includes("/issues/new")) assert.match(content, /<small>Opens a public GitHub issue<\/small>/);
      else assert.ok(content.includes('class="sr-only"> opens on ' + (url.startsWith("github.com/") ? "GitHub" : "Presage")));
    }
  }
  const html = read("index.html", staging);
  const footer=html.match(/<footer>(.*?)<\/footer>/s)[1];
  assert.doesNotMatch(footer,/↗|target=|goes to/);
  assert.match(footer,/<a href="https:\/\/pulse\.gateweave\.com\/privacy">Privacy<\/a>/);
  assert.match(footer,/<a href="mailto:support@gateweave.com">Contact<\/a>/);
  assert.equal(footer.match(/<span aria-hidden="true">·<\/span>/g)?.length, 2);
  assert.match(footer, /<\/span> PulseGate by Gateweave$/);
  assert.doesNotMatch(html,/—/);
  assert.match(html, /Open in your browser.*Try again.*approval-recovery-url/s);
  for (const output of [site, staging]) {
    const css = read("styles.css", output);
    assert.match(css, /prefers-reduced-motion: no-preference.*conic-gradient.*hold-ring 1.5s/s);
    assert.match(css, /role=alert.*#ffe5e6/s);
    assert.match(css, /#approve.destructive.*#aa1e28/);
  }
});

test("both builds offer typed confirmation with a non-submitting button", () => {
  for (const output of [site, staging]) {
    const toggle = read("index.html", output).match(/<[^>]+id="type-instead"[^>]*>/)[0];
    assert.match(toggle, /^<button /);
    assert.match(toggle, /type="button"/);
    assert.match(toggle, /aria-controls="typed-confirm"/);
  }
});

test("both builds turn off typing assistance for approval", () => {
  for (const output of [site, staging]) {
    const input = read("index.html", output).match(/<input [^>]*id="approval-value"[^>]*>/)[0];
    assert.match(input, /autocapitalize="off"/);
    assert.match(input, /autocomplete="off"/);
    assert.match(input, /spellcheck="false"/);
  }
});

test("both builds label typed confirmation and announce cancellations politely", () => {
  for (const output of [site, staging]) {
    const html = read("index.html", output);
    assert.match(html, /id="hold-message"[^>]*aria-live="polite"/);

    assert.match(html, /<label [^>]*for="approval-value"/);
    assert.match(html, /<input [^>]*id="approval-value"[^>]*aria-describedby="approval-hint"/);
    assert.match(html, /<button [^>]*id="typed-approve"[^>]*disabled>Approve<\/button>/);
  }
});

test("homepage accepts only the displayed payment digits for a simulated receipt", () => {
  const { node } = example();
  node("review-payment").click();
  recognise(node, true);
  assert.equal(node("type-instead").textContent, "Can't hold? Type the amount instead");
  node("type-instead").click({ preventDefault() {} });
  for (const value of ["49", "490000", "4900"]) {
    node("approval-value").value = value;
    node("approval-value").input();
    assert.equal(node("typed-approve").disabled, value !== "4900");
    node("typed-approve").click({ preventDefault() {} });
    assert.equal(node("receipt").hidden === false, value === "4900");
  }
  assert.equal(node("typed-confirm").hidden, true);
});

test("only the mobile approval bar sticks to the safe bottom edge", () => {
  const css = read("styles.css", staging);
  assert.match(
    css,
    /@media \(max-width: 600px\)\s*\{\s*\.approve-app \.action-bar\s*\{[^}]*position:\s*sticky[^}]*bottom:\s*0[^}]*safe-area-inset-bottom/,
  );
  assert.equal(css.match(/\.action-bar\s*\{[^}]*position:\s*sticky/g)?.length, 1);
});

test("public fonts are pinned, local, preloaded and limited to six Latin WOFF2 files", () => {
  const { devDependencies } = JSON.parse(readFileSync("package.json", "utf8"));
  for (const pkg of ["@fontsource-variable/inter", "@fontsource/plus-jakarta-sans"]) assert.equal(devDependencies[pkg], "5.3.0");
  const fonts = ["latin", "latin-ext"].flatMap(subset => [
    `inter-${subset}-wght-normal.woff2`, `plus-jakarta-sans-${subset}-800-normal.woff2`, `plus-jakarta-sans-${subset}-700-normal.woff2`,
  ]);
  const css = read("styles.css");
  assert.deepEqual(readdirSync(new URL("fonts/", site)).filter(name => !name.endsWith(".txt")).sort(), [...fonts].sort());
  const faces = css.match(/@font-face\s*\{[^}]+\}/g);
  assert.equal(faces.length, 6);
  for (const name of fonts) {
    assert.equal(read(name, new URL("fonts/", site)).slice(0, 4), "wOF2");
    const face = faces.find(rule => rule.includes(`url("/fonts/${name}")`));
    assert.match(face, /font-display: swap/);
    assert.ok(face.includes("font-weight: " + (name.includes("inter") ? "100 900" : name.includes("800") ? "800" : "700")));
  }
  for (const dir of [new URL("../web/", import.meta.url), site]) {
    for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const text = readFileSync(file.parentPath + "/" + file.name, "utf8");
      assert.doesNotMatch(text, /fonts\.(googleapis|gstatic|google)\.com/i);
      if (!file.name.endsWith(".html")) continue;
      assert.doesNotMatch(text, /[\u2013\u2014]/);
      const links = text.match(/<link rel="preload"[^>]+as="font"[^>]+crossorigin>/g);
      assert.equal(links.length, 2);
      for (const font of fonts.slice(0, 2)) assert.ok(links.some(link => link.includes("/fonts/" + font)));
    }
  }
});

test("public type, touch targets and muted text in both themes", () => {
  const css = read("styles.css").split("/* Marketing only */")[1];
  for (const rule of ["--body-font: Inter", '--heading-font: "Plus Jakarta Sans"', "font-size: 18px", "line-height: 1.6",
    "(width < 420px) { body { font-size: 17px", "clamp(32px, 6vw, 44px)", "clamp(26px, 4vw, 33px)",
    "h3 { font-size: 20px; font-weight: 700", "max-width: 62ch; text-align: left", "font-variant-numeric: tabular-nums",
    "#recipient-check label { min-height: 44px", ".actions a { min-height: 52px", ".primary { min-height: 56px"]) assert.ok(css.includes(rule), rule);
  const luminance = hex => hex.match(/../g).reduce((sum, pair, i) => {
    const c = parseInt(pair, 16) / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
  const [light, dark] = css.split("@media (prefers-color-scheme: dark)");
  assert.match(read("styles.css"), /--paper: #f7f5f1/);
  assert.match(light, /--muted: #3f4a43/);
  for (const [theme, paper] of [[light, "f7f5f1"], [dark, dark.match(/--paper: #([\da-f]+)/)[1]]]) {
    const a = luminance(paper);
    const b = luminance(theme.match(/--muted: #([\da-f]+)/)[1]);
    assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 7);
  }
});

test("site and live builds prefer native esbuild and fall back when binaries are absent", () => {
  for (const script of ["site", "live"]) {
    const source = readFileSync(new URL("../scripts/build-" + script + ".cjs", import.meta.url), "utf8");
    assert.ok(source.includes('require("./esbuild.cjs")'));
    assert.ok(!source.includes('require("esbuild-wasm")'));
  }
  const helper = readFileSync(new URL("../scripts/esbuild.cjs", import.meta.url), "utf8");
  for (const native of [true, false]) {
    const module = {};
    const resolve = name => {
      if (native && name === "@esbuild/win32-x64/esbuild.exe") return name;
      throw Object.assign(Error(), { code: "MODULE_NOT_FOUND" });
    };
    const require = Object.assign(name => name === "node:module" ? { createRequire: () => ({ resolve }) }
      : name === "node:path" ? { basename: path => path } : name, { resolve: name => name });
    vm.runInNewContext(helper, { module, require, process: { platform: "win32", arch: "x64", env: {} } });
    assert.equal(module.exports, native ? "esbuild" : "esbuild-wasm");
  }
});

test("both privacy notices use the shared browser clip policy", () => {
  const markdown = readFileSync("PRIVACY.md", "utf8");
  const html = read("privacy.html");
  for (const paragraph of clipCopy.privacy) {
    assert.ok(markdown.includes(paragraph));
    assert.ok(html.includes(`<p>${paragraph}</p>`));
  }
  for (const page of [markdown, html]) assert.doesNotMatch(page, /delete the clip right away|never store it/i);
});
