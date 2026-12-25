import type { D1Database } from "@cloudflare/workers-types";

type Env = {
  BETA_DB: D1Database;
  BETA_HASH_KEY: string;
  BETA_SEATS?: number | string;
  BETA_RESERVES?: number | string;
  BETA_DOMAIN_DAILY?: number | string;
  BETA_MAIL_HOURLY?: number | string;
  BETA_MAIL_DAILY?: number | string;
  BETA_MAIL_DOMAIN_HOURLY?: number | string;
  TURNSTILE_SECRET?: string;
  TURNSTILE_SITEKEY?: string;
  EMAIL?: { send(message: { from: string; to: string; subject: string; text: string; html: string }): Promise<unknown> };
};
const hour = 3600000;
const day = 24 * hour;
const activeCount = "SELECT COUNT(*) FROM beta_signups WHERE confirmed_at IS NOT NULL AND left_at IS NULL";
const occupied = "SELECT COUNT(*) FROM beta_signups WHERE left_at IS NULL AND (confirmed_at IS NOT NULL OR COALESCE(mail_sent_at, created_at) >= ?)";
type Capacity = { seats: number; reserves: number };

function availability({ seats, reserves }: Capacity, taken: number) {
  return { seats, reserves, seatsFull: taken >= seats, reservesFull: taken >= seats + reserves };
}

const nextPosition = "SELECT COALESCE(MAX(position), 0) + 1 FROM beta_signups";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body: object, status = 200) => Response.json(body, { status, headers });
const encoder = new TextEncoder();

