import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import worker from "../worker/public.mts";
import clipCopy from "../shared/clip-copy.cjs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const origin = "https://pulse.gateweave.com";
const secret = "test-only";
const hash = value => createHmac("sha256", secret).update(value).digest("hex");
const ip = "192.0.2.17";
const address = "user@example.org";

function signupResult(mailed = true, seats = 200, seatsFull = false, reservesFull = false, reserves = 50) {
  return { ok: true, seats, reserves, seatsFull, reservesFull, interest: reservesFull, mailed };
}

function setup(t, host = origin) {
  const messages = [];
  // The place a signup response reports, in call order, or null when it reports none. The harness takes
  // place and seat off the response after checking them, so the other tests compare the rest as before.
  const places = [];
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(read("migrations-public/0001_beta_signups.sql"));
  sql.exec(read("migrations-public/0002_beta_interest.sql"));
  const env = {
    BETA_HASH_KEY: secret,
    EMAIL: { async send(message) { messages.push(message); return { messageId: "sent" }; } },
    BETA_DB: {
      batch(statements) {
        sql.exec("BEGIN");
        try {
          const results = statements.map(statement => ({ results: statement.all() }));
          sql.exec("COMMIT");
          return results;
        } catch (error) {
          sql.exec("ROLLBACK");
          throw error;
        }
      },
      prepare(query) {
        const statement = sql.prepare(query);
        const bind = (...args) => ({
          bind,
          first(column) {
            const row = statement.get(...args);
            return column ? row?.[column] ?? null : row ?? null;
          },
          all: () => statement.all(...args),
          run: () => ({ meta: statement.run(...args) }),
        });
        return bind();
      },
    },
  };
  async function call(path, status, data, headers = {}) {
    const request = new Request(host + "/api/beta/" + path, {
      headers: headers === null ? {} : { "CF-Connecting-IP": ip, ...headers },
      ...(data === undefined ? {} : { method: "POST", body: JSON.stringify(data) }),
    });
    const response = await worker.fetch(request, env);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    const body = await response.text();
    assert.doesNotMatch(body, /@|provider diagnostic|confirm_token|leave_token|email_hash|ip_hash/);
    if (status === 303) {
      assert.equal(body, "");
      return response.headers.get("Location");
    }
    const result = JSON.parse(body);
    if (path === "signup" && status === 200) {
      const { place, seat, ...rest } = result;
      if (place === undefined) {
        assert.equal(seat, undefined);
      } else {
        assert.ok(Number.isSafeInteger(place) && place > 0, String(place));
        assert.equal(seat, place <= result.seats);
        assert.equal(result.interest, false);
      }
      places.push(place ?? null);
      assert.deepEqual(Object.keys(rest).sort(), ["interest", "mailed", "ok", "reserves", "reservesFull", "seats", "seatsFull"]);
      return rest;
    }
    return result;
  }
  // What a person does with a link in the mail: open it, which must change nothing, then press the page's one button.
  async function press(path) {
    const before = JSON.stringify(sql.prepare("SELECT * FROM beta_signups ORDER BY position").all());
    const page = await worker.fetch(new Request(host + "/api/beta/" + path, { headers: { "CF-Connecting-IP": ip } }), env);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("Content-Type"), /^text\/html/);
    assert.equal(page.headers.get("Cache-Control"), "no-store");
    assert.equal(page.headers.get("Referrer-Policy"), "no-referrer");
    assert.match(page.headers.get("Content-Security-Policy"), /form-action 'self'/);
    const html = await page.text();
    assert.doesNotMatch(html, /@|confirm_token|leave_token|email_hash|ip_hash/);
    assert.equal(JSON.stringify(sql.prepare("SELECT * FROM beta_signups ORDER BY position").all()), before, "opening the link changed nothing");
    const forms = [...html.matchAll(/<form method="post" action="([^"]+)">/g)];
    assert.equal(forms.length, 1);
    assert.equal(html.match(/<button /g).length, 1);
    const decode = value => value.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
    const fields = new URLSearchParams([...html.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)].map(m => [m[1], decode(m[2])]));
    const response = await worker.fetch(new Request(host + forms[0][1], {
      method: "POST", headers: { "CF-Connecting-IP": ip, "Content-Type": "application/x-www-form-urlencoded" }, body: fields,
    }), env);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(await response.text(), "");
    return response.headers.get("Location");
  }
  const signup = (email = address, status = 200, extra = {}, headers) =>
    call("signup", status, { email, ...extra }, headers);
  const rows = () => sql.prepare("SELECT * FROM beta_signups ORDER BY position").all();
  const link = (action, message = messages.at(-1)) => {
    const url = message.text.split(/\s+/).find(word => word.startsWith(host + "/api/beta/" + action + "?"));
    assert.ok(url, action);
    return url.slice((host + "/api/beta/").length);
  };
  return { sql, env, call, press, signup, rows, messages, link, places };
}

test("signup allocates consecutive positions, stores keyed hashes and stays unconfirmed", async t => {
  const { signup, rows, sql, call, press } = setup(t);
  const indexes = sql.prepare("PRAGMA index_list(beta_signups)").all();
  assert.ok(indexes.some(index => index.name === "beta_active_email" && index.unique && index.partial));
  assert.equal(sql.prepare("PRAGMA index_info(beta_position)").get().name, "position");
  const now = Date.now();
  const results = await Promise.all([address, "b@ex.org"].map(email => signup(email)));
  assert.deepEqual(results, [
    signupResult(), signupResult(),
  ]);
  const [a, b] = rows();
  assert.deepEqual([a.position, b.position], [1, 2]);
  assert.ok(a.id && a.id !== b.id);
  assert.ok(a.leave_token_hash && a.leave_token_hash !== b.leave_token_hash);
  for (const row of rows()) {
    assert.equal(row.email_hash, hash(row.email));
    assert.ok(!("ip_hash" in row));
    assert.ok(row.created_at >= now && row.created_at <= Date.now());
    assert.equal(row.confirmed_at, null);
    assert.equal(row.left_at, null);
    assert.ok(!("seat" in row));
  }
  assert.ok(!JSON.stringify([rows(), sql.prepare("SELECT * FROM beta_rate_events").all()]).includes(ip));
  assert.equal(sql.prepare("SELECT ip_hash FROM beta_rate_events").get().ip_hash, hash(ip));
  assert.deepEqual(await call("stats", 200), { seats: 200, taken: 2, reserves: 50, seatsFull: false, reservesFull: false, challenge: null });
});

test("duplicate normalized address keeps its position and original source", async t => {
  const { signup, rows } = setup(t);
  const first = await signup("  User@EXAMPLE.ORG ", 200, { src: "daily" }, { Origin: origin });
  assert.deepEqual(await signup(), first);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].email, "User@EXAMPLE.ORG");
  assert.equal(rows()[0].src, "daily");
});

test("invalid emails and malformed fields are rejected at the length boundary", async t => {
  const { signup, rows } = setup(t);
  for (const email of ["", "a", "a.b", "a@@b.c", "x@y@z.a", "@b.c", "a@.c", "a@b.", "x@y", "a b@c.d",
    "a@b. c", null, 7, "x".repeat(251) + "@b.c"]) {
    assert.deepEqual(await signup(email, 400), { error: "invalid_email" });
  }
  assert.equal(rows().length, 0);
  await signup("x".repeat(250) + "@b.c");
});

