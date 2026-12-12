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
