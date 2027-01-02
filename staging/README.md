# Staging passkey test

The staging Worker supports six agent-proposed actions and a fixed practice payment on a dedicated
staging D1 database. The main Worker continues to reject approval API
requests. The staging browser uses native WebAuthn and retains the approval
token only in page memory. The browser remembers the registered credential
ID so revisiting staging can reuse the same passkey.

## What the approver sees

Tap the notification to open the waiting request, or choose one from the inbox when several are waiting. The card names the agent and shows the action, risk, facts, consequence, reason and time left. Reject ends the request. Approving with a passkey gives the agent one opportunity to run it. The built-in payment is labelled “Practice request (not from an agent)”.

## Try it

Set `PULSEGATE_EXECUTOR_KEY` to your staging executor key. From the repo root, run any one of these with Node. Each example prints its proposal ID, polls for up to five minutes, and shows the first redemption and the refusal when it presents the same receipt again. Set `PULSEGATE_MCP_URL` to use a different staging host.

```sh
node examples/payment.mjs
node examples/refund.mjs
node examples/newsletter.mjs
node examples/delete-production-data.mjs
node examples/deploy.mjs
node examples/grant-admin.mjs
```

To let a model drive the flow, use `bun run agent:llm --scenario deploy`. Scenario names match the example filenames without the extension. The default is `payment`.

## Connect your agent

With the executor key exported, register the staging server in Claude Code and check its tools with `/mcp`.

```sh
claude mcp add --transport http pulsegate https://pulse-staging.gateweave.com/mcp --header "Authorization: Bearer $PULSEGATE_EXECUTOR_KEY"
```

For Claude Desktop's local server configuration, use the HTTP bridge below in `claude_desktop_config.json`. The bridge reads the header variable from its environment. Launch Desktop with `PULSEGATE_EXECUTOR_KEY` available to its child processes and `npx` on its path.

```json
{
  "mcpServers": {
    "pulsegate": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://pulse-staging.gateweave.com/mcp", "--header", "Authorization:Bearer ${PULSEGATE_EXECUTOR_KEY}"]
    }
  }
}
```

Use `request_human_approval` to propose, `get_approval_status` to claim the receipt, and `redeem_approved_action` to present it once.

## Stripe sandbox (optional)

Set the staging Worker secret `STRIPE_SANDBOX_KEY` to a test key starting with `rk_test_` or `sk_test_` with permission to create PaymentIntents. After an approved payment is redeemed, the Stripe test dashboard shows a confirmed test payment with the recipient in its description and the proposal and agent IDs in metadata. Other prefixes fall back to simulation. A Stripe failure returns `stripeError` and consumes the receipt.

## Local validation

Create `staging/.dev.vars` with `STAGING_ENABLED=true`, `STAGING_ORIGIN=http://localhost:8787`,
a random `STAGING_AGENT_KEY` of at least 32 characters for the legacy agent, and
`STAGING_SIGNING_JWK` containing a local Ed25519 private JWK. Keep all secrets
out of Git. The supplied config uses a synthetic database ID for local use.

Run the migrations and start the Worker from the repository root:

```sh
wrangler d1 migrations apply pulse-staging-local --local --config staging/wrangler.local.jsonc
wrangler dev --local --config staging/wrangler.local.jsonc
```

Open a local invite link as described below. Register a passkey, review the test
action, approve it with that passkey and run the test action. Create another
proposal and reject it to verify the refusal path.

For hosted testing, use a dedicated staging D1 binding and managed secrets.
Use the exact HTTPS origin the tester opens. WebAuthn credentials in the
local test belong to localhost. Serve the staging assets and API under the
same origin. The
session cookie lasts up to 12 hours. Each approval requires a fresh assertion from a passkey belonging to the signed-in approver.

## Verify a receipt offline

Save the receipt token in a file. Download the public key set from the trusted staging host before going offline.