test("honeypot returns fake success with only rate events", async t => {
  const { signup, rows, env, call, press, link, sql, messages } = setup(t);
  env.BETA_SEATS = 1;
  const trap = { pg_extra: "spam" };
  await signup("bad", 400, trap);
  const fake = await signup(address, 200, trap);
  assert.equal(rows().length, 0);
  assert.equal(messages.length, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM beta_rate_events").get().n, 1);
  assert.deepEqual(fake, await signup());
  await press(link("confirm"));
  assert.deepEqual(await signup(address, 200, trap), signupResult(true, 1, true));
  assert.equal(messages.length, 1);
  assert.equal(rows().length, 1);
});

test("origin and byte limit apply before storage", async t => {
  const { signup, rows } = setup(t);
  await signup(address, 403, {}, { Origin: origin + ".invalid" });
  await signup(address, 413, { padding: "é".repeat(1024) });
  assert.equal(rows().length, 0);
});

test("five signups per IP per rolling hour, including duplicate attempts", async t => {
  const { signup, rows } = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: 10000000 });
  for (let i = 0; i < 5; i++) await signup(i + address);
  t.mock.timers.tick(3599999);
  assert.deepEqual(await signup(address, 429), { error: "rate_limited" });
  await signup("0" + address, 429);
  assert.equal(rows().length, 5);
  await signup("new" + address, 200, {}, { "CF-Connecting-IP": "192.0.2.18" });
  t.mock.timers.tick(1);
  await signup();
  assert.equal(rows().length, 7);
});

test("200 seats, 201 through 250 reserves, then interest without mail or queue numbers", async t => {
  const { signup, call, press, env, link, messages, rows, sql } = setup(t);
  env.BETA_MAIL_HOURLY = 300;
  for (let i = 1; i <= 250; i++) {
    const result = await signup(i + "@gmail.com", 200, {}, { "CF-Connecting-IP": "192.0.2." + i });
    assert.deepEqual(result, signupResult(true, 200, i > 200));
    assert.equal(await press(link("confirm")), origin + "/beta?confirmed=1&seat=" + Number(i <= 200) + "&place=" + i);
    if ([200, 201, 250].includes(i)) {
      assert.deepEqual(await call("stats", 200), {
        seats: 200, reserves: 50, taken: 200, seatsFull: true, reservesFull: i === 250, challenge: null,
      });
    }
  }
  assert.deepEqual(await signup(), signupResult(false, 200, true, true));
  assert.equal(rows().length, 250);
  assert.equal(messages.length, 250);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM beta_mail_log").get().n, 250);
  assert.equal(sql.prepare("SELECT email FROM beta_interest").get().email, address);
});

test("leave checks a real signup token, clears personal data, excludes departures and allows rejoining", async t => {
  const { signup, call, press, rows, env, link } = setup(t);
  env.BETA_SEATS = 1;
  await signup();
  const confirm = link("confirm");
  await press(confirm);
  const [before] = rows();
  const token = new URL(origin + "/" + link("leave")).searchParams.get("t");
  assert.equal(before.leave_token_hash, hash(token));
  const path = "leave?id=" + before.id;
  for (const bad of [path, path + "&t=bad", "leave?id=missing&t=" + token, "leave?t=" + token]) {
    assert.equal(await press(bad), origin + "/beta?left=0");
    assert.deepEqual(rows(), [before]);
  }
  assert.equal(await press(path + "&t=" + token), origin + "/beta?left=1");
  const [left] = rows();
  assert.equal(left.email, null);
  assert.equal(left.email_hash, before.email_hash);
  assert.equal(left.created_at, before.created_at);
  assert.ok(left.left_at >= before.created_at);
  for (const field of ["src", "id", "mail_sent_at", "mail_attempt_at", "mail_error_at", "confirm_token_hash", "leave_token_hash"]) assert.equal(left[field], null);
  assert.deepEqual(await call("stats", 200), { seats: 1, taken: 0, reserves: 50, seatsFull: false, reservesFull: false, challenge: null });
  assert.equal(await press(confirm), origin + "/beta?confirmed=0");
  assert.deepEqual(await signup(), signupResult(true, 1));
  assert.equal(await press(link("confirm")), origin + "/beta?confirmed=1&seat=1&place=1");
  assert.equal(rows().length, 2);
  for (let i = 0; i < 3; i++) await signup(i + address);
  await signup("last" + address, 429);
});

test("unknown routes and wrong methods return JSON, missing secret closes all routes", async t => {
  const { call, press, env, signup, rows } = setup(t);
  for (const path of ["unknown", "signup"]) assert.deepEqual(await call(path, 404), { error: "not_found" });
  delete env.BETA_HASH_KEY;
  for (const path of ["unknown", "stats", "leave"]) await call(path, 503);
  await signup(address, 503);
  assert.equal(rows().length, 0);
});

const sources = ["daily", "devto", "reel", "linkedin", "github", "direct"];
test("source allowlist, absent and unknown values", async t => {
  const { signup, rows } = setup(t);
  for (const [i, src] of [...sources, undefined, "", "DAILY", null].entries()) {
    await signup(i + address, 200, { src }, { "CF-Connecting-IP": "192.0.2." + i });
    assert.equal(rows()[i].src, src === undefined || src === "" ? "direct" : sources.includes(src) ? src : "other");
  }
});

