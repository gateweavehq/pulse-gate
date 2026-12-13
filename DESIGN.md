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

## Passkey assertion verification

The verifier checks a signed, same-origin WebAuthn assertion with required
user verification. Its caller must resolve the pending challenge and enrolled
credential from server state for the authenticated approver. Relying-party ID
and origin come from server configuration. The request supplies the assertion.
An invalid assertion yields no verified result.

The verifier returns the new signature counter. Issuance must use current
credential state and commit the applicable counter update with the challenge
transition. Authenticators that report zero can do so on every assertion.
The challenge transition must still be atomic and bound to the reviewed
action. Passkey verification does not establish a pulse signal or camera
liveness. Approval policies that require those signals need separate checks.

## Single-use receipt storage

See the proposed [shared approval receipt profile](APPROVAL-RECEIPT.md).

The receipt table stores the token ID, challenge ID, executor audience, action
digest, issuance time, expiry and consumption time. Times use UTC epoch
milliseconds. The issuer must create the receipt in the same transaction that
changes one pending, unexpired challenge to approved. Each challenge can
produce one receipt. A guarded insert checks the same challenge and enrolled
credential snapshot the verifier used. Each passkey-bound challenge has a
unique nonce. A database trigger advances the
challenge and credential counter in that statement. Receipts expire 120
seconds after issuance. The approval handler must authenticate the approver,
supply a server-generated receipt ID and clock, and sign only after commit.

Before consuming a receipt, the redemption handler must verify the
signature and approval claims and authenticate the executor. The executor
must recompute the action digest from the instruction it will execute.
The store accepts the verified receipt ID, authenticated audience, recomputed
digest and server clock. A single conditional update is the authorization
gate for consumption. Only one changed row permits the executor to proceed.
An execution failure after consumption requires a fresh approval.

The approval service verifies the passkey and commits the receipt before it
signs an Ed25519 JWT. The token carries the issuer, audience, action digest,
nonce, token ID, issue time and expiry. The redemption service verifies the
signature and exact executor scope before consuming the receipt. The signed
token is returned to the caller and only its ID is stored. If signing fails
after the commit, the tester must start a new approval.

Earlier draft token rows remain outside this flow. Today only the staging
Worker runs this flow: `worker/staging.mts` authenticates the approver and the
executor, and `worker/approval.mts` holds the passkey check, receipt commit and
signing (`approveWithPasskey`) and the signature check and consumption
(`redeemSignedApproval`). The production Worker (`worker/index.ts`) still
answers 503 on the approval routes until a reviewed production release.

## Stripe test-mode demo
Demo agent creates a Stripe test PaymentIntent; PulseGate approval gates
confirmation. No live keys, test cards only, amount bound in action hash.
