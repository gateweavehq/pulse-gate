<p align="center"><img src="logo-wordmark.svg" alt="PulseGate" width="360"></p>

# PulseGate by Gateweave

**Agents propose. A live human approves.**

PulseGate proves a live human approved one exact agent action: passkey identity,
pulse + breathing + a random challenge on camera, bound to the SHA-256 action
hash, returning a single-use Ed25519 token. Video never leaves the device.

Positioning: a live-presence step-up approval method for guardrail/policy
products — not another approval inbox. Passkey = who, pulse/breathing = live
human here now, signed receipt = proof.

## Layout

- `src/` — Electron companion (mock-signal mode + SmartSpectra integration)
- `worker/` — Cloudflare Worker API (`/challenge`, `/verify`, JWKS)
- `migrations/` — D1 schema: challenges, tokens, audit log
- `demo-agent.mjs` — demo agent proposing an irreversible action

## Run (mock mode, no camera/credits)

```bash
npm install
npm start
```

## Enable real SmartSpectra

1. Get an API key at https://physiology.presagetech.com (maintainer's account).
2. Put `SMARTSPECTRA_API_KEY` in local `.env` only — never commit it, never
   ship it in a build. Distributed builds use bring-your-own-key.
3. `npm install @smartspectra/node-sdk` (Node ≥20, Electron ≥28).
   Telemetry is always disabled (`enableTelemetry: false`).

Credit model: 1 credit = 30 s measurement; approvals target 15–20 s.
Rounding and failed-session cost are measured before pricing is finalised.

## Worker

Secrets live in Wrangler (`PULSEGATE_ED25519_PRIVATE_JWK`), never in git.
Tokens are Ed25519 JWS: `act` (action hash), `nonce`, `jti`, 120 s expiry,
verifiable at `/.well-known/jwks.json`.

## Honest limits

Camera liveness alone does not stop virtual-camera injection. PulseGate is a
presence signal layered with passkey user verification, never a sole gate.
No raw video, vitals or templates are stored.