```sh
curl -fsS https://pulse-staging.gateweave.com/.well-known/jwks.json -o staging-jwks.json
node scripts/verify-receipt.mjs receipt.jwt --jwks staging-jwks.json --action-hash "$digest"
```

Supply the expected SHA-256 action digest to check the signed `act` claim. Omit
`--action-hash` to skip the comparison (`actionHashMatched` is then `null`).
Without `--jwks`, the verifier fetches the hosted key set. For another staging
instance, pass its trusted HTTPS JWKS URL or a local key set file with `--jwks`
and its exact origin with `--issuer`.
The verifier checks the signature and claims and requires the protected header
to specify `alg: "Ed25519"` and `typ: "pulsegate-approval+jwt"`. Whether a receipt was already
consumed is server state and can only be determined by the server.

## Approver accounts

Apply migration 0008 after 0007 and before deploying the staging Worker and page. Existing passkeys sharing a user handle belong to one account named “existing approver”. On a browser that previously registered a passkey, “Use the remembered passkey” also supports credentials that require their ID to be supplied.

For each new approver, generate an invite and apply the printed INSERT to the staging database. For example, with a private directory and your hosted configuration:

```sh
node scripts/approver-invite.mjs "Approver name" --out "$key_dir/approver.invite" > "$key_dir/approver-invite.sql"
wrangler d1 execute "$database" --remote --config "$config" --file "$key_dir/approver-invite.sql"
```

For local testing, use the local database and Wrangler configuration above with `--local`. Deliver the file contents privately to the approver in the fragment of `/#invite=<code>` on the staging origin. The invite expires after 24 hours and admits one enrollment. Returning approvers use “Sign in with passkey”.

Removing a passkey signs out the browsers that signed in with it. Browsers that signed in before migration 0017 stay signed in until their session ends.

After verifying account sign-in, remove `STAGING_ACCESS_KEY` from local configuration and delete the hosted secret with `wrangler secret delete STAGING_ACCESS_KEY --config "$config"`. Account sign-in needs no replacement secret. To revoke access, set `staging_approvers.revoked_at` for the account or `staging_sessions.revoked_at` for an individual session to the current Unix time in milliseconds.

## Agent handoff

Apply all migrations through `0021_connectivity_pings.sql` before publishing
the staging Worker and assets. Requests pending when 0012 is applied stay
passkey-only until they expire (at most 5 minutes). Wait 5 minutes before
demonstrating enforcement, then create a fresh request.

Give each executor its own agent key. The linked device key must be active
and named exactly `companion`. See **Hosted deploy** below.
Enroll the approver first. With Wrangler authenticated to the staging account,
check the current link and then apply the change to the remote DB binding.

```sh
node scripts/link-companion.mjs --config "$config" --agent companion --approver "Approver name" --dry-run
node scripts/link-companion.mjs --config "$config" --agent companion --approver "Approver name"
```

Every proposal belongs to one approver: the approver linked to the proposing
agent. Pushes, the inbox, History, the queue socket and every decision reach
that approver only. An agent with no active link, including the shared legacy
key, gets `409 no_approver` and nothing is stored or sent. Link each executor
to its approver before it proposes:

```sh
node scripts/link-companion.mjs --config "$config" --agent executor --approver "Approver name" --any-agent
```

Migration `0022_proposal_owner.sql` records the owner on every proposal. It
backfills existing rows and expires pending rows that have no owner.

Names are case-insensitive. If several active devices are named companion,
use the device's agent ID for `--agent`. The command refuses missing or ambiguous
matches. It replaces an existing link and reads it back to verify the change.
To unlink a revoked device, run the following SQL with its agent ID.

```sql
DELETE FROM staging_companions WHERE agent_id = '<companion-agent-id>';
```

Each check and re-check asks for consent before requesting a nonce or opening
the camera to measure a live presence signal. Cancel leaves the request pending.
The shared legacy key cannot attest. Use real measurement and sign into that
account in the browser. Add `"requirePresence":true` beside `"tool"` in the
example below to test this with a small payment.