test("public assets, copy, form accessibility, privacy and deployment", () => {
  const html = read("web/beta.html");
  for (const text of [
    "PulseGate Founding Beta", "We onboard the first <span id=\"cohort\">200</span> approvers by hand, in small waves, so every report gets an answer.",
    "There is no public price. Paid pilots are by private written quote. Nothing is charged during the beta.",
    "With the desktop companion, the video stays on your computer.", "uploads it to our Cloudflare server", 'href="/privacy#camera"',
    `we keep the video, encrypted, for ${clipCopy.defaultDays} days to fix problems, then delete it automatically`,
    "Signup needs only an email address. No camera is needed here.",
    '<label for="email">Email</label>', 'role="alert"', 'href="/privacy#beta"', 'type="submit">Request a seat</button>',
    "Check your inbox and confirm your email.", 'href="/#request-title"', "Optional demo: <a href=\"/#request-title\">try the simulated approval on our home page</a>. It needs no camera and does not change your place.", "Open the invite within 24 hours.",
    "<h1>PulseGate <span>Founding Beta</span></h1>", "An AI agent asks", "phone or computer",
    "what runs automatically and what always asks", "You need a seat to join the beta.", "Confirm your email within 48 hours.", "Open the invite within 24 hours.", "Set up a passkey.", "Complete a live camera check with the Presage SmartSpectra SDK.", "If the check does not pass, you can try again.", "you need a camera to claim one", "or the place is released",
    "Presage SmartSpectra SDK", "desktop companion on your computer", "QR code with your phone",
    "A confirmed place is not yet a seat: we approve seat holders by hand, in waves, and send each one a single-use invite link.", "If a seat is not approved or not taken up, it goes to the first person on the reserve list.", "live presence signal", "History", "Single-use signed receipts", 'src="/beta.js"',
  ]) assert.ok(html.includes(text), text);
  assert.match(html, /<input id="email"[^>]*type="email" autocomplete="email" required/);
  assert.match(html, /class="sr-only" name="pg_extra" tabindex="-1" autocomplete="off" aria-hidden="true"/);
  assert.match(html, /<input id="email"[^>]*aria-describedby="email-hint"/);
  assert.match(html, /<button [^>]*aria-describedby="email-hint verification error"/);
  assert.match(html, /id="verification" role="status"/);
  assert.doesNotMatch(html + read("web/beta.js"), /[\u2013\u2014]|price lock|medical|place in line/i);
  assert.match(read("web/sitemap.xml"), /<loc>https:\/\/pulse\.gateweave\.com\/beta<\/loc>/);
  const privacy = read("web/privacy.html").split('id="beta"')[1]?.split("</section>")[0];
  for (const text of ["source tag", "queue position", "confirm and leave", "only to confirm", "to invite", "pseudonymous", "48 hours", "random ID", "Cloudflare Email Service", "per-address mail log", "keyed hash of your address and send times for 8 days", "confirmation and leave tokens", "mail error time", "never sell", "marketing",
    "Leave", "delete your email address", "hash of your address", "mailto:privacy@gateweave.com", "90 days", "beta@gateweave.com", "Art. 6(1)(b)", "Art. 6(1)(f)"]) {
    assert.ok(privacy?.includes(text), text);
  }
  assert.doesNotMatch(privacy, /seat flag/);
  for (const doc of [read("web/privacy.html"), read("PRIVACY.md")]) {
    const section = doc.split("Founding Beta signup")[1].split(/<\/section>|## Other providers/)[0];
    for (const term of ["interest", "90 days", "48 hours", "8 days", "Turnstile", "Leave", "privacy@gateweave.com",
      "Art. 6(1)(b)", "Art. 6(1)(f)", "beta@gateweave.com", "Cloudflare Email Service"]) assert.ok(section.includes(term), term);
    assert.doesNotMatch(section, /support@gateweave/);
    assert.match(doc.split(/Who else processes data|## Other providers/)[1], /Cloudflare Email Service.*Cloudflare Turnstile/);
  }
  const deploy = read("README.md").split("## Founding Beta signup")[1];
  for (const text of ["Turnstile", "site/", "ignored", "beta@gateweave.com", "d1 create", "migrations-public", "secret put BETA_HASH_KEY",
    "sending domain in Cloudflare Email Service", "wrangler deploy"]) assert.ok(deploy.includes(text), text);
  assert.doesNotMatch(deploy, /assets\//);
  assert.match(read("scripts/build-site.cjs"), /"beta.html", "beta.js"/);
  const config = JSON.parse(read("wrangler.public.example.jsonc"));
  assert.deepEqual(config.send_email, [{ name: "EMAIL", remote: true, allowed_sender_addresses: ["beta@gateweave.com"] }]);
  assert.deepEqual(config.triggers.crons, ["17 * * * *"]);
  assert.match(read(".gitignore"), /^\/wrangler\.public\.jsonc$/m);
  assert.match(read("package.json"), /tsc [^"]*worker\/public.mts/);
  assert.doesNotMatch(read("web/styles.css"), /@media \(prefers-color-scheme: dark\)\s*\{\s*\.beta/);
  assert.ok(html.includes("<noscript>Signing up needs JavaScript. You can also email support@gateweave.com with the subject 'PulseGate beta'.</noscript>"));
  assert.match(html, /<div id="notice" tabindex="-1" hidden>\s*<h2><\/h2>\s*<p><\/p>/);
  assert.match(read("web/styles.css"), /#notice:focus .*outline: 2px solid var\(--brand\); outline-offset: 2px/);
  assert.equal(config.vars.BETA_RESERVES, 50);
  assert.equal(config.vars.BETA_DOMAIN_DAILY, 30);
  assert.doesNotMatch(read("web/beta.js"), /result\.position/);
  assert.equal(config.name, "pulse-gate-demo");
  assert.equal(config.assets.directory, "./site");
  assert.equal(config.d1_databases[0].binding, "BETA_DB");
  assert.equal(config.d1_databases[0].database_id, "<set at deploy>");
  assert.equal(config.main, "worker/public.mts");
  assert.deepEqual(config.assets.run_worker_first, ["/api/beta/*"]);
  assert.equal(config.assets.not_found_handling, "404-page");
  assert.equal(config.vars.BETA_SEATS, 200);
  assert.equal(config.d1_databases[0].migrations_dir, "migrations-public");
});

test("page handles stats, reserves, leave, errors, editing and inline success", async () => {
  for (const source of [...sources, null, "spam", ""]) {
    const full = source === "daily";
    const interest = source === "github";
    const nodes = {};
    const listeners = {};
    const node = selector => nodes[selector] ??= {
      querySelector: node, focus() { this.focused = true; }, setAttribute(key, value) { this[key] = value; }, addEventListener(name, handler) { listeners[name] = handler; },
    };
    const email = { ...node("email"), value: address, validity: { valid: true } };
    node("form").elements = { email, pg_extra: { value: "" } };
    let fail = "invalid";
    let payload;
    const search = "?left=" + Number(full) + (source === null ? "" : "&src=" + source);
    runInNewContext(read("web/beta.js"), {
      document: { querySelector: node }, location: { search }, URLSearchParams,
      async fetch(path, options) {
        if (path === "/api/beta/stats") return { ok: true, json: () => ({ seats: 200, reserves: 50, taken: full ? 200 : 4, seatsFull: full || interest, reservesFull: interest }) };
        assert.equal(path, "/api/beta/signup");
        assert.equal(options.method, "POST");
        payload = JSON.parse(options.body);
        return { ok: fail !== "invalid", json: () => fail === "invalid" ? { error: "invalid_email" }
          : { ok: true, interest: interest && !fail, mailed: !fail && !interest } };
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(node("#notice").focused, true);
    assert.equal(node("h2").textContent + " " + node("p").textContent, full ? "You have left the beta list. Your email address is deleted."
      : "This leave link is not valid. Email privacy@gateweave.com and we will remove you.");
    assert.equal(node("#seats").textContent, interest ? "Seats and reserves are full." : full ? "All 200 founding seats are taken. There are 50 reserve places." : "4 of 200 founding seats taken");
    assert.equal(node("#reserve-limit").textContent, 50);
    assert.equal(node("#seat-limit").textContent, 200);
    if (full) assert.equal(node("button").textContent, "Join the reserve list");
    const submit = () => listeners.submit({ preventDefault() {} });
    await submit();
    assert.ok(node("#email-hint").textContent);
    assert.equal(email["aria-invalid"], "true");
    assert.equal(node("button").disabled, true);
    listeners.input();
    assert.equal(email["aria-invalid"], "false");
    fail = "mail";
    await submit();
    assert.equal(node("#error").textContent, "We could not send the confirmation email right now. Try again in a few minutes.");
    assert.equal(email["aria-invalid"], "false");
    listeners.input();
    assert.equal(node("#error").textContent, "");
    fail = false;
    await submit();
    assert.deepEqual(payload, { email: address, pg_extra: "", src: !source ? "direct" : sources.includes(source) ? source : "other" });
    assert.equal(node("#signup").hidden, true);
    if (interest) {
      assert.equal(node("button").textContent, "Join the interest list");
      assert.equal(node("p").textContent, "Seats and reserves are full. We saved your email. If we add seats, we will write to you first, in signup order. If not, we delete it after 90 days.");
      continue;
    }
    assert.equal(node("#thanks").hidden, false);
    assert.equal(node("h2").focused, true);
  }
});

test("one transactional message with two independent HMAC-only links on the request host", async t => {
  const host = "https://preview.example.org:8443";
  const { signup, rows, messages, link, call, press } = setup(t, host);
  await signup();
  assert.equal(messages.length, 1);
  const [{ from, to, subject, text, html }] = messages;
  assert.equal(from, "PulseGate <beta@gateweave.com>");
  assert.equal(to, address);
  assert.equal(subject, "Confirm your PulseGate beta signup");
  for (const body of [text, html]) {
    assert.ok(body.includes("You signed up for the PulseGate Founding Beta."));
    assert.ok(body.includes("If you did not sign up, ignore this email; nothing happens without the confirm link."));
    assert.doesNotMatch(body, /\u2014|<img|<script/i);
    assert.equal(body.match(/https?:\/\//g).length, 2);
  }
  const [row] = rows();
  assert.notEqual(row.confirm_token_hash, row.leave_token_hash);
  for (const action of ["confirm", "leave"]) {
    const url = host + "/api/beta/" + link(action);
    assert.ok(html.includes('href="' + url.replace("&", "&amp;") + '"'));
    const params = new URL(url).searchParams;
    assert.equal(params.get("id"), row.id);
    const token = params.get("t");
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(row[action + "_token_hash"], hash(token));
    assert.ok(!JSON.stringify(row).includes(token));
  }
  assert.equal(await press(link("confirm")), host + "/beta?confirmed=1&seat=1&place=1");
});

test("ten minute cooldown is atomic, rotates tokens and stops after confirmation", async t => {
  const { signup, messages, call, press, link, rows } = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: 10000000 });
  await signup();
  const first = link("confirm");
  t.mock.timers.tick(599999);
  await signup();
  assert.equal(messages.length, 1);
  t.mock.timers.tick(1);
  await Promise.all([signup(), signup()]);
  assert.equal(messages.length, 2);
  assert.equal(rows().length, 1);
  assert.equal(await press(first), origin + "/beta?confirmed=0");
  assert.equal(await press(link("confirm")), origin + "/beta?confirmed=1&seat=1&place=1");
  assert.equal(rows()[0].confirmed_at, Date.now());
  const before = rows();
  t.mock.timers.tick(49 * 3600000);
  await signup();
  assert.equal(messages.length, 2);
  assert.equal(await press(link("confirm")), origin + "/beta?confirmed=1&seat=1&place=1");
  assert.deepEqual(rows(), before);
});

test("missing or throwing mail binding retains signup, hides provider errors and allows retry", async t => {
  const { signup, rows, env, messages } = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: 10000000 });
  const working = env.EMAIL;
  let attempts = 0;
  env.EMAIL = { async send() { attempts++; throw new Error("provider diagnostic"); } };
  const failed = signupResult(false);
  assert.deepEqual(await signup(), failed);
  assert.equal(rows()[0].mail_error_at, Date.now());
  assert.deepEqual(await signup(), failed);
  assert.equal(attempts, 1);
  delete env.EMAIL;
  assert.deepEqual(await signup("b" + address), failed);
  assert.equal(rows()[1].mail_error_at, Date.now());
  assert.doesNotMatch(JSON.stringify(rows()), /provider diagnostic/);
  env.EMAIL = working;
  t.mock.timers.tick(600000);
  assert.deepEqual(await signup(), { ...failed, mailed: true });
  assert.equal(messages.length, 1);
  assert.equal(rows()[0].mail_error_at, null);
});

test("bad, missing, mismatched and expired confirmation links fail before and after cleanup", async t => {
  const { signup, rows, call, press, link, messages } = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: 10000000 });
  await signup();
  const verify = t.mock.method(crypto.subtle, "verify");
  const path = link("confirm");
  const before = rows();
  for (const bad of ["confirm", path + "x", path.replace(before[0].id, "unknown"), link("leave").replace("leave", "confirm")]) {
    assert.equal(await press(bad), origin + "/beta?confirmed=0");
    assert.deepEqual(rows(), before);
  }
  assert.equal(verify.mock.callCount(), 3);
  t.mock.timers.tick(48 * 3600000 + 1);
  assert.equal(await press(path), origin + "/beta?confirmed=0");
  assert.deepEqual(rows(), before);
  await signup();
  assert.equal(rows().length, 1);
  assert.notEqual(rows()[0].id, before[0].id);
  assert.equal(messages.length, 2);
  assert.equal(await press(path), origin + "/beta?confirmed=0");
});

test("cleanup removes at most 50 expired pending rows and prunes old rate events", async t => {
  const { signup, rows, sql, call, press, link } = setup(t);
  t.mock.timers.enable({ apis: ["Date"], now: 10000000 });
  for (let i = 0; i < 52; i++) await signup(i + address, 200, {}, { "CF-Connecting-IP": "192.0.2." + i });
  await press(link("confirm"));
  t.mock.timers.tick(48 * 3600000 + 1);
  await signup("50" + address);
  assert.equal(rows().length, 3);
  assert.equal(rows().find(row => row.email === "50" + address).created_at, Date.now());
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM beta_rate_events").get().n, 1);
  assert.equal((await call("stats", 200)).taken, 2);
});

test("limits accept numeric strings and reject invalid values", async t => {
  const { env, signup, call, press } = setup(t);
  for (const name of ["BETA_SEATS", "BETA_RESERVES", "BETA_DOMAIN_DAILY", "BETA_MAIL_HOURLY", "BETA_MAIL_DAILY", "BETA_MAIL_DOMAIN_HOURLY"]) {
    for (const value of ["NaN", "Infinity", 0, -1, "0.9", "1.5", ""]) {
      env[name] = value;
      await call("stats", 503);
      await signup(address, 503);
    }
    env[name] = "2";
  }
  assert.deepEqual(await call("stats", 200), { seats: 2, taken: 0, reserves: 2, seatsFull: false, reservesFull: false, challenge: null });
});

test("signup order determines rank, and a departure promotes the earliest confirmed waiter", async t => {
  const { env, signup, call, press, messages, link } = setup(t);
  env.BETA_SEATS = "2";
  for (let i = 0; i < 4; i++) assert.equal((await signup(i + address)).seatsFull, i >= 2);
  // place is the held-place rank in signup order, as shown at signup; seat follows the confirmed order.
  const check = async (i, seat, place) => {
    assert.equal(await press(link("confirm", messages[i])), origin + `/beta?confirmed=1&seat=${seat}&place=${place}`);
  };
  await check(3, 1, 4);
  await check(2, 1, 3);
  await check(1, 1, 2);
  await check(0, 1, 1);
  await check(2, 0, 3);
  await check(3, 0, 4);
  await press(link("leave", messages[1]));
  assert.deepEqual(await call("stats", 200), { seats: 2, taken: 2, reserves: 50, seatsFull: true, reservesFull: false, challenge: null });
  assert.equal((await signup()).seatsFull, true);
  await check(4, 0, 4);
  await check(2, 1, 2);
  await check(3, 0, 3);
});

test("repeat requests share the IPv6 /64 or missing-IP bucket", async t => {
  const { signup, sql, messages } = setup(t);
  const headers = ip => ({ "CF-Connecting-IP": ip });
  for (let i = 1; i <= 5; i++) {
    await signup(address, 200, {}, headers("2001:db8::" + i));
    await signup(address, 200, {}, null);
  }
  await signup(address, 429, {}, headers("2001:0DB8:0:0:1::2"));
  await signup(address, 429, {}, null);
  await signup(address, 200, {}, headers("2001:db8:0:1::2"));
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM beta_rate_events WHERE ip_hash = ?").get(hash("unknown")).n, 5);
  assert.equal(messages.length, 1);
});

test("confirmation notice takes focus and shows the place, seat or reserve, or an invalid link", () => {
  for (const [query, expected] of [
    ["1&seat=1&place=2", "Email confirmed Your place is 2. You're on the list for a founding seat."],
    ["1&seat=0&place=201", "Email confirmed Your place is 201. You're on the reserve list."],
    ["1&seat=1", "Email confirmed You're on the list for a founding seat."],
    ["1&seat=1&place=0", "Email confirmed You're on the list for a founding seat."],
    ["1&seat=1&place=<b>9</b>", "Email confirmed You're on the list for a founding seat."],
    ["1&seat=1&n=2", "Email confirmed You're on the list for a founding seat."],
    ["0", "This confirmation link is not valid or has expired. Sign up again to get a new one."],
  ]) {
    const nodes = {};
    const node = selector => nodes[selector] ??= {
      elements: { email: { value: "", validity: { valid: false }, addEventListener() {}, setAttribute() {} } }, querySelector: node, addEventListener() {}, focus() { this.focused = true; },
    };
    runInNewContext(read("web/beta.js"), {
      document: { querySelector: node }, location: { search: "?confirmed=" + query }, URLSearchParams,
      fetch: async () => ({ ok: false }),
    });
    assert.equal(node("h2").textContent + " " + node("p").textContent, expected);
    assert.equal(node("#notice").hidden, false);
    assert.equal(node("#notice").focused, true);
    // The optional demo is offered only after a confirmation.
    assert.equal(node("#demo").hidden, query === "0" ? undefined : false);
  }
});

test("a new signup reports its place; a repeat request, departures and the honeypot do not leak one", async t => {
  const { env, signup, call, press, link, messages, places } = setup(t);
  env.BETA_SEATS = 1;
  await signup();
  await signup("b@example.org");
  assert.deepEqual(places, [1, 2]);
  // A repeat request for an address on the list gets no place, so it cannot confirm the address is there.
  await signup(" USER@example.org ");
  assert.equal(places.at(-1), null);
  // The honeypot answers like a new signup: the next free place.
  await signup("bot@example.org", 200, { pg_extra: "x" });
  assert.equal(places.at(-1), 3);
  // A departed signup frees its place for the count.
  await press(link("leave", messages[0]));
  await signup("c@example.org");
  assert.equal(places.at(-1), 2);
  const response = await worker.fetch(new Request(origin + "/api/beta/signup", {
    method: "POST", headers: { "CF-Connecting-IP": "192.0.2.99" }, body: JSON.stringify({ email: "d@example.org" }),
  }), env);
  const body = await response.json();
  assert.equal(body.place, 3);
  assert.equal(body.seat, false);
});

test("the page reads src, falls back to source, and shows the place after signup", async () => {
  for (const [search, src] of [["?src=devto", "devto"], ["?source=devto", "devto"], ["?src=reel&source=devto", "reel"], ["?source=spam", "other"], ["", "direct"]]) {
    for (const [place, seat, text] of [
      [7, true, "Your place is 7. Confirm within 48 hours to keep it."],
      [203, false, "Your place is 203, on the reserve list. Confirm within 48 hours to keep it."],
      [undefined, undefined, "Confirm within 48 hours to keep your place."],
    ]) {
      const nodes = {};
      const listeners = {};
      const node = selector => nodes[selector] ??= {
        querySelector: node, focus() {}, setAttribute(key, value) { this[key] = value; }, addEventListener(name, handler) { listeners[name] = handler; },
      };
      const email = { ...node("email"), value: address, validity: { valid: true } };
      node("form").elements = { email, pg_extra: { value: "" } };
      let payload;
      runInNewContext(read("web/beta.js"), {
        document: { querySelector: node }, location: { search }, URLSearchParams,
        async fetch(path, options) {
          if (path === "/api/beta/stats") return { ok: true, json: () => ({ seats: 200, reserves: 50, taken: 4 }) };
          payload = JSON.parse(options.body);
          return { ok: true, json: () => ({ ok: true, interest: false, mailed: true, place, seat }) };
        },
      });
      await new Promise(resolve => setImmediate(resolve));
      await listeners.submit({ preventDefault() {} });
      assert.equal(payload.src, src, search);
      assert.equal(node("#thanks").hidden, false);
      assert.equal(node("#place").textContent, text);
    }
  }
});

const hour = 3600000;
const day = 24 * hour;
const startClock = t => t.mock.timers.enable({ apis: ["Date"], now: 10 * day });

test("fourth mail is silently capped for seven days even after signup cleanup", async t => {
  const { signup, rows, messages, env, sql } = setup(t);
  startClock(t);
  const first = await signup();
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(600000);
    assert.deepEqual(await signup(), first);
  }
  assert.equal(messages.length, 3);
  const before = rows();
  t.mock.timers.tick(600000);
  assert.deepEqual(await signup(), first);
  assert.deepEqual(rows(), before);
  assert.equal(messages.length, 3);
  t.mock.timers.tick(7 * day - 1800001);
  await worker.scheduled({}, env);
  assert.equal(rows().length, 0);
  assert.deepEqual(await signup(" USER@example.org "), first);
  assert.equal(rows().length, 0);
  assert.equal(messages.length, 3);
  const log = sql.prepare("SELECT * FROM beta_mail_log ORDER BY sent_at").all();
  assert.deepEqual(log.map(row => ({ ...row })), [0, 1, 2].map(i => ({
    email_hash: hash(address), domain_hash: hash("example.org"), sent_at: 10 * day + i * 600000,
  })));
  t.mock.timers.tick(1);
  assert.deepEqual(await signup(), first);
  assert.equal(messages.length, 4);
});

for (const [name, window, limit] of [["BETA_MAIL_HOURLY", hour, 100], ["BETA_MAIL_DAILY", day, 500]]) {
  test(name + " reserves before sending, retains blocked signups and reopens at the rolling boundary", async t => {
    const { env, sql, signup, messages, rows } = setup(t);
    startClock(t);
    env[name] = "1";
    const send = env.EMAIL.send;
    env.EMAIL.send = message => {
      assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM beta_mail_log WHERE email_hash = ?").get(hash(message.to)).n, 1);
      return send(message);
    };
    const results = await Promise.all([signup(), signup("b" + address)]);
    assert.deepEqual(results.map(r => r.mailed).sort(), [false, true]);
    assert.equal(messages.length, 1);
    assert.equal(rows().length, 2);
    const blocked = rows().find(row => row.email !== messages[0].to);
    assert.equal(blocked.mail_sent_at, null);
    t.mock.timers.tick(window - 1);
    assert.deepEqual(await signup(blocked.email), signupResult(false));
    assert.equal(messages.length, 1);
    t.mock.timers.tick(1);
    assert.equal((await signup(blocked.email)).mailed, true);
    assert.equal(messages.length, 2);
    assert.equal(rows().length, 2);
  });

  test(name + " default allows exactly " + limit, async t => {
    const { sql, signup, messages } = setup(t);
    startClock(t);
    const insert = sql.prepare("INSERT INTO beta_mail_log (email_hash, sent_at) VALUES (?, ?)");
    for (let i = 1; i < limit; i++) insert.run(hash(String(i)), Date.now() - window + 1);
    assert.equal((await signup()).mailed, true);
    assert.equal((await signup("b" + address)).mailed, false);
    assert.equal(messages.length, 1);
  });
}

test("real and honeypot requests share both IPv6 limits and the IPv4 limit", async t => {
  const { signup, messages, rows } = setup(t);
  startClock(t);
  const request = (ip, status, trap = true) =>
    signup(address, status, trap ? { pg_extra: "bot" } : {}, { "CF-Connecting-IP": ip });
  for (let i = 0; i < 5; i++) await request(ip, 200);
  await request(ip, 429);
  await request(ip, 429, false);
  for (let i = 0; i < 4; i++) {
    const v6 = "2001:db8:abcd:" + i + "::1";
    for (let j = 0; j < 5; j++) await request(v6, 200, j !== 0);
    await request(v6, 429);
  }
  t.mock.timers.tick(hour - 1);
  for (const trap of [false, true]) {
    assert.deepEqual(await request("2001:0DB8:ABCD:5::1", 429, trap), { error: "rate_limited" });
  }
  await request("2001:db8:abce::1", 200);
  t.mock.timers.tick(1);
  await request("2001:db8:abcd:5::1", 200);
  assert.equal(messages.length, 1);
  assert.equal(rows().length, 1);
});

test("hourly cleanup bounds signup deletes and prunes only expired rate and mail events", async t => {
  const { sql, env, rows, signup, call, press, link } = setup(t);
  startClock(t);
  await signup();
  await press(link("confirm"));
  t.mock.timers.tick(1);
  await signup("b" + address);
  t.mock.timers.tick(6 * day - 1);
  const insert = sql.prepare("INSERT INTO beta_signups(id,email_hash,created_at,position) VALUES(?,?,?,?)");
  for (let i = 3; i <= 53; i++) insert.run(String(i), hash(String(i)), Date.now() - 1, i);
  insert.run("fresh", hash("fresh"), Date.now(), 54);
  t.mock.timers.tick(2 * day);
  sql.prepare("INSERT INTO beta_rate_events(ip_hash,created_at) VALUES(?,?)").run(hash(ip), Date.now() - hour + 1);
  const count = table => sql.prepare("SELECT COUNT(*) AS n FROM " + table).get().n;
  await worker.scheduled({}, env);
  assert.equal(rows().length, 4);
  assert.equal(count("beta_rate_events"), 1);
  assert.equal(count("beta_mail_log"), 2);
  await worker.scheduled({}, env);
  assert.deepEqual(rows().map(row => row.position), [1, 54]);
  t.mock.timers.tick(1);
  await worker.scheduled({}, env);
  assert.deepEqual(rows().map(row => row.position), [1]);
  assert.equal(count("beta_rate_events"), 0);
  assert.equal(count("beta_mail_log"), 1);
  assert.equal(sql.prepare("SELECT email_hash FROM beta_mail_log").get().email_hash, hash("b" + address));
});

test("resend gives a full 48 hours for confirmation and both cleanup paths", async t => {
  const { env, signup, link, rows, call, press } = setup(t);
  startClock(t);
  for (const email of [address, "b" + address]) await signup(email);
  t.mock.timers.tick(47 * hour);
  for (const email of [address, "b" + address]) await signup(email);
  const confirm = link("confirm");
  assert.equal(rows()[0].mail_sent_at, Date.now());
  t.mock.timers.tick(48 * hour);
  await worker.scheduled({}, env);
  await signup("c" + address);
  assert.equal(rows().length, 3);
  // The first address is still inside its own 48 hours, so it still holds place 1.
  assert.equal(await press(confirm), origin + "/beta?confirmed=1&seat=1&place=2");
  t.mock.timers.tick(1);
  await worker.scheduled({}, env);
  assert.deepEqual(rows().map(row => row.position), [2, 3]);
});

test("confirming out of order keeps each person's signup place and never repeats one", async t => {
  const { signup, call, press, messages, link } = setup(t);
  startClock(t);
  await signup("a" + address);
  await signup("b" + address);
  const shown = new Set();
  const confirm = async (i, place) => {
    const location = await press(link("confirm", messages[i]));
    assert.equal(location, origin + "/beta?confirmed=1&seat=1&place=" + place);
    shown.add(new URL(location).searchParams.get("place"));
  };
  await confirm(1, 2);
  await confirm(0, 1);
  assert.equal(shown.size, 2);
  await confirm(1, 2);
});

test("blocked and failed resends preserve the last delivered link and expiry", async t => {
  const { env, signup, link, rows, call, press, sql } = setup(t);
  startClock(t);
  env.BETA_MAIL_HOURLY = 1;
  await signup();
  const confirm = link("confirm");
  const sent = Date.now();
  t.mock.timers.tick(600000);
  assert.equal((await signup()).mailed, false);
  t.mock.timers.tick(hour);
  delete env.EMAIL;
  assert.equal((await signup()).mailed, false);
  assert.equal(rows()[0].mail_sent_at, sent);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM beta_mail_log").get().n, 1);
  assert.equal(await press(confirm), origin + "/beta?confirmed=1&seat=1&place=1");
});

test("leaving and immediately rejoining cannot reset the address limit", async t => {
  const { signup, messages, link, call, press, rows } = setup(t);
  startClock(t);
  for (let i = 0; i < 3; i++) {
    await signup();
    assert.equal(messages.length, i + 1);
    assert.equal(await press(link("leave")), origin + "/beta?left=1");
  }
  assert.deepEqual(await signup(), signupResult());
  assert.equal(rows().length, 3);
  assert.equal(messages.length, 3);
});

test("Gmail aliases share a row and three sends while delivery preserves spelling", async t => {
  const { signup, messages, rows } = setup(t);
  startClock(t);
  const aliases = ["a.b+x@gmail.com", "ab@googlemail.com", "AB@gmail.com"];
  for (const email of [...aliases, "A.B+four@GOOGLEMAIL.COM"]) {
    await signup(" " + email + " ");
    t.mock.timers.tick(600000);
  }
  assert.deepEqual(messages.map(m => m.to), aliases);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].email, aliases[0]);
  assert.equal(rows()[0].email_hash, hash("ab@gmail.com"));
});

test("other domains preserve dots but share plus tags", async t => {
  const { signup, rows, messages } = setup(t);
  for (const email of ["a.b@example.com", "ab@example.com", "x+1@example.com", "x@example.com"]) await signup(email);
  assert.deepEqual(rows().map(r => r.email_hash), ["a.b@example.com", "ab@example.com", "x@example.com"].map(hash));
  assert.equal(messages.length, 3);
});

test("domain cap reserves ten sends across IPs and reopens exactly one hour later", async t => {
  const { signup, rows, messages, sql } = setup(t);
  startClock(t);
  const send = i => signup(i + "@Example.COM", 200, {}, { "CF-Connecting-IP": "192.0.2." + i });
  for (let i = 1; i <= 9; i++) await send(i);
  const results = await Promise.all([send(10), signup("other@example.com")]);
  assert.deepEqual(results.map(r => r.mailed).sort(), [false, true]);
  assert.equal(messages.length, 10);
  assert.equal(rows().length, 11);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM beta_mail_log WHERE domain_hash = ?").get(hash("example.com")).n, 10);
  assert.equal((await signup("trap@example.com", 200, { pg_extra: "bot" })).mailed, false);
  const blocked = rows().find(r => r.mail_attempt_at === null);
  assert.equal((await signup()).mailed, true);
  t.mock.timers.tick(hour - 1);
  assert.equal((await signup(blocked.email)).mailed, false);
  t.mock.timers.tick(1);
  assert.equal((await signup(blocked.email)).mailed, true);
});

test("custom domain limit exempts only listed providers and their canonical equivalents", async t => {
  const { env, signup } = setup(t);
  env.BETA_MAIL_DOMAIN_HOURLY = "1";
  const providers = ["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com",
    "icloud.com", "me.com", "proton.me", "protonmail.com", "gmx.de", "gmx.net", "web.de", "yandex.com",
    "yandex.ru", "mail.ru", "qq.com"];
  for (const [i, domain] of [...providers, "sub.gmail.com"].entries()) {
    const send = local => signup(local + i + "@" + domain, 200, {}, { "CF-Connecting-IP": "192.0.2." + i });
    assert.equal((await send("a")).mailed, true);
    assert.equal((await send("b")).mailed, providers.includes(domain), domain);
  }
});

for (const cap of ["BETA_MAIL_HOURLY", "BETA_MAIL_DAILY"]) {
  test(cap + " hides membership across all signup paths when closed", async t => {
    const { signup, env, call, press, link, messages } = setup(t);
    startClock(t);
    env[cap] = 5;
    await signup("confirmed@example.org");
    await press(link("confirm"));
    for (let i = 0; i < 3; i++) {
      await signup();
      t.mock.timers.tick(600000);
    }
    await signup("pending@example.org");
    for (const email of ["new@example.org", "pending@example.org", "confirmed@example.org", address, "trap@example.org"]) {
      const result = await signup(email, 200, { pg_extra: email.startsWith("trap") ? "bot" : "" }, { "CF-Connecting-IP": "192.0.2.42" });
      assert.deepEqual(result, signupResult(false), email);
    }
    assert.equal(messages.length, 5);
  });
}

test("Turnstile is off unless both settings exist", async t => {
  const { signup, call, press, env } = setup(t);
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error(); });
  for (const [key, secret] of [[undefined, undefined], ["public", undefined], [undefined, "private"]]) {
    env.TURNSTILE_SITEKEY = key;
    env.TURNSTILE_SECRET = secret;
    assert.equal((await call("stats", 200)).challenge, null);
    assert.equal((await signup()).mailed, true);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

for (const [scenario, status] of [["success", 200], ["failure", 400], ["wrong action", 400], ["wrong hostname", 400], ["timeout", 400], ["network", 503], ["missing", 400], ["honeypot", 400]]) {
  test("Turnstile verification before writes: " + scenario, async t => {
    const { env, signup, call, press, messages, sql } = setup(t);
    env.TURNSTILE_SECRET = "private";
    env.TURNSTILE_SITEKEY = "public";
    const writes = () => sql.prepare("SELECT total_changes() AS n").get().n;
    const timeout = t.mock.method(AbortSignal, "timeout", ms => scenario === "timeout" ? AbortSignal.abort() : new AbortController().signal);
    const fetch = t.mock.method(globalThis, "fetch", async (url, { signal }) => {
      signal.throwIfAborted();
      if (scenario === "network") throw new Error("provider diagnostic");
      return Response.json({ hostname: scenario === "wrong hostname" ? "other.example" : new URL(origin).hostname, success: scenario !== "failure" && scenario !== "honeypot", action: scenario === "wrong action" ? "other" : "beta-signup" });
    });
    const result = await signup(address, status, scenario === "missing" ? {} : { turnstileToken: "a+b", pg_extra: scenario === "honeypot" ? "bot" : "" });
    if (status === 400) assert.deepEqual(result, { error: "challenge_failed" });
    if (status !== 200) assert.equal(writes(), 0);
    assert.equal(messages.length, Number(status === 200));
    assert.equal(fetch.mock.callCount(), Number(scenario !== "missing"));
    if (scenario !== "missing") {
      const [url, options] = fetch.mock.calls[0].arguments;
      assert.equal(url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
      assert.deepEqual(timeout.mock.calls[0].arguments, [10000]);
      assert.equal(options.signal, timeout.mock.calls[0].result);
      assert.equal(options.method, "POST");
      assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), { secret: "private", response: "a+b", remoteip: ip });
    }
    assert.deepEqual(await call("stats", 200), { seats: 200, taken: Number(status === 200), reserves: 50, seatsFull: false, reservesFull: false, challenge: { sitekey: "public" } });
  });
}

async function betaChallenge() {
  let script, options, payload, reset;
  const nodes = {};
  const node = id => nodes[id] ??= {
    querySelector: node, setAttribute(name, value) { this[name] = value; }, addEventListener(name, fn) { this[name] = fn; },
  };
  const email = Object.assign(node("email"), { value: "", validity: { valid: false } });
  node("form").elements = { email, pg_extra: { value: "" } };
  runInNewContext(read("web/beta.js"), {
    location: { search: "" }, URLSearchParams,
    document: { querySelector: node, createElement: node, head: { append(s) { script = s; } } },
    turnstile: { render(target, config) { options = config; return "widget"; }, reset(id) { reset = id; } },
    async fetch(path, init) {
      if (path.endsWith("stats")) return Response.json({ seats: 200, taken: 0, challenge: { sitekey: "public" } });
      payload = JSON.parse(init.body);
      return Response.json({ error: "challenge_failed" }, { status: 400 });
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(script?.src, "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
  const enter = (value, valid = true) => {
    email.value = value;
    email.validity.valid = valid;
    email.input();
  };
  return {
    script, enter, email, node, button: node("button"),
    start() { script.onload(); return options; },
    submit: () => node("form").submit({ preventDefault() {} }),
    sent: () => payload, reset: () => reset,
  };
}

test("beta shows independent reasons when the email and human check both need attention", async () => {
  const { button, email, enter, node, start, submit, sent } = await betaChallenge();
  const status = node("#verification");
  const hint = node("#email-hint");
  assert.match(status.textContent, /human check/i);
  node("#challenge").clientWidth = 270;
  const options = start();
  assert.equal(options.size, "compact");
  assert.equal(options.sitekey, "public");
  assert.equal(options.action, "beta-signup");
  assert.equal(options.language, "en");
  assert.equal(button.disabled, true);
  enter("not an email", false);
  assert.equal(email["aria-invalid"], "true");
  assert.equal(hint.textContent, "Enter a valid email address.");
  assert.match(status.textContent, /human check/i);
  options.callback("token");
  assert.equal(status.textContent, "");
  assert.equal(button.disabled, true);
  enter("local@host");
  assert.equal(button.disabled, true);
  assert.equal(email["aria-invalid"], "true");
  await submit();
  assert.equal(sent(), undefined);
  enter(address);
  assert.equal(email["aria-invalid"], "false");
  assert.equal(hint.textContent, "");
  assert.equal(button.disabled, false);
  enter("", false);
  email.blur();
  assert.equal(button.disabled, true);
  assert.match(hint.textContent, /email address/i);
});

test("beta waits for a new check on expiry, timeout, failure and a denied submission", async () => {
  const { button, email, enter, node, start, submit, sent, reset } = await betaChallenge();
  const status = node("#verification");
  node("#challenge").clientWidth = 300;
  const options = start();
  assert.equal(options.size, "normal");
  for (const [action, reason] of [["expired", /expired/i], ["timeout", /timed out/i], ["error", /failed/i]]) {
    enter(address);
    options.callback("old token");
    assert.equal(button.disabled, false);
    options[action + "-callback"]();
    assert.equal(button.disabled, true);
    enter("other@example.org");
    assert.match(status.textContent, reason);
    assert.equal(email["aria-invalid"], "false");
    assert.equal(button.disabled, true);
    await submit();
    assert.equal(sent(), undefined);
  }
  options.callback("token");
  await submit();
  assert.equal(sent().turnstileToken, "token");
  assert.equal(reset(), "widget");
  assert.equal(button.disabled, true);
  assert.match(status.textContent, /verification failed/i);
  options.callback("new token");
  assert.equal(button.disabled, false);
  assert.equal(status.textContent, "");
});

test("blocked verification keeps explaining the disabled button after email edits", async () => {
  const { script, enter, button, node, submit, sent } = await betaChallenge();
  script.onerror();
  enter(address);
  assert.equal(button.disabled, true);
  assert.match(node("#verification").textContent, /could not load.*refresh/i);
  await submit();
  assert.equal(sent(), undefined);
});

test("only beta allows Turnstile script and frame, and privacy and setup explain it", () => {
  const [base, beta] = read("web/_headers").split("\n/beta\n");
  assert.doesNotMatch(base, /challenges\.cloudflare/);
  assert.match(beta ?? "", /! Content-Security-Policy\s+Content-Security-Policy: .*script-src 'self' https:\/\/challenges\.cloudflare\.com;.*frame-src https:\/\/challenges\.cloudflare\.com/);
  assert.match(read("web/privacy.html").split('id="beta"')[1].split("</section>")[0], /Cloudflare Turnstile/);
  for (const term of ["Response timing", "lock them out for up to seven days", "TURNSTILE_SECRET", "TURNSTILE_SITEKEY", "BETA_MAIL_DOMAIN_HOURLY", "support@gateweave.com"]) {
    assert.ok(read("README.md").split("## Founding Beta signup")[1].includes(term));
  }
});

test("pending entries fill capacity atomically and a new signup can replace interest after expiry", async t => {
  const { env, signup, sql, rows, call, press, messages } = setup(t);
  startClock(t);
  env.BETA_SEATS = env.BETA_RESERVES = "1";
  await signup();
  const results = await Promise.all(["a@example.org", "b@example.org"].map(email => signup(email)));
  assert.equal(results.filter(result => result.interest).length, 1);
  assert.equal(rows().length, 2);
  assert.equal(messages.length, 2);
  const { email } = sql.prepare("SELECT email FROM beta_interest").get();
  assert.equal((await call("stats", 200)).reservesFull, true);
  t.mock.timers.tick(48 * hour + 1);
  assert.equal((await call("stats", 200)).seatsFull, false);
  assert.equal((await signup(email)).mailed, true);
  assert.equal(sql.prepare("SELECT * FROM beta_interest").get(), undefined);
  assert.equal(rows()[0].email, email);
});

test("interest stores only the first canonical entry, hides duplicates and expires at 90 days", async t => {
  const { env, signup, sql, messages } = setup(t);
  startClock(t);
  env.BETA_SEATS = env.BETA_RESERVES = 1;
  await signup();
  await signup("b" + address);
  const created = Date.now();
  const email = "A.B+tag@googlemail.com";
  const first = await signup(email, 200, { src: "daily" });
  assert.deepEqual(first, signupResult(false, 1, true, true, 1));
  t.mock.timers.tick(hour);
  assert.deepEqual(await signup("ab@gmail.com"), first);
  assert.deepEqual(await signup(address), first);
  const interest = () => sql.prepare("SELECT * FROM beta_interest").all().map(row => ({ ...row }));
  const saved = [{ email, email_hash: hash("ab@gmail.com"), src: "daily", created_at: created, status: "interest" }];
  assert.deepEqual(interest(), saved);
  assert.equal(messages.length, 2);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM beta_mail_log").get().n, 2);
  t.mock.timers.tick(90 * day - hour - 1);
  await worker.scheduled({}, env);
  assert.deepEqual(interest(), saved);
  t.mock.timers.tick(1);
  await worker.scheduled({}, env);
  assert.deepEqual(interest(), []);
});

test("interest still checks Turnstile, honeypot and IP limits even with mail stopped", async t => {
  const { env, signup, sql, messages } = setup(t);
  env.BETA_SEATS = env.BETA_RESERVES = 1;
  await signup();
  await signup("b" + address);
  env.BETA_MAIL_DAILY = 1;
  env.TURNSTILE_SECRET = "private";
  env.TURNSTILE_SITEKEY = "public";
  t.mock.method(globalThis, "fetch", async () => Response.json({
    success: true, action: "beta-signup", hostname: new URL(origin).hostname,
  }));
  await signup("missing" + address, 400);
  const token = { turnstileToken: "ok" };
  const trap = await signup("trap" + address, 200, { ...token, pg_extra: "bot" });
  for (const prefix of ["c", "d"]) assert.deepEqual(await signup(prefix + address, 200, token), trap);
  await signup("over" + address, 429, token);
  assert.deepEqual(sql.prepare("SELECT email FROM beta_interest ORDER BY email").all().map(r => r.email), ["c" + address, "d" + address]);
  assert.equal(messages.length, 2);
});

test("daily domain cap allows 30 across subdomains, then reopens at 24 hours", async t => {
  const { signup, messages } = setup(t);
  startClock(t);
  const send = i => signup(i + "@sub" + i + ".example.co.uk", 200, {}, { "CF-Connecting-IP": "192.0.2." + i });
  for (let i = 1; i <= 30; i++) {
    if (i === 11 || i === 21) t.mock.timers.tick(hour);
    assert.equal((await send(i)).mailed, true);
  }
  t.mock.timers.tick(22 * hour - 1);
  assert.equal((await send(31)).mailed, false);
  assert.equal(messages.length, 30);
  t.mock.timers.tick(1);
  assert.equal((await send(31)).mailed, true);
});

test("both caps use the registrable domain approximation and daily exemptions", async t => {
  const { env, signup, sql } = setup(t);
  env.BETA_DOMAIN_DAILY = "1";
  const domains = ["example.com", "example.co.uk", "example.com.tr", "example.com.au", "example.org.uk",
    "example.net.au", "example.gov.uk", "example.ac.uk", "example.edu.tr"];
  for (const [i, domain] of domains.entries()) {
    const send = prefix => signup("user@" + prefix + domain, 200, {}, { "CF-Connecting-IP": "192.0.2." + i });
    assert.equal((await send("one.a.")).mailed, true);
    assert.equal((await send("two.")).mailed, false);
    assert.equal((await send("other")).mailed, true);
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM beta_mail_log WHERE domain_hash = ?").get(hash(domain)).n, 1);
  }
  for (const email of ["a@gmail.com", "b@googlemail.com"]) assert.equal((await signup(email)).mailed, true);
  env.BETA_MAIL_DOMAIN_HOURLY = 1;
  env.BETA_DOMAIN_DAILY = 10;
  assert.equal((await signup("user@other.example.com")).mailed, false);
});

test("opening the confirm or leave link changes nothing; only the page's button does (AGT-314)", async t => {
  const { signup, rows, link, press, env } = setup(t);
  await signup();
  const before = JSON.stringify(rows());
  // A mail scanner opens every link in the message, more than once, before the person reads it.
  for (const action of ["leave", "confirm", "leave"]) {
    const response = await worker.fetch(new Request(origin + "/api/beta/" + link(action), { headers: { "CF-Connecting-IP": ip } }), env);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes(action === "confirm" ? ">Confirm my email</button>" : ">Leave the list</button>"));
    assert.ok(html.includes(`<form method="post" action="/api/beta/${action}">`));
  }
  assert.equal(JSON.stringify(rows()), before);
  assert.equal(rows()[0].confirmed_at, null);
  assert.equal(rows()[0].left_at, null);
  // The person's own press on Confirm still works, and so does Leave afterwards.
  assert.equal(await press(link("confirm")), origin + "/beta?confirmed=1&seat=1&place=1");
  assert.notEqual(rows()[0].confirmed_at, null);
  assert.equal(await press(link("leave")), origin + "/beta?left=1");
  assert.notEqual(rows()[0].left_at, null);
});

test("the link page escapes what the link carries", async t => {
  const { env } = setup(t);
  const response = await worker.fetch(new Request(origin + '/api/beta/confirm?id=%22%3E%3Cscript%3Ex%3C%2Fscript%3E&t=a%26b'), env);
  const html = await response.text();
  assert.doesNotMatch(html, /<script/);
  assert.ok(html.includes('value="&#34;&#62;&#60;script&#62;x&#60;/script&#62;"'));
  assert.ok(html.includes('value="a&#38;b"'));
});

test("a confirm or leave POST without its fields fails without a change", async t => {
  const { signup, rows, env } = setup(t);
  await signup();
  const before = JSON.stringify(rows());
  for (const [action, failure] of [["confirm", "confirmed=0"], ["leave", "left=0"]]) {
    for (const body of [undefined, "", "id=&t=", "t=x", JSON.stringify({ id: "x", t: "y" })]) {
      const response = await worker.fetch(new Request(origin + "/api/beta/" + action, {
        method: "POST", headers: { "CF-Connecting-IP": ip, "Content-Type": "application/x-www-form-urlencoded" }, body,
      }), env);
      assert.equal(response.status, 303);
      assert.equal(response.headers.get("Location"), origin + "/beta?" + failure);
    }
  }
  assert.equal(JSON.stringify(rows()), before);
});
