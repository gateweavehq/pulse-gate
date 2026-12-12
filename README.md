<p align="center"><img src="logo-wordmark.svg" alt="PulseGate" width="360"></p>

# PulseGate by Gateweave

**Agents propose. A live human approves.**

PulseGate is being built to prove a live human approved one exact agent action: passkey identity,
pulse + breathing + a random challenge on camera, bound to the SHA-256 action
hash, returning a single-use Ed25519 token. Video never leaves the device.

Positioning: a live-presence step-up approval method for guardrail/policy
products — not another approval inbox. Passkey = who, pulse/breathing = live
human here now, signed receipt = proof.

## Layout

- `src/` — Electron companion (mock-signal mode + SmartSpectra integration)
- `worker/` — disabled draft Worker entry point
- `migrations/` — D1 schema: challenges, tokens, audit log
- `demo-agent.mjs` — offline example of an action proposal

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

The draft Worker returns HTTP 503 for approval, redemption and key discovery.
Use the local mock mode while passkey verification and single-use redemption are
under development.

## Action identity

`node demo-agent.mjs` prints a local example proposal and its action digest.
The digest is lowercase SHA-256 hex of the UTF-8 bytes of the RFC 8785
canonical JSON object `{ "tool": <name>, "args": <object> }`.

The executor must derive both fields from the actual validated instruction
it will execute, including every property that affects the operation. For a
future redemption request, it must recompute the digest from that instruction
and compare it with the approval claim. Audience and token lifetime belong
to separate claims. Parse and validate inputs before hashing, including
rejecting duplicate JSON member names at ingress and applying the tool's
numeric precision rules. Use strings for exact values outside JSON number
precision.

## Honest limits

Camera liveness alone does not stop virtual-camera injection. PulseGate is a
presence signal layered with passkey user verification, never a sole gate.
No raw video, vitals or templates are stored.