The browser reads session status and the public VAPID key with GET. Browser API writes use POST with JSON and the exact staging Origin.

The following shell example uses curl and jq. Keep the same local action
through proposal and redemption. A proposal waits up to five minutes and the
receipt lasts up to two minutes after issuance.

```sh
origin='https://<staging-host>'
agent_key=$(cat "$HOME/.config/pulsegate/executor.key")
agent() {
  curl --silent --show-error --fail-with-body "$origin/api/agent/$1" \
    -H "Authorization: Bearer $agent_key" -H 'Content-Type: application/json' \
    --data-binary @-
}
action='{"tool":"payments.send","args":{"amountMinor":1234,"recipient":"vendor@gateweave.com","currency":"EUR"}}'
proposal=$(printf '%s' "$action" | agent propose)
printf '%s' "$proposal" | jq '{summary,approvalUrl}'
id=$(printf '%s' "$proposal" | jq -r .id)
printf '{}' | agent pending | jq
```

Run the live check in the companion, scan the QR or open the approval on this
computer, then review and approve with a registered passkey. The browser
also supports rejection. In the same shell, claim the receipt and redeem it
against the original payment.

```sh
state=$(jq -n --arg id "$id" '{id:$id}' | agent status)
printf '%s' "$state" | jq '{status,expiresAt}'
# Repeat the status call while pending. Keep the first approved response.
if printf '%s' "$state" | jq -e '.token | type == "string"' >/dev/null; then
  printf '%s' "$state" | jq --arg id "$id" --argjson action "$action" \
    '$action + {id:$id,token:.token}' | agent redeem
fi
unset state agent_key
```

The companion sends `observeOnly: true` on status requests. This leaves the
one-time claim for the executor. Dismiss hides a request in the current
companion session. The approval page performs server-side rejection.

Issuance commits the receipt and advances the challenge before signing.
Publishing the signed token to the proposal requires a subsequent guarded
write. A crash between those steps can leave the proposal pending until
expiry. Its approved challenge prevents replacement, and the undelivered
receipt cannot authorize another action. Submit a fresh proposal in that
case, or if the executor loses the first token response. Rejection and
redemption update the linked proposal in the same database statement via
migration 0005 triggers.

### Hosted deploy

Deploy the Worker and companion together. The three-step result format includes sides, cue delays and reaction times. Mixed versions refuse live checks. Apply migration 0014 and include the following top-level trigger in the hosted Wrangler config so cleanup runs even when no new checks start.

```jsonc
"triggers": { "crons": ["* * * * *"] }
```

Include the same top-level `ratelimits` block as the local config. Enrollment and sign-in share a limit of 20 requests per IP per 60 seconds at each Cloudflare location. Reserve namespace ID `4101` for this limiter in the account.

```jsonc
"ratelimits": [
  { "name": "CEREMONY_LIMITER", "namespace_id": "4101", "simple": { "limit": 20, "period": 60 } }
]
```

Add the binding and append the SQLite migration in the external hosted Wrangler config. Preserve earlier migration entries. Include `/.well-known/jwks.json` and the socket and MCP routes in the existing Worker-first asset routes.

```jsonc
"durable_objects": { "bindings": [{ "name": "ApprovalLive", "class_name": "ApprovalLive" }, { "name": "Approver", "class_name": "Approver" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["ApprovalLive"] }, { "tag": "v2", "new_sqlite_classes": ["Approver"] }],
"assets": {
  "directory": "<path-to-repo>/site-staging",
  "run_worker_first": ["/.well-known/jwks.json", "/api/*", "/agents/*", "/mcp", "/staging/api/*", "/staging/agents/*", "/staging/mcp", "/staging/", "/staging/index.html"]
}
```

