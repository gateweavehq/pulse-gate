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

The companion draws two Web Crypto delays per step and rejects the whole
schedule if the six delays total more than 21,500 ms. This samples uniformly
among schedules within the cap. Only the newest capture
in an SDK packet can start a tone. The controller pairs that capture time
(in ms) with performance.now() on arrival. It starts the oscillator at Web
Audio time S and uses getOutputTimestamp() to estimate when playback
reaches the device, P = performanceTime + 1000 × (S − contextTime).
The cue on the capture clock is captureMs + offset + max(0, P − arrivalMs).
The offset is the session minimum of performance.timeOrigin + arrivalMs − captureMs,
clamped to 0–400 ms. Debug output at each cue gives the applied offset and
browser output latency in milliseconds, in that order, and flags any clamping.
Reactions use later SDK capture times minus that cue. Where output timestamps
are unavailable, the companion estimates P from the start call and reported
output latency. With no audio it uses the visual cue dispatch. This mapping
cannot measure transport jitter or when sound actually reaches the ear.

The countdown explains how to follow the tones. The two-second response
windows allow for audio output latency and time to reach the head-turn threshold.

* **Turn.** The guide says “Hold still. Wait for the tone.” The controller
  reveals the side to the arrow, text, voice and assertive live region when
  it starts the first tone after 1000–5000 ms, including with reduced motion.
  A rolling 500 ms median tracks the resting
  position. Drift over 2% can hold the cue up to three seconds. A 3% move
  toward the target anticipates it. After the tone, onset at 1.5% must occur
  within 200–2000 ms. Dips up to 300 ms are allowed on the way to 6%.
  A move over 6% the other way fails. Once turned, wait 500–5500 ms
  for the second tone. The median of the first 300 ms sets the hold position.
  Relaxing over 3% prompts a reminder. Returning past halfway fails.
  Move back 1.5% from the position at the tone within 150–2000 ms,
  then face forward.
* **Eyes.** The companion calibrates each eye from at least ten open frames.
  After 1000–6000 ms the first tone asks for closure within 150–2000 ms.
  Hold both eyes below 55% of the calibrated median for 1000–4000 ms
  and reopen above 80% within 250–1300 ms of the second tone. A required
  check cannot substitute a turn for missing eye evidence.

The Worker verifies the ordered actions, sides and primary delays (turn or
eye hold) and accepts a 20 ms tolerance on the reported primary reactions.
The close and return checks stay local. No extra timing fields are sent.
The three-second countdown and three nominal 12-second steps share a
39-second window. Reserving 4900 ms per step for both reactions and motion
leaves 21,300 ms for randomized delays. The individual delay ranges stay fixed.

An early, late or wrong-way response shows a short reason for 1.5 seconds,
then repeats that step automatically. The three steps share up to three
retries. Pre-cue face loss can use one of those retries once per check.
Each restart keeps completed steps and the nonce, redrawing delays for the
current and later steps within the remaining delay budget. Timing retries
can use spare time beyond the nominal window. Setup, pauses and retries
all count toward the 45-second SDK cap and the nonce expiry, whichever
comes first. After the last miss the companion shows one reason and
“Try again”. A terminal failure or interruption sends a low result.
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

A prerecorded clip can carry a live signal. Random cues reject most
fixed recordings, including clips timed for the published delay ranges.
For a fixed movement, the primary window spans about 1800/4000 = 45%
of turn delays or 1050/3000 = 35% of eye holds. The second window spans
about 1850/5000 = 37% of delays. Conditioning on the schedule cap
correlates the draws.

Wider windows and retries increase replay acceptance. The previous test
targets of under 10% per initial step and 0.1% per matched plan are exceeded.
In 20,000 seeded trials each, a retimed turn–eye–turn clip passed 44 times
initially and 609 times including retries (3.045%). The all-turn clip passed
56 times initially and 818 times including retries (4.09%). The test restarts
the clip on each retry, keeps completed steps and ignores the wall-clock
cap. It tracks increases against these seeded counts. Actual results depend
on sampling, jitter, motion and time available.

A single guessed plan matches with probability 1/10 per nonce. Five nonces
per device and proposal in two minutes give about 1 − 0.9⁵ = 41% chance
of at least one match. The plan is visible to the client, so a clip selector
can avoid guessing. The timing checks do not stop a live operator, real-time
synthesis or a modified client reporting invented results. Passkey user
verification remains required.

For guarded approvals the browser fetches the challenge when the hold begins.
The 1.5-second timer only arms the button. A matching pointerup or keyup
starts WebAuthn synchronously within four seconds of “Release to approve”.
After that the ring resets and the user must hold again. Releasing while
the challenge is still loading also requires another hold. Releasing early
cancels the gesture. The page can reuse an unused challenge until expiry.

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
