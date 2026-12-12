# PulseGate design: cross-device approval

## Surfaces
- Desktop companion (Electron): camera/mic permissions, SmartSpectra, waveform.
- Phone (web/PWA first, native later): passkey + camera validation.
- Web: pulse.gateweave.com demo + approval page (QR target).
- API: REST /challenge /verify + JWKS. MCP: request_human_approval + status.
- SDKs: TypeScript first, Python second; `await pulsegate.approve(action)`.

## No-camera flow (QR handoff)
1. Agent requests approval; desktop shows action summary + QR (approval_url
   with challenge id + nonce, 60 s expiry).
2. Phone scans QR, opens pulse.gateweave.com/a/<id>, shows same summary.
3. Phone: passkey user verification + pulse/breathing challenge (mobile SDK
   or mock), explicit Approve/Reject.
4. Service issues Ed25519 single-use token bound to action hash; desktop
   polls/websocket, continues. Replay/expiry/tamper refused.
5. Fallbacks: push notification, approval link, desktop camera if present,
   voice code via microphone where camera is absent.

## Permissions
Camera/mic asked only at approval time, with plain-language reason; denial
falls back to passkey-only tier, never blocks silently. No raw video/vitals
stored; telemetry off.

## Risk tiers
Auto (low) → passkey (medium) → passkey + live presence (irreversible).

## Decisions (12 Dec)
- QR handoff is the main flow; desktop camera optional, phone is universal.
- Passkey mandatory anchor; pulse is premium step-up.
- Approval screen states consequences plainly ("€4,900 will be sent, irreversible").
- Attack demos in the video; trust story comes from refusal cases.
- One framework adapter + MCP elicitation first; SDK matrix later.
- Sentry metrics from day one: latency, rejection rate, cost per approval.
- Privacy one-pager + consent text before launch.

## Stripe test-mode demo
Demo agent creates a Stripe test PaymentIntent; PulseGate approval gates
confirmation. No live keys, test cards only, amount bound in action hash.