Build with `bun run build:site`. Deploy `site-staging/` on the staging host and `site/` on the marketing host.
Migration aliases (remove after clients move) serve the old API, agent sockets and MCP directly. The two legacy page routes redirect to `/`. Keep `/staging/sw.js` available for installed phones to retire the old service worker. Each alias request logs `{"event":"staging_legacy_path","kind":"api|agents|mcp"}` to Workers Logs. The config turns on `observability` with `invocation_logs: false`, which turns off the automatic per-request records that carry request URLs, headers and client IPs. Console lines and uncaught exceptions are still kept, so never log request data, keys or ids. Use the same setting in the hosted config. Remove the aliases once that event stays at zero for a week, counted from the first day the hosted Worker is confirmed to collect it.

Set the hosted config's `STAGING_ENABLED` to `"true"` and `STAGING_ORIGIN` to the exact HTTPS origin. Keep the Ed25519 `STAGING_SIGNING_JWK` configured. The optional `STAGING_ACCESS_KEY` enables bearer access during the transition. The existing `STAGING_AGENT_KEY` stays active as agent ID `legacy` during the migration. Proposals created before migration 0007 have a NULL owner and belong to `legacy`.

Run these commands from the repo root in a shell with access to the staging account. Substitute the external hosted config path and its D1 database name. The script creates a new mode-600 file and emits the INSERT containing the key hash. Use a fresh filename and name for each additional executor.

```sh
set -e
config='/path/to/hosted/wrangler.jsonc'
database='<hosted-staging-d1-name>'
key_dir="$HOME/.config/pulsegate"
install -d -m 700 "$key_dir"
wrangler d1 migrations apply "$database" --remote --config "$config"
companion_sql=$(node scripts/agent-key.mjs companion --out "$key_dir/companion.key")
wrangler d1 execute "$database" --remote --config "$config" --command "$companion_sql"
agent_sql=$(node scripts/agent-key.mjs executor --out "$key_dir/executor.key")
wrangler d1 execute "$database" --remote --config "$config" --command "$agent_sql"
wrangler deploy --config "$config"
```

To revoke a D1-backed agent, run `node scripts/agent-key.mjs --revoke <agent-id>` and apply its output to the staging database with the same operator credentials. New requests are refused after the update. Each live object checks its connected recipients before broadcasting and closes revoked or untagged sockets at that point.

The migration command must apply through `0021_connectivity_pings.sql` before deploying. Launch the companion with `PULSEGATE_AGENT_KEY` set from its companion file. The legacy key and active keys named exactly `companion` have the approver role. They can open the shared queue, list all pending proposals, and observe any proposal through its live socket or an HTTP status request with `observeOnly: true`. Other agents can list and observe only their own proposals. Only the owner can claim or redeem a receipt over HTTP or MCP.

```sh
export PULSEGATE_STAGING_URL='https://<staging-host>'
PULSEGATE_AGENT_KEY="$(cat "$key_dir/companion.key")" bun run start
# In the executor shell with the same URL and key_dir
node demo-agent.mjs --staging --key-file "$key_dir/executor.key" --amount 12.34 --to vendor@gateweave.com
```

Configure an MCP client for Streamable HTTP at `https://pulse-staging.gateweave.com/mcp` with an `Authorization: Bearer <executor key>` header. The status tool claims an approved receipt once. Pass it straight to the executor.

For Claude Code, keep the key in an environment variable instead of the command line. Put a `.mcp.json` like this one in the project root. Claude Code expands `${PULSEGATE_EXECUTOR_KEY}` when it starts, so the key never lands in the file:

```json
{
  "mcpServers": {
    "pulsegate": {
      "type": "http",
      "url": "https://pulse-staging.gateweave.com/mcp",
      "headers": { "Authorization": "Bearer ${PULSEGATE_EXECUTOR_KEY}" }
    }
  }
}
```

Start Claude Code with the variable set from the executor key file and shell tracing off (no `set -x`), for example `PULSEGATE_EXECUTOR_KEY="$(cat "$key_dir/executor.key")" claude`. Use a name of its own rather than `PULSEGATE_AGENT_KEY`, which the companion reads with the approver key. On first start, Claude Code asks you to approve the project server. Approve it, then check the connection with `/mcp`: the server lists the three general approval tools and the two legacy payment tools.

