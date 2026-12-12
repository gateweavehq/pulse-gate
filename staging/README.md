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

Apply all migrations through `0006_push_subscriptions.sql` before publishing
the staging Worker and assets. Configure the Worker secret `STAGING_AGENT_KEY`
and give that value to the demo agent and companion as `PULSEGATE_AGENT_KEY`.
The browser uses the separate tester access key. The public VAPID key uses GET. Other API requests use POST with JSON. Browser requests must also supply the matching Origin.

The following shell example uses curl and jq. Keep the same local action
through proposal and redemption. A proposal waits up to five minutes and the
receipt lasts up to two minutes after issuance.

```sh
origin='https://<staging-host>'
agent_key='<staging-agent-key>'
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

Add the binding and append the SQLite migration in the external hosted Wrangler config. Preserve earlier migration entries. Include the socket route in the existing Worker-first asset routes.

```jsonc
"durable_objects": { "bindings": [{ "name": "ApprovalLive", "class_name": "ApprovalLive" }, { "name": "Approver", "class_name": "Approver" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["ApprovalLive"] }, { "tag": "v2", "new_sqlite_classes": ["Approver"] }],
"assets": {
  // Keep the hosted asset directory and any other existing routes.
  "run_worker_first": ["/staging/api/*", "/staging/agents/*"]
}
```

Apply D1 migration `0006_push_subscriptions.sql` to the hosted staging database before deployment. Set `STAGING_VAPID_PRIVATE_JWK` with `wrangler secret put STAGING_VAPID_PRIVATE_JWK` against the hosted staging config. Supply a JSON EC private JWK with `kty` equal to `EC`, `crv` equal to `P-256`, and base64url-encoded 32-byte `x`, `y` and `d` values. Keep this key stable across deploys. Omitting the secret disables push. iOS requires a Home Screen web app on 16.4 or later.
