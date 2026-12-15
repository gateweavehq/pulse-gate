// Run npm run build:site, then NODE_PATH=<Playwright host node_modules> node scripts/ui-shots.mjs.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { sample } from "./seed-local.mjs";
import { policyGuide } from "../worker/actions.mts";
const { chromium } = createRequire(import.meta.url)("playwright");
const site = process.env.SHOT_SITE || "site-staging";
const output = process.env.SHOT_OUTPUT || "ui-shots";
mkdirSync(output, { recursive: true });
const now = Date.UTC(2026, 11, 15, 14, 32);
const { pending, history, rules, sessions, passkeys, companions } = await sample(now);
const browser = await chromium.launch();
const check = process.argv.includes("--check");
const states = process.argv.includes("--empty")
  ? ["empty", "history-empty", "rules-empty"]
  : [
      "home",
      "invite",
      "request-invite",
      "empty",
      "pending",
      "payment",
      "delete",
      "deploy",
      "hold",
      "presence-needed",
      "presence-done",
      "presence-expired",
      "approved",
      "reject-sheet",
      "rejected",
      "expired",
      "rules",
      "rules-near",
      "rules-invalid",
      "rules-edit",
      "passkey-failed",
      "offline",
      "rate-limited",
      "history",
      "history-used",
      "history-rejected",
      "history-expired",
      "settings",
      "settings-rename",
      "settings-remove",
      "settings-last",
      "settings-unlink",
      "forgotten",
      "history-empty",
      "rules-empty",
      "rules-error",
      "history-missing",
    ];