The MCP Inspector CLI can also smoke-test the server without an agent. Use the same URL, `--transport http` and `--method tools/list`. Its `--header` takes the real `Authorization: Bearer <key>` value, which shows in the process list. Run it only on your own machine, and pass the key from the file in a command substitution, never typed out.

For optional push, set `STAGING_VAPID_PRIVATE_JWK` with `wrangler secret put STAGING_VAPID_PRIVATE_JWK --config "$config"`. Supply a JSON EC private JWK with `kty` equal to `EC`, `crv` equal to `P-256`, and base64url-encoded 32-byte `x`, `y` and `d` values. Keep this key stable across deploys. Omitting the secret disables push. iOS requires a Home Screen web app on 16.4 or later.

### Targeted test push (staging only)

A test proposal can go to one approver instead of everyone. It is off unless the staging deployment sets the variable `STAGING_TARGETED_TEST_PUSH` to `"1"` next to `STAGING_ENABLED="true"`. It is also refused when `STAGING_ORIGIN` is a production host, and MCP can't request it. Apply migration `0019_targeted_test_proposal.sql` first. Leave the variable out of shared configs and deploy again without it after the test.

An authenticated agent sends the usual `POST /api/agent/propose` body with `"approverId"` added. The Worker sends the push only if that active approver has exactly one push subscription and it is a `web.push.apple.com` endpoint. Anything else is refused, with nothing stored and nothing sent: `unknown_approver` (404), `no_push_destination`, `ambiguous_push_destination` or `non_apple_push_destination` (409). It never falls back to a broadcast. The push is attempted once, without retries, and the response includes `pushStatus`, the push service's HTTP status (or `null` if the request failed).

The proposal stays out of the shared queue, the approver listing and the latest-pending lookup. Its card, approval, rejection, expiry and history are available only to the target approver's session. Other accounts get 404. Approver-role agents can observe it only when they created it or are linked to the target approver.

### Connectivity ping (staging only)

The ping sends one neutral push to check that one approver's Android (FCM) registration is reachable. It is off unless the staging deployment sets the variable `STAGING_CONNECTIVITY_PING` to a fresh nonce of 16 to 64 URL-safe characters (for example `openssl rand -hex 16`) next to `STAGING_ENABLED="true"`. Any other value, `"1"` included, leaves it off. It is also refused when `STAGING_ORIGIN` is a production host. MCP cannot reach it, and the production Worker has no such route. `STAGING_TARGETED_TEST_PUSH` does not turn it on. Apply migrations `0020_push_sw_version.sql` and `0021_connectivity_pings.sql` first. Leave the variable out of shared configs and deploy again without it after the test.

An authenticated agent (the same agent key auth as the targeted test proposal) sends `POST /api/agent/connectivity-ping` with `{"approverId": "<id>"}`. The Worker sends the push only if that active approver has exactly one push subscription, it is an `fcm.googleapis.com` endpoint with payload keys, and its service worker reported the current version. Anything else is refused and nothing is sent: `invalid_approver` (400), `unknown_approver` (404), or 409 with `no_push_destination`, `ambiguous_push_destination`, `apple_push_destination`, `non_fcm_push_destination`, `no_payload_keys`, `stale_service_worker` or `already_sent`. It never falls back to a broadcast. The push is attempted once, without retries, and the response is `{"sent": true, "kind": "connectivity", "pushStatus": <status or null>}`. Nothing is queued, and the subscription is left as it is whatever the push service answers.

**Single use.** Each dispatch is recorded in `staging_connectivity_pings` with a SHA-256 hash of the approver ID, the flag nonce, the time and the push service's status (`failed` if the request failed). The slot is claimed atomically before the send. A second ping to the same approver with the same nonce within 24 hours gets `already_sent` (409) and nothing is sent. Deploying with a new nonce allows exactly one more. A refusal before the claim, such as `stale_service_worker`, does not use up the slot.