async function signingKey(secret: string) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function hash(key: CryptoKey, value: string) {
  const bytes = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function ipBucket(ip: string | null) {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  // URL normalizes compressed, mixed-case and IPv4-embedded IPv6 addresses.
  const [left, right] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const head = left ? left.split(":") : [];
  const tail = right ? right.split(":") : [];
  return [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail].slice(0, 4).join(":");
}

const MAIL_STEPS = [
  "We approve seat holders by hand, in waves. A confirmed place is not yet a seat.",
  "When your seat is approved, you get a single-use invite link. Open it within 24 hours.",
  "Set up a passkey, then complete a live camera check with the Presage SmartSpectra SDK.",
];

/**
 * The confirmation mail. Mail clients ignore stylesheets, so every style is inline and the layout
 * is a table. It carries no image and no link other than its two signed ones.
 */
function confirmationMail(intro: string, footer: string, confirmUrl: string, leaveUrl: string) {
  const text = [
    intro,
    "Confirm your email within 48 hours, or the place is released.",
    "Confirm: " + confirmUrl,
    "What happens next:\n" + MAIL_STEPS.map((step, i) => `${i + 1}. ${step}`).join("\n"),
    "Nothing is charged during the beta.",
    "Changed your mind? Leave: " + leaveUrl,
    footer,
    "PulseGate by Gateweave, Berlin. Privacy questions: privacy@gateweave.com",
  ].join("\n\n");
  const font = "font-family:Inter,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";
  const head = "font-family:'Plus Jakarta Sans',Inter,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";
  const href = (url: string) => url.replaceAll("&", "&amp;");
  const steps = MAIL_STEPS.map((step, i) => `<tr>
<td valign="top" style="${font}width:28px;padding:0 0 12px;"><span style="display:inline-block;width:22px;height:22px;line-height:22px;border-radius:11px;background:#e3eee6;color:#165c38;font-size:12px;font-weight:700;text-align:center;">${i + 1}</span></td>
<td style="${font}padding:1px 0 12px;font-size:15px;line-height:22px;color:#182920;">${step}</td>
</tr>`).join("");
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>Confirm your PulseGate beta signup</title></head>
<body style="margin:0;padding:0;background:#f3f5f2;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">Confirm within 48 hours to keep your place.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f2;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
<tr><td style="${head}padding:0 4px 16px;font-size:18px;font-weight:800;color:#182920;letter-spacing:-0.01em;">PulseGate <span style="font-weight:500;color:#555f58;">Founding Beta</span></td></tr>
<tr><td style="background:#ffffff;border:1px solid #d8ded7;border-radius:16px;padding:32px 28px;">
<h1 style="${head}margin:0 0 12px;font-size:24px;line-height:30px;font-weight:800;color:#182920;letter-spacing:-0.015em;">Confirm your email</h1>
<p style="${font}margin:0 0 8px;font-size:16px;line-height:24px;color:#182920;">${intro}</p>
<p style="${font}margin:0 0 24px;font-size:16px;line-height:24px;color:#555f58;">Confirm your email within 48 hours, or the place is released.</p>
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:10px;background:#165c38;">
<a href="${href(confirmUrl)}" style="${font}display:inline-block;padding:14px 28px;font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;">Confirm my email</a>
</td></tr></table>
<h2 style="${head}margin:32px 0 14px;font-size:16px;font-weight:700;color:#182920;">What happens next</h2>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${steps}</table>
<p style="${font}margin:8px 0 0;padding:12px 14px;background:#e3eee6;border-radius:10px;font-size:14px;line-height:20px;color:#165c38;">Nothing is charged during the beta.</p>
</td></tr>
<tr><td style="${font}padding:20px 4px 0;font-size:13px;line-height:20px;color:#555f58;">
<p style="margin:0 0 8px;">Changed your mind? <a href="${href(leaveUrl)}" style="color:#555f58;">Leave the beta list</a>.</p>
<p style="margin:0 0 8px;">${footer}</p>
<p style="margin:0;">PulseGate by Gateweave, Berlin. Privacy questions: privacy@gateweave.com</p>
</td></tr>
</table></td></tr></table>
</body></html>`;
  return { text, html };
}

async function sendConfirmation(env: Env, to: string, origin: string, id: string, confirm: string, leave: string) {
  const intro = "You signed up for the PulseGate Founding Beta.";
  const footer = "If you did not sign up, ignore this email; nothing happens without the confirm link.";
  const confirmUrl = `${origin}/api/beta/confirm?id=${id}&t=${confirm}`;
  const leaveUrl = `${origin}/api/beta/leave?id=${id}&t=${leave}`;
  const { text, html } = confirmationMail(intro, footer, confirmUrl, leaveUrl);
  if (!env.EMAIL) return false;
  try {
    await env.EMAIL.send({
      from: "PulseGate <beta@gateweave.com>", to, subject: "Confirm your PulseGate beta signup", text, html,
    });
    return true;
  } catch {
    return false;
  }
}

function expiredSignups(db: D1Database, now: number, priority: string | null = null) {
  return db.prepare(`
    DELETE FROM beta_signups WHERE id IN (
      SELECT id FROM beta_signups WHERE confirmed_at IS NULL AND left_at IS NULL
        AND COALESCE(mail_sent_at, created_at) < ?
      ORDER BY email_hash = ? DESC, COALESCE(mail_sent_at, created_at) LIMIT 50
    )
  `).bind(now - 2 * day, priority);
}

const exemptDomains = new Set([
  "gmail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com",
  "proton.me", "protonmail.com", "gmx.de", "gmx.net", "web.de", "yandex.com", "yandex.ru", "mail.ru", "qq.com",
]);

// Approximate registrable domains without a public suffix list. Common
// second-level categories need one more label to distinguish organizations.
const categories = new Set(["co", "com", "org", "net", "gov", "ac", "edu"]);
function registrableDomain(domain: string) {
  const labels = domain.split(".");
  return labels.slice(categories.has(labels[labels.length - 2]) ? -3 : -2).join(".");
}

function canonicalAddress(email: string) {
  const [local, host] = email.toLowerCase().split("@");
  const domain = host === "googlemail.com" ? "gmail.com" : host;
  const [base] = local.split("+");
  const name = domain === "gmail.com" ? base.replaceAll(".", "") : base;
  return { address: name + "@" + domain, domain };
}

function challenge(env: Env) {
  return env.TURNSTILE_SECRET && env.TURNSTILE_SITEKEY ? { sitekey: env.TURNSTILE_SITEKEY } : null;
}

async function verifyChallenge(secret: string, token: unknown, ip: string | null, hostname: string) {
  const failed = () => json({ error: "challenge_failed" }, 400);
  if (typeof token !== "string" || !token || token.length > 2048) return failed();
  const signal = AbortSignal.timeout(10000);
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", signal,
      body: new URLSearchParams({ secret, response: token, remoteip: ip ?? "" }),
    });
    if (!response.ok) return json({ error: "unavailable" }, 503);
    const result = await response.json() as { success?: boolean; action?: string; hostname?: string };
    return result.success === true && result.action === "beta-signup" && result.hostname === hostname ? null : failed();
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) return failed();
    return json({ error: "unavailable" }, 503);
  }
}

async function signup(request: Request, env: Env, capacity: Capacity, limits: {
  hourly: number; daily: number; domainHourly: number; domainDaily: number;
}) {
  const { hourly, daily, domainHourly, domainDaily } = limits;
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== new URL(request.url).origin) return json({ error: "forbidden" }, 403);

  const invalid = () => json({ error: "invalid_email" }, 400);
  const reader = request.body?.getReader();
  if (!reader) return invalid();
  // Allow a 2048-character Turnstile token in addition to the signup payload.
  const secret = env.TURNSTILE_SITEKEY && env.TURNSTILE_SECRET;
  const bytes = new Uint8Array(secret ? 4096 : 2048);
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > bytes.length) {
      await reader.cancel();
      return json({ error: "too_large" }, 413);
    }
    bytes.set(value, size);
    size += value.length;
  }

  let body;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  } catch {
    return invalid();
  }
  const email = typeof body?.email === "string" ? body.email.trim() : "";
  if (email.length > 254 || !/^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/.test(email)) return invalid();
  const ip = request.headers.get("CF-Connecting-IP");
  if (secret) {
    const failure = await verifyChallenge(secret, body.turnstileToken, ip, new URL(request.url).hostname);
    if (failure) return failure;
  }
  const db = env.BETA_DB;
  const sources = ["daily", "devto", "reel", "linkedin", "github", "direct"];
  const src = body.src === undefined || body.src === "" ? "direct" : sources.includes(body.src) ? body.src : "other";
  const key = await signingKey(env.BETA_HASH_KEY);
  const bucket = ipBucket(ip);
  const ipHash = await hash(key, bucket);
  const prefixHash = bucket.includes(":") ? await hash(key, bucket.split(":").slice(0, 3).join(":")) : null;
  const now = Date.now();
  await db.prepare("DELETE FROM beta_rate_events WHERE created_at <= ?").bind(now - hour).run();
  const allowed = await db.prepare(`
    INSERT INTO beta_rate_events (ip_hash, prefix_hash, created_at)
    SELECT ?, ?, ?
    WHERE (SELECT COUNT(*) FROM beta_rate_events WHERE ip_hash = ? AND created_at > ?) < 5
      AND (SELECT COUNT(*) FROM beta_rate_events WHERE prefix_hash = ? AND created_at > ?) < 20
    RETURNING created_at
  `).bind(ipHash, prefixHash, now, ipHash, now - hour, prefixHash, now - hour).first();
  if (!allowed) return json({ error: "rate_limited" }, 429);
  const globalOpen = `(SELECT COUNT(*) FROM beta_mail_log WHERE sent_at > ?) < ?
    AND (SELECT COUNT(*) FROM beta_mail_log WHERE sent_at > ?) < ?`;
  const globalArgs = [now - hour, hourly, now - day, daily];
  const { address, domain } = canonicalAddress(email);
  const domainHash = exemptDomains.has(domain) ? null : await hash(key, registrableDomain(domain));
  const domainOpen = `(? IS NULL OR (
    (SELECT COUNT(*) FROM beta_mail_log WHERE domain_hash = ? AND sent_at > ?) < ?
    AND (SELECT COUNT(*) FROM beta_mail_log WHERE domain_hash = ? AND sent_at > ?) < ?))`;
  const domainArgs = [domainHash, domainHash, now - hour, domainHourly, domainHash, now - day, domainDaily];
  const expiry = now - 2 * day;
  const limit = capacity.seats + capacity.reserves;
  const statusQuery = `SELECT (${occupied}) AS taken, (${globalOpen}) AS global_open, ${domainOpen} AS domain_open`;
  const statusArgs = [expiry, ...globalArgs, ...domainArgs];
  type MailStatus = { taken: number; global_open: number; domain_open: number };
  // place is the new signup's number in signup order among held places. It is sent only for a signup
  // this request created, so a repeat request does not reveal that an address is already on the list.
  function success(status: MailStatus, mailed: boolean, place?: number) {
    const flags = availability(capacity, status.taken);
    const held = !flags.reservesFull && place !== undefined ? { place, seat: place <= capacity.seats } : {};
    return json({ ok: true, ...flags, interest: flags.reservesFull, mailed: !flags.reservesFull && mailed, ...held });
  }
  if (body.pg_extra) {
    const status = (await db.prepare(statusQuery).bind(...statusArgs).first<MailStatus>())!;
    // The honeypot answers like a new signup, so a bot cannot tell it apart by the place field.
    return success(status, Boolean(status.global_open && status.domain_open), status.taken + 1);
  }

  const emailHash = await hash(key, address);
  const underCap = "(SELECT COUNT(*) FROM beta_mail_log WHERE email_hash = ? AND sent_at > ?) < 3";
  const eligible = `email_hash = ? AND left_at IS NULL AND confirmed_at IS NULL
    AND (mail_attempt_at IS NULL OR mail_attempt_at <= ?)`;
  const cutoff = now - 600000;
  // D1 runs the batch transactionally. Reserve capacity before contacting the
  // provider, without replacing a working token on a blocked or failed resend.
  const id = crypto.randomUUID();
  const existing = "SELECT 1 FROM beta_signups WHERE email_hash = ? AND left_at IS NULL";
  const [, snapshot, , , , current, reserved] = await db.batch([
    expiredSignups(db, now, emailHash),
    db.prepare(`${statusQuery}, ${underCap} AS allowed`)
      .bind(...statusArgs, emailHash, now - 7 * day),
    db.prepare(`
      INSERT INTO beta_interest (email, email_hash, src, created_at)
      SELECT ?, ?, ?, ? WHERE (${occupied}) >= ? AND NOT EXISTS (${existing})
      ON CONFLICT(email_hash) DO NOTHING
    `).bind(email, emailHash, src, now, expiry, limit, emailHash),
    db.prepare(`
      INSERT INTO beta_signups (id, email, email_hash, src, created_at, position)
      SELECT ?, ?, ?, ?, ?, (${nextPosition}) WHERE (${occupied}) < ? AND ${underCap}
      ON CONFLICT(email_hash) WHERE left_at IS NULL DO NOTHING
    `).bind(id, email, emailHash, src, now, expiry, limit, emailHash, now - 7 * day),
    // A fresh signup after capacity reopens replaces the interest entry.
    db.prepare(`DELETE FROM beta_interest WHERE email_hash = ? AND EXISTS (${existing})`).bind(emailHash, emailHash),
    db.prepare(`
      SELECT id, mail_error_at, (${eligible}) AS due, (
        SELECT COUNT(*) FROM beta_signups held WHERE held.left_at IS NULL AND held.position <= beta_signups.position
          AND (held.confirmed_at IS NOT NULL OR COALESCE(held.mail_sent_at, held.created_at) >= ?)
      ) AS place FROM beta_signups WHERE email_hash = ? AND left_at IS NULL
    `).bind(emailHash, cutoff, expiry, emailHash),
    db.prepare(`
      INSERT INTO beta_mail_log (email_hash, domain_hash, sent_at)
      SELECT email_hash, ?, ? FROM beta_signups WHERE ${eligible} AND ${underCap}
        AND (id = ? OR (${occupied}) < ?)
        AND ${globalOpen} AND ${domainOpen}
      RETURNING rowid AS reservation
    `).bind(domainHash, now, emailHash, cutoff, emailHash, now - 7 * day, id, expiry, limit, ...globalArgs, ...domainArgs),
  ]);
  const status = snapshot.results[0] as MailStatus & { allowed: number };
  if (status.taken >= limit || !status.global_open || !status.domain_open) return success(status, false);
  if (!status.allowed) return success(status, true);
  const row = current.results[0] as { id: string; due: number; mail_error_at: number | null; place: number };
  const place = row.id === id ? row.place : undefined;
  if (!row.due) return success(status, row.mail_error_at === null, place);
  const log = reserved.results[0] as { reservation: number } | undefined;
  if (!log) return success(status, false, place);

  const confirm = randomToken();
  const leave = randomToken();
  const [confirmHash, leaveHash] = await Promise.all([hash(key, confirm), hash(key, leave)]);
  const mailed = await sendConfirmation(env, email, new URL(request.url).origin, row.id, confirm, leave);
  if (mailed) {
    await db.prepare(`
      UPDATE beta_signups SET mail_sent_at = ?, mail_error_at = NULL, confirm_token_hash = ?, leave_token_hash = ?
      WHERE id = ? AND mail_attempt_at = ?
    `).bind(Date.now(), confirmHash, leaveHash, row.id, now).run();
  } else {
    await db.batch([
      db.prepare("DELETE FROM beta_mail_log WHERE rowid = ? AND email_hash = ? AND sent_at = ?").bind(log.reservation, emailHash, now),
      db.prepare("UPDATE beta_signups SET mail_error_at = ? WHERE id = ? AND mail_attempt_at = ?")
        .bind(Date.now(), row.id, now),
    ]);
  }
  return success(status, mailed, place);
}

// Mail systems open the links in a message to check them before anybody reads it. So opening a confirm
// or leave link only shows a page with one button; the button's POST is what confirms or leaves.
const linkPages = {
  confirm: { title: "Confirm your email", text: "Press the button to confirm your place on the PulseGate beta list.", button: "Confirm my email" },
  leave: { title: "Leave the beta list", text: "Press the button to leave the PulseGate beta list. Your email address is then deleted.", button: "Leave the list" },
} as const;
const attribute = (value: string) => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);

function linkPage(url: URL, action: "confirm" | "leave") {
  const page = linkPages[action];
  const field = (name: string) => `<input type="hidden" name="${name}" value="${attribute(url.searchParams.get(name) ?? "")}">`;
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${page.title} · PulseGate</title><link rel="stylesheet" href="/styles.css"></head>
<body><main class="beta-link"><h1>${page.title}</h1><p>${page.text}</p>
<form method="post" action="/api/beta/${action}">${field("id")}${field("t")}<button type="submit">${page.button}</button></form>
</main></body></html>`;
  return new Response(body, {
    headers: {
      ...headers,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
    },
  });
}

async function followLink(request: Request, url: URL, env: Env, action: "confirm" | "leave", seats: number) {
  const form = await request.formData().catch(() => null);
  const value = (name: string) => {
    const field = form?.get(name);
    return typeof field === "string" && field ? field : null;
  };
  const id = value("id");
  const token = value("t");
  const redirect = (result: string) => new Response(null, {
    status: 303, headers: { ...headers, Location: new URL("/beta?" + result, url).href },
  });
  const failure = action === "confirm" ? "confirmed=0" : "left=0";
  if (!id || !token) return redirect(failure);
  const column = action + "_token_hash";
  const db = env.BETA_DB;
  const row = await db.prepare(`SELECT ${column} AS digest FROM beta_signups WHERE id = ? AND left_at IS NULL`)
    .bind(id).first<{ digest: string }>();
  // Use Web Crypto's constant-time verification even for unknown IDs.
  const digest = row?.digest ?? "0".repeat(64);
  const signature = Uint8Array.from(digest.match(/../g)!, byte => parseInt(byte, 16));
  const valid = await crypto.subtle.verify("HMAC", await signingKey(env.BETA_HASH_KEY), signature, encoder.encode(token));
  if (!valid || !row) return redirect(failure);

  // Guard against token rotation or departure between verification and the write.
  const now = Date.now();
  if (action === "leave") {
    const result = await db.prepare(`
      UPDATE beta_signups SET left_at = ?, email = NULL, src = NULL, id = NULL, mail_sent_at = NULL,
        confirm_token_hash = NULL, leave_token_hash = NULL, mail_error_at = NULL, mail_attempt_at = NULL
      WHERE id = ? AND leave_token_hash = ? AND left_at IS NULL
    `).bind(now, id, digest).run();
    return redirect("left=" + Number(result.meta.changes === 1));
  }
  const own = "(SELECT position FROM beta_signups WHERE id = ?)";
  const [confirmed, rank, held] = await db.batch([
    db.prepare(`
      UPDATE beta_signups SET confirmed_at = COALESCE(confirmed_at, ?)
      WHERE id = ? AND confirm_token_hash = ? AND left_at IS NULL
        AND (confirmed_at IS NOT NULL OR mail_sent_at >= ?)
      RETURNING position
    `).bind(now, id, digest, now - 2 * day),
    // The seat follows the confirmed order; the place is the same held-place rank the signup response showed.
    db.prepare(`${activeCount} AND position <= ${own}`).bind(id),
    db.prepare(`${occupied} AND position <= ${own}`).bind(now - 2 * day, id),
  ]);
  if (!confirmed.results.length) return redirect(failure);
  const n = (rank.results[0] as { "COUNT(*)": number })["COUNT(*)"];
  const place = (held.results[0] as { "COUNT(*)": number })["COUNT(*)"];
  return redirect(`confirmed=1&seat=${Number(n <= seats)}&place=${place}`);
}

export default {
  async scheduled(_event: unknown, env: Env) {
    const now = Date.now();
    const db = env.BETA_DB;
    await db.batch([
      expiredSignups(db, now),
      db.prepare("DELETE FROM beta_interest WHERE created_at <= ?").bind(now - 90 * day),
      db.prepare("DELETE FROM beta_rate_events WHERE created_at <= ?").bind(now - hour),
      db.prepare("DELETE FROM beta_mail_log WHERE sent_at < ?").bind(now - 8 * day),
    ]);
  },
  async fetch(request: Request, env: Env) {
    if (!env.BETA_HASH_KEY) return json({ error: "unavailable" }, 503);
    const url = new URL(request.url);
    const seats = Number(env.BETA_SEATS ?? 200);
    const reserves = Number(env.BETA_RESERVES ?? 50);
    const domainDaily = Number(env.BETA_DOMAIN_DAILY ?? 30);
    const hourly = Number(env.BETA_MAIL_HOURLY ?? 100);
    const daily = Number(env.BETA_MAIL_DAILY ?? 500);
    const domainHourly = Number(env.BETA_MAIL_DOMAIN_HOURLY ?? 10);
    if (![seats, reserves, seats + reserves, hourly, daily, domainHourly, domainDaily].every(n => Number.isSafeInteger(n) && n > 0)) return json({ error: "unavailable" }, 503);
    switch (request.method + " " + url.pathname) {
      case "GET /api/beta/stats": {
        const taken = (await env.BETA_DB.prepare(occupied).bind(Date.now() - 2 * day).first<number>("COUNT(*)"))!;
        return json({ ...availability({ seats, reserves }, taken), taken: Math.min(taken, seats), challenge: challenge(env) });
      }
      case "POST /api/beta/signup": return signup(request, env, { seats, reserves }, { hourly, daily, domainHourly, domainDaily });
      case "GET /api/beta/leave": return linkPage(url, "leave");
      case "GET /api/beta/confirm": return linkPage(url, "confirm");
      case "POST /api/beta/leave": return followLink(request, url, env, "leave", seats);
      case "POST /api/beta/confirm": return followLink(request, url, env, "confirm", seats);
      default: return json({ error: "not_found" }, 404);
    }
  },
};
