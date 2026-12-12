<p align="center"><img src="logo-wordmark.svg" alt="PulseGate" width="360"></p>

# PulseGate — companion + demo

**Agents propose. A live human approves.**
PulseGate proves a live human approved one exact agent action: pulse + breathing +
a random challenge (blink / turn head / say the code), bound to the action hash,
returning a single-use signed token. Video never leaves the device.

Status: **skeleton**. UI runs in mock-signal mode without the SmartSpectra SDK.
SmartSpectra integration is a stub (`src/smartspectra.ts`) pending Yiğit's API key.

## Run the companion (mock mode)

```bash
cd pulsegate
npm install        # Electron + TypeScript (SDK is optionalDependency)
npm start          # builds TS, opens the companion window
```

Mock mode simulates pulse (~72 bpm), breathing (~14/min) and a waveform, walks
through waiting → challenge → approved/rejected so the whole flow is demoable
with no camera and no credits.

## Enable real SmartSpectra

1. Get an API key at https://physiology.presagetech.com (Yiğit's account,
   Premium promo already redeemed: 3,000 credits/month ≈ 25 h scanning).
2. `cp .env.example .env` and set `SMARTSPECTRA_API_KEY=...`
   (never commit `.env`; key is read only by the Electron main process).
3. `npm install @smartspectra/node-sdk` (Node ≥20, Electron ≥28;
   platforms darwin-arm64 / linux-x64 / linux-arm64 / win32-x64).
4. Implement the TODOs in `src/smartspectra.ts`:
   `new SmartSpectraSDK({ apiKey, enableTelemetry: false, requestedMetrics })`,
   forward `metrics` + `validationStatus` events to the renderer.

## Credit model (measured plan)

- **1 credit = 30 seconds of measurement** (Round 1 reports + 3,000 credits ≈
  25 h/month on Premium are consistent: 3000 × 30 s = 25 h).
- A PulseGate approval targets **15–20 s** of scanning → expect **1 credit per
  approval** if billing rounds up to whole 30 s blocks (to verify, see below).
  At 1 credit/approval, 3,000 credits ≈ 3,000 approvals/month.
- Verification plan once the key exists: note dashboard credit balance →
  run one 15 s, one 30 s, one 45 s session → re-read balance → record exact
  rounding. Also confirm whether failed/validation-only sessions consume credits.
- Telemetry: docs say **on by default**; we always pass
  `enableTelemetry: false` and will verify with network capture before the
  challenge submission's Consent & Data Handling section claims it.

## Worker API (Cloudflare)

`worker/index.ts` — plain Worker, no framework:

- `POST /challenge` `{ actionHash, summary }` → `{ challengeId, nonce, expiresAt }`
- `POST /verify` `{ challengeId, signals, decision }` → signed single-use token
- Token: HMAC-SHA256 stub (`PULSEGATE_SIGNING_SECRET`); production = Ed25519.
- `migrations/0001_init.sql` — D1 schema: challenges, tokens, audit log.

```bash
npx wrangler d1 create pulsegate
npx wrangler d1 migrations apply pulsegate
npx wrangler dev worker/index.ts
```

## Layout

```
src/main.ts          Electron main (window, env/API key, IPC)
src/preload.ts       contextBridge: window.pulsegate
src/renderer.ts      UI state machine + waveform canvas
src/mockSignal.ts    simulated pulse/breath source
src/smartspectra.ts  SDK stub (TODO, telemetry off)
src/types.ts         shared types
index.html           shadcn-style dark UI (#0a0f0d / #22ff88 / #ffb224)
worker/index.ts      Cloudflare Worker API skeleton
migrations/          D1 schema
```