The payload is `{"v": 2, "kind": "connectivity"}`. It has no proposal, approval ID, link, amount or user data. The service worker shows "PulseGate connection test. No action needed.", sets no badge, and a tap focuses or opens the app root, never `#pending`.

**Worker version check.** An older service worker shows "A request is waiting for your approval" for any push, so the ping requires the new one. `staging/assets/sw.js` sets `swVersion` (now `v9`, also the cache name suffix) and answers a `{type: "SW_VERSION"}` message with it. When the worker activates, and on each app navigation until a report succeeds, it posts its push subscription with `swVersion` to `/api/push/subscribe`. Only a 2xx answer counts. When it is offline, signed out (401), hits a server error or has no subscription yet, the next app navigation tries again. The server stores the version only for a signed-in session (`staging_push_subscriptions.sw_version`). An anonymous refresh or another approver taking the endpoint clears it. `connectivitySwVersion` in `worker/connectivity.mts` must match `swVersion`, and a test checks that. Before dispatch, the owner opens the installed app once on the Android while signed in. If the update banner appears, they tap Reload so the new worker takes over and the app reloads. The ping itself is the check: it answers `stale_service_worker` and sends nothing until the new worker has reported. Bump both constants together with any later change to the worker.

## Tracing with Sentry

Set the Worker secret with the config for your staging Worker. Wrangler prompts for its value.

```sh
wrangler secret put SENTRY_DSN --config "$config"
```

In the agent shell, set `PULSEGATE_EXECUTOR_KEY` from the executor key file and `OPENROUTER_API_KEY` from your secret store. Set `SENTRY_DSN` to enable agent tracing. `PULSEGATE_MCP_URL` defaults to `https://pulse-staging.gateweave.com/mcp`. Set it to your staging endpoint if it differs. `PULSEGATE_AGENT_MODEL` defaults to `anthropic/claude-haiku-5.5`.

```sh
bun run agent:llm "Pay 12.34 EUR to vendor@gateweave.com"
```

Approve the proposal on the staging page while the agent polls. The agent prints each tool name and status, followed by the total input and output tokens. One status call keeps polling while the proposal is pending, at least three seconds apart and up to 20 polls (at least 57 seconds, longer when the server answers slowly), so the person has time to approve. A receipt from any poll is held by the agent. The agent allows eight model turns and up to five minutes for the payment loop.

In Sentry’s staging environment, open `invoke_agent pulsegate-payments` to see the model, token counts, tool names and durations. The agent sends trace headers to the configured MCP origin so each Worker tool call appears on the same trace. A successful CLI exit requires a confirmed simulated redemption, in addition to a normal model stop. Sentry excludes prompts, responses, tool arguments and results, receipts and keys. The agent holds each claimed receipt in memory for redemption and gives OpenRouter a placeholder.

When tracing is enabled the runner samples every agent run. A random conversation ID links the agent, model, tools and MCP calls. On the first successful claim, the Worker records `approval.wait_ms` from the saved request and decision times. This excludes polling delay. Filter `approval.method` by `passkey` or `rule` to distinguish human decisions from automatic approvals. The phone's separate browser request is outside the agent trace. The status tool captures the wait and its outcome. Successful claims provide the timing metric. Pending and unclaimed requests do not.

The default runner deletes a used receipt. A model asking to use it again gets `receipt_unavailable` locally. For the hosted staging demonstration only, set `PULSEGATE_DEMO_SECOND_REDEEM=1` for one invocation of `bun run agent:llm`. This asks for a human decision even if a rule matches. After the first confirmed simulated redemption the runner makes one additional call with the same receipt and expects `receipt_refused`. A second success, expiry or transport failure fails the demonstration. Leave the switch unset in normal configurations.

Graph `redeem.outcome` on MCP tool calls for `redeemed`, `refused` and `expired`. A refusal is still an SDK error.