async function capture(width, height, colorScheme) {
  const page = await browser.newPage({
    viewport: { width, height },
    deviceScaleFactor: Number(process.env.CHECK_SCALE || 1),
    colorScheme,
    timezoneId: "UTC",
    locale: "en-US",
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(4000);
  await page.clock.setFixedTime(now);
  let state, signedIn, item, records;
  page.on("pageerror", (e) => {
    throw e;
  });
  await page.addInitScript(() => {
    if (!/home|invite|failed|offline|limited|forgotten/.test(location.search))
      localStorage.setItem("pulsegate.staging.credential", "sample");
    else localStorage.clear();
    Object.defineProperty(navigator, "credentials", {
      value: {
        get() {
          throw new DOMException("Cancelled", "NotAllowedError");
        },
      },
    });
    window.PublicKeyCredential.parseRequestOptionsFromJSON = (x) => x;
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (!path.startsWith("/api/")) return route.fulfill({ path: site + (path === "/" ? "/index.html" : path) });
    const empty = state.endsWith("empty");
    const active = structuredClone(rules);
    if (state !== "rules-invalid") Object.assign(active[2], { dailyLimitMinor: 10, valid: true });
    if (state !== "rules-near") active[0].usedMinor = 1200;
    const replies = {
      "/api/devices": { sessions, passkeys: state === "settings-last" ? passkeys.slice(0, 1) : passkeys, companions },
      "/api/session": { signedIn, name: "Local Judge" },
      "/api/session/start": { id: "sample", options: {} },
      "/api/pending": empty ? [] : pending,
      "/api/proposal": item,
      "/api/policy": { rules: empty ? [] : active, guide: policyGuide() },
      "/api/history": records.slice(url.search ? 30 : 0, url.search ? 60 : 30),
      "/api/approval/start": { id: "demo", options: {}, expiresAt: now + 120000 },
    };
    const json = replies[path] ?? records.find((r) => path === "/api/history/" + r.id);
    const fail =
      state === "rate-limited" && path.endsWith("start")
        ? 429
        : state === "rules-error" && path === "/api/policy"
          ? 503
          : !json
            ? 404
            : 0;
    await route.fulfill({
      status: fail || 200,
      headers: { Date: new Date(now).toUTCString(), "X-Has-More": String(records.length > 30 && !url.search) },
      json: fail ? { error: fail === 429 ? "busy" : fail === 404 ? "not_found" : "staging_unavailable" } : json,
    });
  });
  for (state of states) {
    signedIn = !["home", "invite", "request-invite", "passkey-failed", "rate-limited", "offline"].includes(state);
    records = state === "history-empty" ? [] : history;
    item = {
      payment: pending[0],
      delete: { ...history[2], status: "pending", expiresAt: pending[0].expiresAt, presenceReady: true },
      deploy: pending[2],
      hold: { ...pending[1], presenceReady: true },
      approved: history[3],
      "reject-sheet": pending[0],
      rejected: history[1],
      expired: history[2],
      forgotten: pending[0],
    }[state];
    if (state.startsWith("presence"))
      item = { ...pending[1], presenceReady: state === "presence-done", presenceExpired: state === "presence-expired" };
    if (state === "approved") {
      item = {
        ...item,
        createdAt: now - 60000,
        decidedAt: now - 30000,
        receiptExpiresAt: now + 90000,
        record: { ...item.record, issuedAt: now - 30000, expiresAt: now + 90000 },
      };
      records = [item, ...history.filter((r) => r.id !== item.id)];
    }
    const detail = ["history-used", "history-rejected", "history-expired"].indexOf(state);
    const hash = item
      ? "approve=" + item.id
      : detail >= 0
        ? "history/" + history[detail].id
        : state === "history-missing"
          ? "history/missing"
          : state.startsWith("history")
            ? "history"
            : state.startsWith("rules")
              ? "rules"
              : state.startsWith("settings")
                ? "settings"
                : "";
    await page.goto("https://localhost/?view=" + state + "#" + hash);
    if (state === "invite") await page.click("#show-invite");
    if (state === "request-invite") await page.click("#auth summary");
    if (state === "offline") await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    if (["passkey-failed", "rate-limited"].includes(state)) await page.click("#signin");
    if (state.startsWith("settings")) await page.waitForSelector("#device-list button");
    if (["settings-rename", "settings-remove", "settings-unlink"].includes(state)) {
      const action = state.slice(9);
      await page.locator("#device-list button").filter({ hasText: new RegExp("^" + action + "$", "i") }).first().click();
    }
    if (state === "reject-sheet") await page.click("#reject");
    if (state === "rules-edit") await page.click("#rules button");
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    if (check)
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
        "Overflow " + state + " " + width,
      );
    const shot = async (suffix) =>
      page.screenshot({
        path: output + "/" + width + "-" + colorScheme + "-" + state + suffix + ".png",
        animations: "disabled",
      });
    if (check && state === "rules") assert.equal(await page.evaluate(() => window.scrollY), 0);
    await shot("");
    if (state === "settings" || state === "settings-last") {
      await page.locator("#devices").evaluate(el => el.scrollIntoView());
      await shot("-devices");
      await page.locator("#device-list h3").nth(1).evaluate(el => el.scrollIntoView());
      await shot("-passkeys");
    }
    if (["rules", "rules-near", "rules-invalid"].includes(state)) {
      await page.locator("#automatic").evaluate((el) => el.scrollIntoView());
      await shot("-limits");
      await page.locator("#always").evaluate((el) => el.scrollIntoView());
      await shot("-always");
    }
    if (detail >= 0) {
      await page.evaluate(() => {
        const dialog = document.querySelector("#decision");
        if (dialog) dialog.scrollTop = dialog.scrollHeight;
      });
      await shot("-record");
    }
    if (state === "delete" || state === "hold") {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await shot("-actions");
    }
    if (check) await verify(page, state, width);
  }
  await page.close();
}
try {
  await Promise.all(
    (process.env.CHECK_WIDTH
      ? [[Number(process.env.CHECK_WIDTH), Number(process.env.CHECK_HEIGHT || 844)]]
      : [
          [390, 844],
          [1280, 800],
        ]
    ).flatMap(([w, h]) => ["light", "dark"].map((c) => capture(w, h, c))),
  );
} finally {
  await browser.close();
}

async function verify(page, state, width) {
  const focus = () => page.evaluate(() => document.activeElement.id);
  if (["settings-rename", "settings-remove", "settings-unlink"].includes(state)) {
    assert.equal(await focus(), state === "settings-rename" ? "device-label" : "device-cancel");
    assert.ok(await page.locator("#device-sheet").evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.keyboard.press("Escape");
    await page.waitForSelector("#device-sheet", { state: "hidden" });
    assert.equal(await page.locator("#device-list button:focus").count(), 1);
  }
  if (state === "home") {
    for (const link of await page.locator("footer a").all()) assert.ok((await link.boundingBox()).height >= 44);
  }
  if (state === "forgotten") assert.ok(await page.isVisible("#reauthenticate"));
  if (state === "reject-sheet") {
    assert.equal(await page.locator("#reject-sheet input:focus").count(), 1);
    assert.ok(await page.locator("#reject-sheet").evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.keyboard.press("Escape");
    await page.waitForSelector("#reject-sheet", { state: "hidden" });
    assert.equal(await focus(), "reject");
  }
  if (state === "rules-edit") {
    await page.keyboard.press("Escape");
    await page.waitForSelector("#sheet", { state: "hidden" });
    assert.match(await focus(), /^edit-/);
  }
  if (state === "history") {
    assert.equal(await page.locator(".record").count(), 30);
    await page.click("#more");
    await page.waitForFunction(() => document.querySelectorAll(".record").length === 45);
    const row = page.locator(".record").last();
    await row.click();
    await page.waitForSelector("#decision[open]");
    await page.keyboard.press("Escape");
    await page.waitForSelector("#decision", { state: "hidden" });
    assert.equal(await focus(), await row.getAttribute("id"));
  }
  if (["history-used", "history-rejected", "history-expired"].includes(state)) {
    const dialog = page.locator("#decision[open]");
    const header = dialog.locator(".row");
    const background = await header.evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.match(background, /^rgb\(/, "Expected an opaque detail header");
    assert.equal(background, await dialog.evaluate((el) => getComputedStyle(el).backgroundColor));
    const gap = await header.evaluate((el) => {
      const sheet = el.parentElement;
      return el.getBoundingClientRect().top - sheet.getBoundingClientRect().top - sheet.clientTop;
    });
    assert.ok(Math.abs(gap) <= 1, "Sticky header should cover the top of the scrolled sheet");
    const times = dialog.locator("time");
    assert.equal(await times.count(), state === "history-used" ? 6 : 3, "Missing timeline or record time");
    for (const time of await times.all()) {
      const lines = await time.evaluate((el) =>
        Array.from(el.children, (part) => {
          const range = document.createRange();
          range.selectNodeContents(part);
          return Array.from(range.getClientRects(), (rect) => rect.top);
        }),
      );
      assert.equal(lines.length, 2);
      for (const line of lines) assert.equal(line.length, 1, `Wrapped time in ${state} at ${width}`);
      assert.ok(lines[0][0] < lines[1][0], "Relative time should be below the absolute time");
    }
  }
  if (state === "history-used") {
    await page.context().grantPermissions(["clipboard-write", "clipboard-read"]);
    await page.click("#decision-body button");
    await page.waitForSelector("#copied:not(:empty)");
    assert.equal(await page.textContent("#copied"), "Copied");
  }
  if (state === "hold") {
    const bar = page.locator(".action-bar");
    assert.equal(await bar.evaluate((el) => getComputedStyle(el).position), width <= 600 ? "sticky" : "static");
    const button = page.locator("#approve");
    const start = await button.boundingBox();
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.waitForSelector("#approve[data-ready=true]");
    assert.deepEqual(await button.boundingBox(), start);
    await page.mouse.up();
    await page.waitForSelector("#status[role=alert]");
    await page.click("#type-instead");
    await page.fill("#approval-value", "4.900,00");
    await page.waitForSelector("#typed-approve:enabled");
    assert.equal(await button.isVisible(), false);
    await page.click("#use-hold");
    assert.equal(await button.isVisible(), true);
  }
}
