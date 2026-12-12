# Staging passkey test

The staging Worker supports one fixed, simulated payment and a dedicated
staging D1 database. The main Worker continues to reject approval API
requests. The staging browser uses native WebAuthn and retains the approval
token only in page memory. The browser remembers the registered credential
ID so revisiting staging can reuse the same passkey.

## Local validation

Create `staging/.dev.vars` with `STAGING_ENABLED=true`, `STAGING_ORIGIN=http://localhost:8787`,
a random `STAGING_ACCESS_KEY` of at least 32 characters and
`STAGING_SIGNING_JWK` containing a local Ed25519 private JWK. Keep both keys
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
