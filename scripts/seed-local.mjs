import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { keyHash } from "../shared/agent-key.mjs";
import { actionHash } from "../shared/action.mjs";
import { describeAction, needsLiveCheck, maxPayment } from "../worker/actions.mts";
import { commandInvocation } from "./link-companion.mjs";

const day = 86400000;
export async function sample(now = Date.now()) {
  let seed = 55;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const agents = ["Billing assistant", "Deploy bot", "Support agent", "Data cleanup job"].map((name, i) => ({
    id: "seed-agent-" + i,
    name,
  }));
  const rules = [
    ["payments.send", 5000, 10000, 8500, "Payments"],
    ["payments.refund", 3000, 15000, 420, "Refunds"],
    ["email.send", null, 0, 0, "Single-recipient emails"],
    ["email.send", null, 20, 1, "Single-recipient emails", agents[2].id],
  ].map(([action, maxAmountMinor, dailyLimitMinor, used, label, agentId], i) => ({
    id: "seed-rule-" + i,
    action,
    label,
    maxAmountMinor,
    dailyLimitMinor,
    agentId,
    valid: !!dailyLimitMinor,
    problem: dailyLimitMinor ? undefined : "Set a daily limit of 1 to 50 emails",
    ...(i < 2 ? { usedMinor: used } : { usedCount: used }),
  }));
  const send = (amountMinor, recipient = "accounts@example.com") => [
    "payments.send",
    { currency: "EUR", amountMinor, recipient },
    0,
    "Pay the monthly hosting invoice.",
  ];
  const deploy = ["deploy.production", { service: "checkout", version: "v2.8.4" }, 1, "Publish the checkout fix."];
  const refund = (amountMinor) => [
    "payments.refund",
    { currency: "EUR", amountMinor, chargeId: "ch_order2048" },
    2,
    "Return a duplicate charge.",
  ];
  const email = (recipientsCount) => [
    "email.send",
    { to: "team@example.org", subject: "Delivery schedule", recipientsCount },
    2,
    "Share the new delivery dates.",
  ];
  const catalog = [
    send(490000),
    refund(2490),
    ["data.delete", { resource: "orders", count: 1240, environment: "production" }, 3, "Remove old orders."],
    deploy,
    ["access.grant", { user: "editor@example.org", role: "editor" }, 2, "Give the editor access."],
    email(1),
    email(85),
    ["shell.command", { command: "pwd", cwd: "/reports", agent: "claude-code" }, 3, "Check the working folder."],
  ];
  async function request([tool, args, index, reason], n, status, age, rule) {
    const id = "seed-request-" + String(n).padStart(3, "0");
    const view = describeAction(tool, args);
    const requirePresence = needsLiveCheck(tool, args, view.risk, false);
    const createdAt = now - age,
      expiresAt = createdAt + 300000;
    const decidedAt = status === "pending" ? null : status === "expired" ? expiresAt : createdAt + (rule ? 0 : 30000);
    const usedAt = status === "redeemed" ? decidedAt + 12000 : null;
    const hash = await actionHash(tool, args);
    const record = ["approved", "redeemed"].includes(status)
      ? { id: "seed-" + String(n).padStart(3, "0"), issuedAt: decidedAt, expiresAt: decidedAt + 120000, used: !!usedAt }
      : null;
    return {
      ...view,
      id,
      tool,
      args,
      hash,
      reason,
      status,
      maxPayment,
      agentName: agents[index].name,
      agentId: agents[index].id,
      createdAt,
      decidedAt,
      expiresAt,
      usedAt,
      requirePresence,
      presenceCompleted: requirePresence && !!record,
      record,
      receiptExpiresAt: record?.expiresAt,
      actionFingerprint: hash.slice(0, 12),
      rule,
      decidedBy: rule ? "Automatic: " + rule.label + " rule" : record ? "you" : status,
    };
  }
  const pending = await Promise.all(
    [send(1840, "studio@example.org"), send(490000), deploy].map((item, i) =>
      request(item, 90 + i, "pending", 30000 + i * 41000),
    ),
  );
  pending[0].firstPayment = true;
  const history = [];
  for (let i = 0; i < 45; i++) {
    const early = [catalog[0], catalog[4], catalog[2], send(4500), send(4000), refund(420), email(1)];
    const item = early[i] ?? catalog[i % catalog.length];
    const status = ["redeemed", "rejected", "expired", "approved", "redeemed", "approved", "redeemed"][i % 7];
    const age = i < 7 ? (i + 1) * 1800000 : Math.floor(day * (1 + ((i - 7 + random()) * 13) / 38));
    history.push(await request(item, i, status, age, [null, null, null, rules[0], rules[0], rules[1], rules[3]][i]));
  }
  const sessions = [
    { id: "current", label: "Safari on iPhone", current: true, createdAt: now - 600000, lastSeenAt: now },
    { id: "seed-browser", label: "Chrome on Windows", current: false, createdAt: now - 3600000, lastSeenAt: now - 900000 },
  ].map(session => ({ ...session, expiresAt: session.createdAt + day / 2 }));
  const passkeys = [
    { id: "primary", label: null, createdAt: now - 30 * day, lastUsedAt: now - 600000 },
    { id: "seed-passkey", label: "Security key", createdAt: now - 10 * day, lastUsedAt: now - day },
  ];
  const companions = [{ agentId: "seed-companion", name: "companion" }];
  return { agents, rules, pending, history, sessions, passkeys, companions };
}

