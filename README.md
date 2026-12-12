<p align="center"><img src="logo-wordmark.svg" alt="PulseGate" width="360"></p>

# PulseGate by Gateweave

**Agents propose. A live human approves.**

PulseGate adds a step-up approval for AI agents. A person approves one exact
action with a passkey that verifies the user. The server records the approval
atomically and signs a short-lived receipt that the executor can redeem only
once. Live presence through SmartSpectra pulse and breathing measurements is a
planned layer. The Electron companion runs in mock mode today.

## Status

The public Worker ([worker/index.ts](worker/index.ts)) still returns HTTP 503
for challenge, verification, redemption and key discovery.

The staging Worker ([worker/staging.mts](worker/staging.mts)) runs the full
passkey flow behind an access key. The flow was validated with a real device.
The test payment is simulated and moves no money.
[Hosted staging](https://pulse.gateweave.com/staging/)

## How it works

1. The action digest is the lowercase SHA-256 hex of the UTF-8 bytes of the
   RFC 8785 canonical JSON object containing the tool name and arguments
   (`tool` and `args`). The executor recomputes it from the validated
   instruction it will execute. [Action digest code](shared/action.mjs)
2. After verifying the passkey, the server records the receipt, marks the
   challenge approved and updates the passkey counter in one D1 operation.
   [Issuance code](worker/issuance.ts) ·
   [Migration 0003](migrations/0003_atomic_approval_issuance.sql)
3. After D1 commits, the server signs an Ed25519 receipt bound to the action
   digest and executor. The receipt lasts at most 120 seconds.
   [Approval service](worker/approval.mts)
4. Redemption checks the signed receipt against the executor and action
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
npm ci --ignore-scripts --omit=optional --no-audit --no-fund
npm run typecheck
npm test
```

See the [staging guide](staging/README.md) for running the staging Worker locally.

### Run the Electron companion in mock mode

After the install above, rebuild Electron to download its runtime. Mock mode
uses simulated signals and needs no camera, API key or credits.

```sh
npm rebuild electron
npm start
```

### SmartSpectra

The SmartSpectra integration needs more wiring before the companion can use
real measurements. It sets telemetry off (`enableTelemetry: false`).
For integration work, bring your own API key and set `SMARTSPECTRA_API_KEY`
in your local environment or `.env`. Keep the key out of Git and distributed
builds. [Get a SmartSpectra API key](https://physiology.presagetech.com)

## Honest limits

Virtual cameras can spoof camera-based liveness. The planned presence signal
would supplement passkey user verification and would never be the sole
approval gate. The current flows store no raw video, vitals or face
templates.
