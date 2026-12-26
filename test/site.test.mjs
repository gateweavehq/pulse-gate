import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { consentSummary, consentText } from "../shared/consent.cjs";
import vm from "node:vm";
import clipCopy from "../shared/clip-copy.cjs";

const site = new URL("../site/", import.meta.url);
const staging = new URL("../site-staging/", import.meta.url);
const read = (file, output = site) => readFileSync(new URL(file, output), "utf8");
execFileSync(process.execPath, ["scripts/build-site.cjs"], { cwd: new URL("../", import.meta.url) });

for (const [host, output, required] of [
  ["marketing", site, ["example.js", "logo-wordmark.svg", "logo-lockup.svg", "gateweave-mark.svg", "favicon.svg", "fonts/inter-LICENSE.txt", "fonts/plus-jakarta-sans-LICENSE.txt"]],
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
  const paths = [[site, "/"], [site, "/privacy"], [staging, "/"]];
  for (const entry of readdirSync(staging, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name !== "_headers") {
      paths.push([staging, "/" + relative(fileURLToPath(staging), join(entry.parentPath, entry.name)).replaceAll("\\", "/")]);
    }
  }
  for (const [output, path] of paths) {
    const headers = {};
    let matches = false;
    // Workers Static Assets evaluates these ASCII path patterns in byte order.
    // In particular, "/" runs before "/*" even if written last.
    const rules = read("_headers", output).split(/\r?\n(?=\/)/).sort((a, b) =>
      Buffer.compare(Buffer.from(a.split("\n")[0].trim()), Buffer.from(b.split("\n")[0].trim())));
    for (const line of rules.flatMap(rule => rule.split(/\r?\n/))) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      if (line.startsWith("/")) {
        if (line === "/:file") matches = /^\/[^/]+$/.test(path);
        else if (line === "/:dir/*") matches = /^\/[^/]+\//.test(path);
        else matches = line.endsWith("*") ? path.startsWith(line.slice(0, -1)) : path === line;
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

test("homepage leads with payment approval and links to both lanes", () => {
  const html = read("index.html");
  assert.equal(html.match(/<h1>(.*?)<\/h1>/)[1].replace(/<\/?span>/g, ""), "Let your AI agent act. Keep the final say.");
  assert.doesNotMatch(html, /[\u2013\u2014]|<h2>(Status|What is verified)<\/h2>/);
  assert.doesNotMatch(html, /available now|launched|general availability|pricing|\$|€\/month/i);
  const hero = html.split('<div class="hero">')[1].split('</section>')[0];
  assert.ok(hero.includes('href="/beta">Join the Founding Beta'));
  assert.match(hero, /href="#developers">.*For developers/);
  assert.match(html, /id="developers".*request_payment_approval.*get_approval_status.*pulse-gate#readme/s);
  assert.deepEqual([...html.matchAll(/<summary>(.*?)<\/summary>/g)].map(match => match[1]), [
    "What is PulseGate?", "Who is it for?", "How do agents connect?", "What happens with my camera?", "Can I use it yet?",
  ]);
});

test("every external homepage link uses the shared inline SVG", () => {
  const html = read("index.html");
  assert.match(html, /<symbol id="external"[^>]*><path/);
  const links = [...html.matchAll(/<a\b[^>]*href="https?:\/\/[^"]+"[^>]*>(.*?)<\/a>/gs)];
  assert.equal(links.length, 3);
  for (const [, content] of links) assert.match(content, /<svg aria-hidden="true"><use href="#external"\/><\/svg>/);
  assert.match(html, /aria-describedby="public-note">Contact.*id="public-note">opens a public GitHub issue/);
});

test("marketing build includes privacy routing and crawl files", () => {
  assert.ok(readdirSync(site).includes("privacy.html"));
  // Workers static assets serve /privacy from privacy.html by default; a /privacy rewrite would loop with that redirect.
  const redirects = read("_redirects");
  assert.doesNotMatch(redirects, /^\/privacy\b/m);
  assert.match(redirects, /^\/favicon\.ico \/favicon\.svg 301$/m);
  assert.match(redirects, /^\/staging\/\* https:\/\/pulse-staging\.gateweave\.com\/ 301$/m);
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

function example(reducedMotion = false) {
  const nodes = new Map();
  for (const [, tag, id, text] of read("index.html").matchAll(/(<[^>]+ id="([^"]+)"[^>]*>)([^<]*)/g)) {
    nodes.set(id, {
      hidden: /\shidden\b/.test(tag), disabled: /\sdisabled\b/.test(tag), textContent: text,
      focus() {},
      setAttribute(name, value) { this[name] = value; },
      addEventListener(type, handler) { this[type] = handler; },
    });
  }
  const node = id => nodes.get(id);
  const clock = { now: 1000 };
  vm.runInNewContext(read("example.js"), {
    Date: { now: () => clock.now },
    window: {
      addEventListener(name, fn) { clock[name] = fn; },
      matchMedia: () => ({ matches: reducedMotion }),
      setTimeout(fn, ms) {
        assert.ok([1500, 3000].includes(ms));
        clock[ms === 1500 ? "complete" : "expire"] = fn;
        return ms;
      },
      clearTimeout(ms) { clock[ms === 1500 ? "complete" : "expire"] = undefined; },
      setInterval(fn, ms) {
        assert.ok([500, 1000].includes(ms));
        clock[ms === 500 ? "tick" : "receipt"] = fn;
        return ms;
      },
      clearInterval(ms) { clock[ms === 500 ? "tick" : "receipt"] = undefined; },
    },
    document: { addEventListener(name, fn) { clock[name] = fn; }, getElementById: node },
  });
  return { node, clock };
}

test("staging review labels the first-payment choice and explains disabled approval", () => {
  const html = read("index.html", staging);
  assert.match(read("styles.css", staging), /#review:has\(#recognise-recipient:checked\) #recipient-help \{ visibility: hidden;/);
  assert.match(html, /id="first-payment"[^>]*>[^<]+<\/strong>\s*(?:<div id="review" hidden>\s*)?<div id="recipient-check" hidden>/);
  assert.match(html, /<label for="recognise-recipient"><input id="recognise-recipient" type="checkbox"[^>]*>I recognise this recipient and expected this payment<\/label>\s*<button id="wrong-recipient"[^>]*><svg aria-hidden="true"[^]*?<\/svg>I don't recognise them<\/button>/);
  assert.match(html, /id="recipient-help" hidden>Confirm you recognise the recipient to approve\.</);
});

for (const key of ["Enter", " ", undefined]) {
  test(`homepage hold with ${key === " " ? "Space" : key ?? "pointer"} cancels early and needs a matching release`, () => {
    const { node, clock } = example();
    const button = node("approve");
    assert.equal(button.textContent, "Hold to approve €4,900");
    const press = () => key ? button.keydown({ key, preventDefault() {} }) : button.pointerdown({ button: 0, pointerId: 1 });
    press();
    const stale = clock.complete;
    if (key) button.keyup({ key });
    else button.pointerup({ pointerId: 1 });
    assert.equal(clock.complete, undefined);
    assert.match(node("hold-message").textContent, /cancelled/);
    press();
    stale();
    assert.equal(node("controls").hidden, false);
    assert.match(button.textContent, /^Keep holding/);
    clock.complete();
    assert.equal(button.textContent, "Release to approve");
    assert.equal(node("controls").hidden, false);
    if (key) button.keyup({ key: "x" });
    else button.pointerup({ pointerId: 7 });
    assert.equal(node("controls").hidden, false);
    if (key) button.keyup({ key });
    else button.pointerup({ pointerId: 1 });
    node("reject").click();
    assert.equal(node("request-title").textContent, "Approved: €4,900");
    assert.equal(node("state").textContent, "Simulated approval");
    assert.equal(node("receipt").textContent, "Single-use receipt · 120 s left");
    assert.equal(node("controls").hidden, true);
    assert.equal(node("reset").hidden, false);
  });
}

test("reduced motion uses a countdown and Try again is the only reset after rejection", () => {
  const { node, clock } = example(true);
  node("approve").pointerdown({ button: 0 });
  assert.match(node("approve").textContent, /Keep holding.*1\.5 s/);
  clock.tick();
  assert.match(node("approve").textContent, /Keep holding.*1\.0 s/);
  const stale = clock.complete;
  node("reject").click();
  assert.equal(clock.tick, undefined);
  stale();
  node("approve").pointerdown({ button: 0 });
  node("type-instead").click();
  assert.equal(clock.complete, undefined);
  assert.equal(node("state").textContent, "Simulated rejection");
  assert.equal(node("request-title").textContent, "Rejected: €4,900");
  assert.equal(node("receipt").hidden, true);
  assert.equal(node("no-receipt").hidden, false);
  assert.equal(clock.receipt, undefined);
  assert.equal(node("controls").hidden, true);
  assert.equal(node("reset").textContent, "Try again");
  node("reset").click();
  assert.equal(node("reset").hidden, true);
  assert.equal(node("controls").hidden, false);
  assert.equal(node("state").textContent, "");
  assert.equal(node("request-title").textContent, "Your agent wants to pay €4,900");
  node("approve").pointerdown({ button: 0, pointerId: 1 });
  clock.complete();
  node("approve").pointerup({ pointerId: 1 });
  assert.equal(node("state").textContent, "Simulated approval");
});

test("cancel, blur, loss of capture and late release cannot approve an armed example", () => {
  for (const reason of ["pointercancel", "lostpointercapture", "pointerleave", "blur", "pagehide", "expire", "late"]) {
    const { node, clock } = example();
    const button = node("approve");
    button.pointerdown({ button: 0, pointerId: 8 });
    clock.complete();
    if (reason === "late") clock.now += 3001;
    else if (reason === "pagehide" || reason === "expire") clock[reason]();
    else button[reason]({ pointerId: 8 });
    button.pointerup({ pointerId: 8 });
    assert.equal(node("controls").hidden, false, reason);
    assert.equal(node("decision-row").hidden, true, reason);
    assert.equal(clock.receipt, undefined, reason);
  }
});

test("the receipt follows elapsed time across suspended tabs and stops on reset or expiry", () => {
  const { node, clock } = example();
  const accept = () => {
    node("approve").pointerdown({ button: 0, pointerId: 8 });
    clock.complete();
    node("approve").pointerup({ pointerId: 8 });
  };
  accept();
  const staleTick = clock.receipt;
  assert.equal(node("receipt").textContent, "Single-use receipt · 120 s left");
  clock.now += 1000;
  clock.receipt();
  assert.equal(node("receipt").textContent, "Single-use receipt · 119 s left");
  node("reset").click();
  assert.equal(clock.receipt, undefined);
  assert.equal(node("decision-row").hidden, true);
  assert.equal(node("receipt").textContent, "");
  accept();
  clock.now += 119900;
  staleTick();
  assert.equal(node("receipt").textContent, "Single-use receipt · 120 s left");
  clock.pageshow();
  assert.equal(node("receipt").textContent, "Single-use receipt · 1 s left");
  clock.now += 5000;
  clock.visibilitychange();
  assert.equal(node("receipt").textContent, "Receipt expired");
  assert.equal(clock.receipt, undefined);
  assert.equal(node("controls").hidden, true);
  assert.match(read("index.html"), /id="receipt" role="timer" aria-live="off"/);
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

test("camera consent keeps the exit reachable and leaves Start after the disclosure", () => {
  const html = read("index.html", staging);
  const css = read("styles.css", staging);
  const consent = ".approve-app #live-dialog:has(#live-copy:not([hidden]))";
  assert.match(html, /id="live-copy".*?id="live-privacy".*?id="live-start".*?id="live-dismiss"/s);
  const rule = selector => css.split(consent + selector + " {")[1]?.split("}")[0] ?? "";
  assert.match(rule(""), /scroll-padding-block-end:.*safe-area-inset-bottom/);
  assert.match(rule(" .camera-actions"), /display: contents/);
  assert.match(rule(" #live-dismiss"), /position: sticky;[^}]*bottom: 0;[^}]*safe-area-inset-bottom/);
  assert.doesNotMatch(rule(" #live-start"), /position:\s*(fixed|sticky)/);
});

test("the turn cue moves only when active and motion is allowed", () => {
  const css = read("styles.css", staging);
  // Motion blocks close at the left margin, including those with nested keyframes.
  const allowed = /@media \(prefers-reduced-motion: no-preference\)\s*\{.*?^\}/gms;
  const animated = (css.match(allowed) ?? []).join("\n");
  assert.match(animated, /#live-arrow\.active svg\s*\{[^}]*animation:\s*pg-turn-cue\b/);
  assert.match(animated, /@keyframes pg-turn-cue\s*\{[^}]*translateX\(/);
  assert.match(animated, /\.camera-lens\s*\{[^}]*animation:\s*pg-centre\b/);
  assert.doesNotMatch(css.replace(allowed, ""), /pg-(?:turn-cue|centre)\b/);
  assert.match(css, /:has\(#live-hold:not\(\[hidden\]\)\)::before\s*\{[^}]*height:\s*5px;[^}]*background:/);
  assert.match(css, /#live-fit\[aria-pressed="true"\]\s*\{[^}]*background:/);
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
  {
    const page = read("privacy.html");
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

test("typed approval accepts either exact amount and clears on reset", () => {
  const { node } = example();
  for (const valid of ["4900", "4,900"]) {
    assert.equal(node("typed-confirm").hidden, true);
    node("type-instead").click();
    assert.equal(node("typed-approve").disabled, true);
    for (const value of ["49", "490000", "49,00", "4900.00", valid]) {
      node("approval-value").value = value;
      node("approval-value").input();
      assert.equal(node("typed-approve").disabled, value !== valid);
      assert.equal(node("approval-value")["aria-invalid"], String(value !== valid));
      assert.equal(node("approval-hint").textContent, value === valid
        ? "Amount matches." : "Amount doesn’t match. Enter 4900 or 4,900.");
      node("typed-approve").click();
      assert.equal(node("controls").hidden, value === valid);
    }
    node("reject").click();
    assert.equal(node("state").textContent, "Simulated approval");
    node("reset").click();
    assert.equal(node("approval-value").value, "");
    assert.equal(node("approval-value")["aria-invalid"], "false");
    assert.equal(node("approval-hint").textContent, "Enter 4900 or 4,900");
  }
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
  for (const [pkg, version] of [["@fontsource-variable/inter", "5.3.2"], ["@fontsource/plus-jakarta-sans", "5.3.1"]]) assert.equal(devDependencies[pkg], version);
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
  for (const page of [markdown, html]) assert.doesNotMatch(page, /Legal review|to confirm with a lawyer/i);
  assert.match(html, /id="camera">\s*<h2>Optional browser camera check<\/h2>/);
});

test("the example card is labelled as simulated and every footer carries the Gateweave byline", () => {
  const home = read("index.html");
  assert.match(home, /<span class="sim-tag">Simulated example<\/span><h2 id="request-title">/);
  for (const page of ["index.html", "beta.html", "privacy.html", "404.html"]) {
    assert.match(read(page), /<footer>[\s\S]*?<span class="brand"><img src="\/logo-lockup\.svg"[^>]*>\s*<span class="by">by <img src="\/gateweave-mark\.svg" width="18" height="18" alt=""><b>Gateweave<\/b><\/span><\/span>/, page);
  }
  const css = read("styles.css");
  const rule = css.match(/\.payment-head \.sim-tag \{([^}]*)\}/);
  assert.ok(rule, "sim-tag rule");
  for (const name of rule[1].matchAll(/var\((--[\w-]+)\)/g)) {
    assert.match(css, new RegExp("(:root|\\.home) \\{[^}]*" + name[1] + ":"), name[1] + " is defined for the home page");
  }
});