export function seedSql(data, now) {
  const owner = "(SELECT id FROM staging_approvers WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 1)";
  const value = (x) =>
    x === owner ? owner : x == null ? "NULL" : typeof x === "number" ? x : "'" + String(x).replaceAll("'", "''") + "'";
  // Only remove ids generated by this fixture. A local tester may have other sample data.
  const statements = [];
  const approved = data.history.filter((row) => row.record);
  for (const [table, key, ids] of [
    ["staging_proposals", "id", [...data.history, ...data.pending].map((row) => row.id)],
    ["approval_receipts", "jti", approved.map((row) => row.record.id + "-sample")],
    ["challenges", "id", approved.map((row) => "seed-check-" + row.id)],
    ["staging_policy_rules", "id", data.rules.map((row) => row.id)],
    ["approval_passkeys", "id", [data.passkeys[1].id]],
    ["staging_companions", "agent_id", [data.companions[0].agentId]],
    ["staging_agents", "id", [...data.agents.map((row) => row.id), data.companions[0].agentId]],
  ]) {
    statements.push(`DELETE FROM ${table} WHERE ${key} GLOB 'seed-*' AND ${key} IN (${ids.map(value).join(",")})`);
  }
  function insert(table, columns, ...values) {
    statements.push(`INSERT INTO ${table} (${columns}) VALUES (${values.map(value).join(",")})`);
  }
  for (const a of data.agents)
    insert("staging_agents", "id,name,key_hash,created_at", a.id, a.name, a.id, now - 15 * day);
  // The enrolled browser and its passkey supply the first row in each group.
  const browser = data.sessions[1], spare = data.passkeys[1], companion = data.companions[0];
  const tokenHash = keyHash(browser.id);
  statements.push(`DELETE FROM staging_sessions WHERE token_hash = ${value(tokenHash)}`);
  insert("staging_sessions", "token_hash,approver_id,created_at,expires_at,last_seen_at,user_agent_label,passkey_id",
    tokenHash, owner, browser.createdAt, browser.expiresAt, browser.lastSeenAt, browser.label, spare.id);
  insert("approval_passkeys", "id,user_handle,public_key,counter,approver_id,created_at,last_used_at,label",
    spare.id, owner, "sample", 0, owner, spare.createdAt, spare.lastUsedAt, spare.label);
  statements.push(`INSERT INTO staging_agents (id,name,key_hash,created_at)
    SELECT ${value(companion.agentId)}, 'companion', ${value(companion.agentId)}, ${now}
    WHERE NOT EXISTS (SELECT 1 FROM staging_companions c JOIN staging_agents a ON a.id = c.agent_id
      WHERE c.approver_id = ${owner} AND a.revoked_at IS NULL)`);
  statements.push(`INSERT INTO staging_companions (agent_id,approver_id)
    SELECT id, ${owner} FROM staging_agents WHERE id = ${value(companion.agentId)}`);
  for (const r of data.rules)
    insert(
      "staging_policy_rules",
      "id,approver_id,action,max_amount_minor,daily_limit_minor,agent_id,created_at",
      r.id,
      owner,
      r.action,
      r.maxAmountMinor,
      r.dailyLimitMinor,
      r.agentId,
      now - 15 * day,
    );
  for (const p of [...data.history, ...data.pending]) {
    const challenge = p.record ? "seed-check-" + p.id : null;
    if (p.record) {
      insert(
        "challenges",
        "id,action_hash,summary,nonce,prompt,status,created_at,expires_at",
        challenge,
        p.hash,
        p.summary,
        p.id,
        "Local sample",
        "approved",
        p.createdAt,
        p.expiresAt,
      );
      insert(
        "approval_receipts",
        "jti,challenge_id,audience,action_hash,issued_at,expires_at,consumed_at,approver_id",
        p.record.id + "-sample",
        challenge,
        "local",
        p.hash,
        p.decidedAt,
        p.record.expiresAt,
        p.usedAt,
        owner,
      );
    }
    insert(
      "staging_proposals",
      "id,tool,args_json,action_hash,summary,status,challenge_id,created_at,expires_at,agent_id,reason,decided_by,decided_at,require_presence,owner_approver_id",
      p.id,
      p.tool,
      JSON.stringify(p.args),
      p.hash,
      p.summary,
      p.status,
      challenge,
      p.createdAt,
      p.expiresAt,
      p.agentId,
      p.reason,
      p.rule ? "policy:" + p.rule.id : p.record ? "passkey" : p.status === "rejected" ? "rejected" : null,
      p.decidedAt,
      Number(p.requirePresence),
      owner,
    );
  }
  return statements.join(";\n") + ";";
}

export function checkLocal(args, origin) {
  if (args.length || origin !== "http://localhost:8787")
    throw Error("Local only. Use the local demo settings and no arguments.");
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.npm_config_remote) throw Error("Local only. Remote targets are disabled.");
  checkLocal(process.argv.slice(2), process.env.STAGING_ORIGIN ?? "http://localhost:8787");
  checkLocal([], parseEnv(readFileSync("staging/.dev.vars", "utf8")).STAGING_ORIGIN);
  const now = Date.now(),
    data = await sample(now);
  const dir = mkdtempSync(join(tmpdir(), "pg-seed-"));
  try {
    const file = join(dir, "seed.sql");
    writeFileSync(file, seedSql(data, now));
    const { command, args, shell } = commandInvocation(
      "npx",
      [
        "--yes",
        "wrangler@4.150.0",
        "d1",
        "execute",
        "DB",
        "--local",
        "--config",
        "staging/wrangler.local.jsonc",
        "--file",
        file,
      ],
      process.platform,
    );
    execFileSync(command, args, { shell, stdio: "ignore" });
    console.log(
      Object.entries(data)
        .map(([key, rows]) => key + " " + rows.length)
        .join(", "),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
