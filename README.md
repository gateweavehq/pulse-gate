<p align="center"><img src="logo-wordmark.svg" alt="PulseGate" width="360"></p>

# PulseGate by Gateweave

**Agents propose. A live human approves.**

PulseGate adds a step-up approval for AI agents. A person approves one exact
action with a passkey that verifies the user. The server records the approval
atomically and signs a short-lived receipt that the executor can redeem only
once. Live presence through SmartSpectra pulse and breathing measurements is a
planned layer. The Electron companion defaults to mock signals and can run a local camera check.

## Status

The public Worker ([worker/index.ts](worker/index.ts)) still returns HTTP 503
for challenge, verification, redemption and key discovery.

The staging Worker ([worker/staging.mts](worker/staging.mts)) runs the full
passkey flow behind an access key. Agents can propose EUR test payments and
collect a single-use receipt after browser approval.
The test payment is simulated and moves no money.
[Hosted staging](https://pulse-staging.gateweave.com/)

## MCP clients

Connect over Streamable HTTP to `https://pulse-staging.gateweave.com/mcp`.
Send `Authorization: Bearer <agent key>` with the key issued by the operator
for your agent. Set a descriptive `User-Agent` such as `AcmeConnector/1.0`.
Staging bot protection may reject a generic HTTP library default.

| Tool | Inputs |
| --- | --- |
| `request_payment_approval` | `amountMinor` (EUR cents), `recipient` (email), optional `requireHuman` |
| `request_human_approval` | `action`, `args`, optional `reason` and `requireHuman` |
| `get_approval_status` | `id`, optional `claim` (defaults to `true`) |
| `redeem_simulated_payment` | `id`, `receipt` |
| `redeem_approved_action` | `id`, `receipt` |

An approver’s rule may approve a small request immediately. Set
`requireHuman: true` on either request tool to require a person to approve
with a passkey. Poll with `claim: false` to read status and expiry without
taking the receipt. Once approved, call again with the default to claim it
once. Pass the single-use receipt directly to the executor for redemption
against the approved action digest.

## How it works

1. The companion displays the oldest pending proposal. A presence check opens a
   60-second window to scan its QR code or open the approval page locally. The
   tester reviews the server-generated summary and approves with a passkey.
2. The action digest is the lowercase SHA-256 hex of the UTF-8 bytes of the
   RFC 8785 canonical JSON object containing the tool name and arguments
   (`tool` and `args`). The executor recomputes it from the validated
   instruction it will execute. [Action digest code](shared/action.mjs)
3. After verifying the passkey, the server records the receipt, marks the
   challenge approved and updates the passkey counter in one D1 operation.
   [Issuance code](worker/issuance.ts) ·
   [Migration 0003](migrations/0003_atomic_approval_issuance.sql)
4. After D1 commits, the server signs an Ed25519 receipt bound to the action
   digest and executor. The receipt lasts at most 120 seconds.
   [Approval service](worker/approval.mts)
5. Redemption checks the signed receipt against the executor and action
   digest. A conditional database update consumes a matching, unused,
   unexpired receipt only once. [Redemption code](worker/receipts.ts)

See the [design notes](DESIGN.md) and the proposed
[shared approval receipt v1 profile](APPROVAL-RECEIPT.md) for PulseGate, Track
and Guard. Staging still uses the earlier `pulsegate-approval+jwt` profile.

## Layout

- `src/` holds the Electron companion.
- `worker/` holds the public and staging Workers and approval logic.
- `shared/` holds the action digest code.
- `migrations/` holds the D1 schema migrations.
- `staging/` holds the staging UI and local Worker config.
- `test/` holds the automated tests.
- [tests/attack-cases.md](tests/attack-cases.md) lists approval abuse cases.
- `web/` holds the public browser demo.
- `demo-agent.mjs` prints an example proposal and its digest.

## Develop

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm test
```

See the [staging guide](staging/README.md) for running the staging Worker locally.

### Run the Electron companion in mock mode

After the install above, download the Electron runtime. Mock mode
uses simulated signals and needs no camera, API key or credits.

```sh
npm exec -- install-electron
npm start
```

### Run the companion and demo agent against staging

Set these variables in the launching environment. The companion can also read
them from a local root `.env` file. Use an HTTPS staging origin reachable from
the phone, or `http://localhost:8787` for same-computer development.

```sh
export PULSEGATE_STAGING_URL='https://<staging-host>'
key_dir="$HOME/.config/pulsegate"
node demo-agent.mjs --staging --key-file "$key_dir/executor.key" --amount 12.34 --to vendor@gateweave.com
```

Launch the companion in a second terminal with the same staging URL and
`PULSEGATE_AGENT_KEY="$(cat "$HOME/.config/pulsegate/companion.key")" npm start`.
Key provisioning is documented in [Hosted deploy](staging/README.md#hosted-deploy). The agent
waits for the receipt, checks its own action and redeems once. With no staging
configuration, the companion shows the local €240 request.

### SmartSpectra

On Windows x64, use Node 22.12 or later and run `npm ci --include=optional`
in the repo root to install SmartSpectra 3.5.0 and its native runtime.
Main reads `SMARTSPECTRA_API_KEY` from the launching environment or from
a local `.env` beside the root `package.json`. Restart the companion after
changing the environment. Keep credentials out of Git and distributed builds.

Run `npm start`, select **Use real measurement**, then **Start check**.
The companion requests video, displays validation codes and the latest pulse
and breathing rates, and can run a real check for up to 45 seconds. Approve,
Reject and closing the window end it earlier. Telemetry is disabled. When
real measurement is unavailable, **Start check** can still run a labeled
simulation. In staging mode, the browser passkey completes approval.
[Get a SmartSpectra API key](https://physiology.presagetech.com)

## Honest limits

Virtual cameras can spoof camera-based liveness. The planned presence signal
would supplement passkey user verification and would never be the sole
approval gate. The approval service receives no camera frames or pulse
readings. The optional developer recording mode saves them locally; see
PRIVACY.md.