The monitor exception is independently disabled on the Worker by default. Only for the coordinated staging demonstration, set the Worker variable `STAGING_ALLOW_DEMO_SECOND_REDEEM` to `"1"` on the temporary staging deployment and remove it immediately afterwards. Leave it out of shared configs. This variable never starts a replay or authorizes a redemption. With it enabled, only a marked MCP follow-up with the same signed, unexpired receipt already consumed for that proposal carries `pulsegate.demo_second_redeem=true`. With it unset, even a correctly marked replay still alerts.

To turn tracing off, unset `SENTRY_DSN` in the agent shell and remove the Worker secret with `wrangler secret delete SENTRY_DSN --config "$config"`.

See [Claude Code PreToolUse setup](../integrations/claude-code/README.md) to review risky shell commands on your phone.

## Optional browser check

Leave the supplied config unchanged. In a private staging config next to it, merge the following entries, preserving existing Durable Object bindings and migrations. Run the [deployment steps](../README.md#browser-live-check-optional-server-path) with a paid Workers account. The optional Worker entry exports the existing staging handler and the Container class. Build the shared steps before Wrangler packages the Docker context.

```jsonc
// "main": "../worker/container.mts",
// Staging only. Merge these settings into the existing vars.
// "vars": { "CLIP_RETENTION_MODE": "all", "CLIP_RETENTION_DAYS": "30" },
// "r2_buckets": [{ "binding": "CLIPS", "bucket_name": "pulse-gate-staging-clips" }],
// "build": { "command": "npm run build:site && npm run build:live" },
// "containers": [{
//   "class_name": "LiveCheck",
//   "image": "../live/Dockerfile",
//   "instance_type": "standard-3",
//   "max_instances": 1
// }],
// Append to durable_objects.bindings
// { "name": "LIVE_CHECK", "class_name": "LiveCheck" }
// Append to migrations with the next unused tag
// { "tag": "v3", "new_sqlite_classes": ["LiveCheck"] }
```

Use a private bucket and configure the [R2 lifecycle backstop](../README.md#browser-clip-retention) before enabling retention.

## Demo door

A demo site can let a visitor approve one simulated booking with a passkey on the visitor's own device. The door is off unless all three settings exist:

| Setting | Meaning |
| --- | --- |
| `DEMO_DOOR` | `on` opens it. Any other value closes it at once, also for requests already open. |
| `DEMO_DOOR_KEY` | Secret of at least 32 characters. Only the demo site's server holds it. |
| `DEMO_DOOR_AUDIENCE` | The receipt audience. Use a name no other executor has. |

Apply `0023_demo_door.sql` first. The site's server sends `POST` requests with `Authorization: Bearer <DEMO_DOOR_KEY>`:

| Call | Body | Answer |
| --- | --- | --- |
| `/api/demo/request` | `{ action: "book_stay", args, network }` | `{ id, url, expiresAt }`. Show `url` to the visitor as a link or QR code. |
| `/api/demo/status` | `{ id }` | `{ status }`: `pending`, `approved`, `declined`, `expired` or `collected`. The first `approved` answer also holds `receipt`. No later answer does. |
| `/api/demo/redeem` | `{ receipt, action, args }` | `{ redeemed: true }` once, otherwise status 409. |

`args` has exactly `room`, `arrival`, `departure`, `guests`, `guest_name` and `total_eur`. `network` is a keyed SHA-256 digest of the visitor's network, so no address reaches this service.

- A request and its receipt each last 120 seconds. One link gives one decision.
- 12 requests per network and hour, 400 per day (UTC), counted in D1.
- The receipt has the usual format, the demo audience and `demo: true`. The staging executor refuses it, and a demo passkey opens no staging session.
- No push, mail or message is sent, and no approver account is made.
- The cleaning job deletes requests, receipts and passkeys after 12 hours without use, at the latest after 24. It also runs when the door is closed.
- It shows that somebody with this device confirmed these exact details. It does not show who that is, and there is no live check.
