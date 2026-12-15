# PulseGate design: cross-device approval

## Staging surfaces and permissions

An agent proposes an action through REST or MCP. The Electron companion
shows the request and asks for consent on each check and re-check. Cancel
leaves the proposal pending. Only Continue allows a nonce request or camera use.
The live presence signal cannot identify a person or assess how well they are.
The phone or desktop browser shows the server summary and action arguments.
A signed-in approver can reject without a camera. Camera denial leaves a
required proposal pending. The standalone practice ceremony has no agent proposal
and signs receipts with `practice: true`.

## Risk tiers

- Automatic approval is limited to eligible payments, refunds and single-recipient
  emails under an active rule and its rolling allowance.
- A passkey is required otherwise, including when the agent sets `requireHuman`.
- A passkey plus presence is required for `requirePresence: true`, every
  catalog `critical` action (production deletion, admin grants and risky shell
  commands), and payments or refunds at or above the policy per-request
  ceiling of 10,000 EUR cents. The ceiling is inclusive for step-up, so the
  largest automatic payment is €99.99. Neither a rule nor an explicit false
  flag can lower this tier. The tier is stored when a proposal is created.

## Device check and binding

A provisioned companion key maps to one enrolled approver. The Worker issues
a random record ID as a nonce bound to that device, approver, proposal and
digest for at most 120 seconds. A device can have up to five unexpired
records per proposal. New starts prune expired records. A conditional update spends it once. A low
submission spends it without an accepted result. An accepted result is valid
for up to 60 seconds from acceptance, capped by nonce and proposal expiry.

The companion pauses if review took under three seconds for a required check
or the €240 local example, or the face disappears for over one second.
The requested eye closure is excluded from attention tracking. Outside that
step, adjacent SDK blink detections up to 500 ms apart trigger a pause at
1.5 seconds. Runs longer than 500 ms also count toward the existing 60%
limit at completion or timeout.

The Worker returns one of ten three-step plans with the nonce. The first
32 random bits of the UUID select the plan, so finish can reconstruct it
without storing another field. A plan has at most one eye closure and no
identical consecutive turns. The companion checks the selected camera label
before requesting a nonce. Device labels are a heuristic and can be changed.

The companion draws a fresh delay with Web Crypto for each step. It measures
responses on the SDK capture clock. Only the last frame of a packet can
trigger a cue. For eye closure it uses the median aspect ratio of at least
ten frames per eye. Both eyes must stay below 55% for 800–2000 ms, then
reopen above 80% at 300–2500 ms after the tone. An early reopening before
the tone resets the hold. A required check stops if the eye mesh is unusable.
Turns start facing forward. After 600–1800 ms the companion cues the side.
Motion must start 150–2000 ms later, reach 6% of frame width and return
to center. The three-second countdown and three 12-second steps take up
to 39 seconds. The 45-second SDK cap also covers setup and any pauses.

The Worker checks the ordered actions, sides, cue delays and reaction times.
The device computes this metadata. After a nonce is issued, a pause or interruption sends a low result.
Only the latest attempt for each device and proposal counts, even if the
interruption report fails to arrive. Both ceremony checks and the receipt
trigger require an active companion key still linked to the same account. Re-check after ten seconds or defer without deciding.

The WebAuthn challenge is base64url SHA-256 of canonical JSON
`["pulsegate-presence-v1", challengeId, actionDigest, recordId, resultHash]`.
The result hash uses the same encoding over the canonical submitted result.
The fresh challenge ID permits a new ceremony after abandonment. Finish
recomputes the binding for the same account and record. Migration 0012
guards the receipt insert alongside 0003, checking ownership, digest,
acceptance, expiry and pending status. The signed optional `presence` claim
contains the method, ordered step names and server acceptance time in epoch ms.

The check runs on the device. The passkey binds its result to the account and
this action, but it is not remote proof against a modified client.

## Honest limits

A video injected below the camera can carry a live signal. Random, timed cues make a prerecorded replay fail; a modified client or a real-time deepfake is out of scope for this layer, which is why the passkey stays required.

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
action. Passkey verification does not establish a live presence signal or camera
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
