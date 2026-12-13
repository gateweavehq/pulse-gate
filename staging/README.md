# Staging passkey test

The staging Worker supports agent-proposed EUR payments and the fixed-action simulation on a dedicated
staging D1 database. The main Worker continues to reject approval API
requests. The staging browser uses native WebAuthn and retains the approval
token only in page memory. The browser remembers the registered credential
ID so revisiting staging can reuse the same passkey.

## Local validation

Create `staging/.dev.vars` with `STAGING_ENABLED=true`, `STAGING_ORIGIN=http://localhost:8787`,
independent random `STAGING_ACCESS_KEY` and `STAGING_AGENT_KEY` values of at least 32 characters each, and
`STAGING_SIGNING_JWK` containing a local Ed25519 private JWK. Keep all secrets
out of Git. The supplied config uses a synthetic database ID for local use.

Run the migrations and start the Worker from the repository root:

```sh
wrangler d1 migrations apply pulse-staging-local --local --config staging/wrangler.local.jsonc
wrangler dev --local --config staging/wrangler.local.jsonc
```

Open `http://localhost:8787/staging/`. Register a passkey, review the test
action, approve it with that passkey and run the test action. Create another
proposal and reject it to verify the refusal path.

For hosted testing, use a dedicated staging D1 binding and managed secrets.
Use the exact HTTPS origin the tester opens. WebAuthn credentials in the
local test belong to localhost. Serve the staging assets and API under the
same origin. The public demo assets can be served alongside them. The
staging access key is supplied only to authorized testers.

## Agent handoff

Apply all migrations through `0007_staging_agents.sql` before publishing
the staging Worker and assets. Give each executor its own agent key and use a
key named `companion` for the companion. See **Hosted deploy** below.
The browser uses the separate tester access key. The public VAPID key uses GET. Other API requests use POST with JSON. Browser requests must also supply the matching Origin.

The following shell example uses curl and jq. Keep the same local action
through proposal and redemption. A proposal waits up to five minutes and the
receipt lasts up to two minutes after issuance.

```sh
origin='https://<staging-host>'
agent_key=$(cat "$HOME/.config/pulsegate/executor.key")
agent() {
  curl --silent --show-error --fail-with-body "$origin/staging/api/agent/$1" \
    -H "Authorization: Bearer $agent_key" -H 'Content-Type: application/json' \
    --data-binary @-
}
action='{"tool":"payments.send","args":{"amountMinor":1234,"recipient":"vendor@gateweave.com","currency":"EUR"}}'
proposal=$(printf '%s' "$action" | agent propose)
printf '%s' "$proposal" | jq '{summary,approvalUrl}'
id=$(printf '%s' "$proposal" | jq -r .id)
printf '{}' | agent pending | jq
```

Run the companion presence check, scan the QR or open the approval on this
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

Add the binding and append the SQLite migration in the external hosted Wrangler config. Preserve earlier migration entries. Include the socket and MCP routes in the existing Worker-first asset routes.

```jsonc
"durable_objects": { "bindings": [{ "name": "ApprovalLive", "class_name": "ApprovalLive" }, { "name": "Approver", "class_name": "Approver" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["ApprovalLive"] }, { "tag": "v2", "new_sqlite_classes": ["Approver"] }],
"assets": {
  // Keep the hosted asset directory and any other existing routes.
  "run_worker_first": ["/staging/api/*", "/staging/agents/*", "/staging/mcp"]
}
```

Set the hosted config's `STAGING_ENABLED` to `"true"` and `STAGING_ORIGIN` to the exact HTTPS origin. Keep the hosted tester secret `STAGING_ACCESS_KEY` and Ed25519 `STAGING_SIGNING_JWK` configured. The existing `STAGING_AGENT_KEY` stays active as agent ID `legacy` during the migration. Proposals created before migration 0007 have a NULL owner and belong to `legacy`.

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

The migration command must apply through `0007_staging_agents.sql` before deploying. Launch the companion with `PULSEGATE_AGENT_KEY` set from its companion file. The legacy key and active keys named exactly `companion` have the approver role. They can open the shared queue, list all pending proposals, and observe any proposal through its live socket or an HTTP status request with `observeOnly: true`. Other agents can list and observe only their own proposals. Only the owner can claim or redeem a receipt over HTTP or MCP.

```sh
export PULSEGATE_STAGING_URL='https://<staging-host>'
PULSEGATE_AGENT_KEY="$(cat "$key_dir/companion.key")" npm start
# In the executor shell with the same URL and key_dir
node demo-agent.mjs --staging --key-file "$key_dir/executor.key" --amount 12.34 --to vendor@gateweave.com
```

Configure an MCP client for Streamable HTTP at `$PULSEGATE_STAGING_URL/staging/mcp` with an `Authorization: Bearer <executor key>` header. The status tool claims an approved receipt once. Pass it straight to the executor.

For optional push, set `STAGING_VAPID_PRIVATE_JWK` with `wrangler secret put STAGING_VAPID_PRIVATE_JWK --config "$config"`. Supply a JSON EC private JWK with `kty` equal to `EC`, `crv` equal to `P-256`, and base64url-encoded 32-byte `x`, `y` and `d` values. Keep this key stable across deploys. Omitting the secret disables push. iOS requires a Home Screen web app on 16.4 or later.
