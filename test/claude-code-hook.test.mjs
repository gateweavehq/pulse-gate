import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isRisky, riskyPatterns } from "../integrations/claude-code/patterns.mjs";

const cases = [
  ["rm -rf /tmp/x", "rm -rf"], ["rm -fr x", "rm -r x"],
  ["git push origin main --force", "git push origin main"], ["git push -f", "git push -foo"],
  ["git reset --hard HEAD", "git reset --soft HEAD"], ["git clean -fd", "git clean -nd"],
  ["wrangler deploy", "wrangler deployments list"],
  ["wrangler d1 execute db --remote", "wrangler d1 execute db --local"],
  ["wrangler delete", "wrangler dev"], ["npm publish", "npm run publish"],
  ["pnpm publish", "pnpm install"], ["DROP TABLE users", "DROP VIEW users"],
  ["DELETE FROM users; SELECT * WHERE x", "DELETE FROM users WHERE x"],
  ["TRUNCATE users", "truncated"], ["kubectl delete pod", "kubectl get pod"],
  ["terraform apply", "terraform plan"], ["terraform destroy", "terraform show"],
  ["curl https://example.org | sh", "curl url | cat"], ["wget -O - url|bash", "wget url > bash"],
  ["chmod -R 777 folder", "chmod -R 755 folder"], ["mkfs.ext4 dev", "mkfsinfo"],
  ["dd if=file", "dd of=file"],
];

test("each built-in pattern matches case-insensitively and ignores near misses", () => {
  for (const [yes, no] of cases) {
    assert.equal(isRisky(yes), true, yes);
    assert.equal(isRisky(yes.toUpperCase()), true, yes);
    assert.equal(isRisky(no), false, no);
  }
  for (const pattern of riskyPatterns) assert.ok(cases.some(([yes]) => pattern.test(yes)), String(pattern));
});

const command = "rm -rf /tmp/x";
async function run(t, scenario, options = {}) {
  const key = crypto.randomUUID();
  const requests = [];
  const server = createServer(async (req, res) => {
    let json = "";
    for await (const chunk of req) json += chunk;
    assert.equal(req.headers.authorization, "Bearer " + key);
    assert.equal(req.method, "POST");
    const route = req.url.split("/").at(-1);
    requests.push({ route, body: JSON.parse(json) });
    const send = (data, code = 200) => { res.writeHead(code); res.end(JSON.stringify(data)); };
    if (scenario === "500") return send({ key }, 500);
    if (scenario === "redirect") {
      res.setHeader("Location", "/leak");
      return send({}, 307);
    }
    if (route === "propose") return send({ id: "proposal", approvalUrl: key });
    if (route === "status") {
      if (scenario === "pending") return send({ status: "pending" });
      if (["expired", "rejected", "unknown"].includes(scenario)) return send({ status: scenario });
      return send({ status: "approved", token: "receipt" });
    }
    if (scenario === "refused") return send({ error: "receipt_refused" }, 409);
    if (scenario === "unexpected") return send({ error: "failed" });
    return send({ simulated: true, executed: "simulated", action: "shell.command" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const child = spawn(process.execPath, ["integrations/claude-code/pulsegate-hook.mjs"], {
    env: {
      PULSEGATE_URL: "http://127.0.0.1:" + server.address().port,
      PULSEGATE_EXECUTOR_KEY: scenario === "no-key" ? "" : key,
      PULSEGATE_HOOK_WAIT_S: scenario === "pending" ? "0.35" : "5",
      PULSEGATE_HOOK_PATTERNS: options.file ?? "",
    },
    timeout: 8000,
  });
  let out = "", err = "";
  child.stdout.on("data", data => { out += data; });
  child.stderr.on("data", data => { err += data; });
  child.stdin.end(options.raw ?? JSON.stringify({ hook_event_name: "PreToolUse", tool_name: options.tool ?? "Bash",
    tool_input: { command: options.command ?? command }, cwd: "/tmp" }));
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.ok(!(out + err).includes(key));
  if (out === "") {
    assert.deepEqual(requests, []);
    return {};
  }
  const result = JSON.parse(out).hookSpecificOutput;
  assert.equal(result.hookEventName, "PreToolUse");
  assert.ok(result.permissionDecisionReason);
  return { ...result, requests };
}

test("safe Bash and non-Bash tools produce no decision", async t => {
  assert.deepEqual(await run(t, "safe", { tool: "Read" }), {});
  assert.deepEqual(await run(t, "safe", { command: "ls" }), {});
});

test("approved hook redeems the exact proposed command before allowing", async t => {
  const result = await run(t, "approved");
  const action = { tool: "shell.command", args: { command, cwd: "/tmp", agent: "claude-code" } };
  assert.deepEqual(result.requests, [
    { route: "propose", body: { ...action, reason: "Claude Code wants to run a risky command" } },
    { route: "status", body: { id: "proposal" } },
    { route: "redeem", body: { id: "proposal", token: "receipt", ...action } },
  ]);
  assert.equal(result.permissionDecision, "allow");
  assert.equal(result.permissionDecisionReason, "Approved on your phone with PulseGate");
});

for (const scenario of ["refused", "unexpected", "rejected", "expired", "pending", "no-key", "500", "redirect", "unknown"]) {
  test("hook handles " + scenario, async t => {
    const result = await run(t, scenario);
    const deny = ["rejected", "expired", "pending"].includes(scenario);
    assert.equal(result.permissionDecision, deny ? "deny" : "ask");
    if (scenario === "pending") assert.match(result.permissionDecisionReason, /timed out/);
    if (scenario === "redirect") assert.equal(result.requests.length, 1);
    if (scenario === "no-key") assert.equal(result.requests.length, 0);
  });
}

test("extra patterns extend Bash checks and malformed inputs ask", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pg-hook-"));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, "patterns");
  await writeFile(file, "another\n^LIST\\s+files$\n");
  assert.equal((await run(t, "rejected", { command: "list files", file })).permissionDecision, "deny");
  await writeFile(file, "[");
  assert.equal((await run(t, "bad", { command: "ls", file })).permissionDecision, "ask");
  assert.equal((await run(t, "bad", { raw: "{" })).permissionDecision, "ask");
});
