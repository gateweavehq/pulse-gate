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
digest for at most 120 seconds while unfinished. Each device can start three
nonces per proposal in a rolling two-minute window, counted from issuance.
A conditional update spends a nonce once. A low submission spends it without
an accepted result. Acceptance starts a separate 180-second handoff window
capped by proposal expiry. The companion shows the server deadline.

For a pass, the Worker compares time since nonce issuance with the three-second
countdown plus each reported cue delay and reaction (at least the plan minimum).
It also reserves 500 ms per turn or 1000 ms per eye step for the second delay
and 150 ms per secondary reaction. The total may exceed elapsed time by up
to two seconds. Interrupted checks can still report a low result immediately.

Migration 0014 deletes attempts on approval, rejection, expiry or redemption.
A scheduled sweep every minute and each new start delete up to 100 attempts
per run for expired or completed proposals, including unobserved expiries.
Retaining attempt order while pending prevents an older pass from becoming
current when a newer unfinished nonce expires. For a pending proposal, the
approver gets HTTP 409 with `presence_expired` for their expired accepted
result or `presence_required` when they lack one. An unavailable proposal
still returns `approval_unavailable`.

The companion pauses if review took under three seconds for a required check
or the €240 local example, or the face disappears for over one second.
The requested eye closure is excluded from attention tracking. Outside that
step, adjacent SDK blink detections up to 500 ms apart trigger a pause at
1.5 seconds. Runs longer than 500 ms also count toward the existing 60%
limit at completion or timeout.

By default the Worker returns one of ten three-step plans with the nonce.
A plan has at most one eye closure and no identical consecutive turns.
The locally saved “Head turns only (better with glasses)” setting sends
`turnsOnly: true` at start. This selects the existing all-turn family, either
left–right–left or right–left–right, with the same random cue delays.
After an eye timing miss, switching ends the attempt and returns to consent
for a fresh check. Migration 0013 stores the mode with the nonce. Finish
reconstructs the plan from that mode and the first 32 random UUID bits.
The Worker adds `plan: "turns"` to accepted turns-only results before hashing.
The companion checks the selected camera label
before requesting a nonce. Device labels are a heuristic and can be changed.

The companion draws two Web Crypto delays per step and rejects the whole
schedule if the six delays total more than 21,300 ms. This samples uniformly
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
  reveals the side with an arrow, text and voice at the first tone after
  1000–5000 ms, including with reduced motion. If voice is muted or
  unavailable, an assertive live region announces the direction.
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
The result hash uses the same encoding over the canonical stored result.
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

For a clip selector matching the issued plan, the measured per-nonce rates
including retries are about 3–4%. Assuming independent attempts at rate p,
the chance of at least one pass in n starts is 1 − (1 − p)ⁿ.

| Matched clip | One nonce | Three starts in two minutes | Previous five starts |
| --- | ---: | ---: | ---: |
| Turn–eye–turn | 3.045% | 8.86% | 14.33% |
| All-turn (including turns-only) | 4.09% | 11.77% | 18.84% |

These estimates assume time for all starts. A single fixed guess matches
the default plan with probability 1/10 per nonce, or 27.1% over three starts
versus 41.0% over five. With turns-only the corresponding match probabilities
are 1/2 per nonce and 87.5% over three. Matching still requires passing timing.
When the client chooses turns-only, one fixed all-turn clip has an estimated
pass rate of about 2% per nonce and 6% per two-minute window, compared with
0.4% and 1.2% for the default plans.
The client sees the plan and can select a matching clip.
The timing checks do not stop a live operator, real-time
synthesis or a modified client reporting invented results. Passkey user
verification remains required.

For guarded approvals the browser fetches the challenge when the hold begins.
The 1.5-second timer only arms the button. A matching pointerup or keyup
starts WebAuthn synchronously within four seconds of “Release to approve”.
Mouse holds also expire 4.5 seconds after pointerdown to keep the passkey
request within the browser’s transient activation window.
After that the ring resets and the user must hold again. Releasing while
the challenge is still loading also requires another hold. Releasing early
cancels the gesture. The page can reuse an unused challenge until expiry.

## Deploy

Deploy the Worker and companion together because the three-step result
format changed. Apply migration 0014 and configure the minute-by-minute
cleanup trigger as described in [Hosted deploy](staging/README.md#hosted-deploy).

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

## Optional browser live check

After consent, a mirrored canvas covers the full-size camera video. Your device frames your face and uploads the framed video. When the guide zooms out, this can include more of the camera view, with gray padding. If your browser cannot record the framed view, it uploads the full camera view instead.

The staging site serves MediaPipe Tasks Vision, its WebAssembly loaders
and BlazeFace short-range model locally. The guide checks about 12 times
a second for one face spanning at least 8% of the source width. The browser
aims for 14% of output width, scaling larger faces down with gray padding. A separate camera frame
callback draws a 640 by 480 image, mirrored only by CSS. During recording
the crop stops easing within the deadband and stays fixed from the first
tone through the end of the return window. The browser requests a 30 fps
canvas stream and tries to construct the recorder with the selected format
before Start. If capture or recorder setup fails, the camera video becomes the preview.
The camera request prefers 1280 by 960 and retries with just the facing
mode if the constraints fail. A one-second stall or a second of canvas brightness below 8
on a 0 to 255 scale switches preview and recording to the camera stream.
Either problem during recording cancels the upload. The browser checks
a 32 by 32 copy of the canvas before recording and once a second during it. After an asynchronous recorder error, subsequent
attempts on this page record the camera stream directly.

The guide samples
the face and full frame at 32 by 32 pixels. A frame at least 60 points
brighter than the face suggests backlight. Otherwise a mean face luminance
below 60 on a 0 to 255 scale suggests low light.

The guide speaks a hint once after two unchanged seconds. Good framing
turns the preview border green, enables Start after one second and starts the check
after 1.5 continuous seconds. Missing WebAssembly, a load failure or a
12-second timeout before the first check leaves a manual Start button.
The guide tries GPU then CPU. If the guide fails, iOS, Android and portrait
camera tracks use a fixed centered view with the whole source at 40% of
output width, reduced further if needed to fit the height. Gray fills the padding. Either start requests
a nonce and begins recording. During recording, about four checks a second
contribute to a local count. More than one second without a face outside
the turn and return window triggers a silent reminder. The one-decimal
share of checks with a face accompanies the clip in the `X-Client-Face`
header. `X-Face-Size` gives the median face width fraction from single-face checks during recording, rounded to 0.05. `X-Framed` indicates a canvas recording (1) or raw video (0).
`X-Guide` reports ok, load_failed, no_wasm, timeout or detect_error for logging.
On load failure, `X-Guide-Error` pairs GPU and CPU codes. Shared import and
fileset failures apply to both slots. A timeout sets the CPU code to
`timeout` and keeps any known GPU code (for example, `gpu:webgl,cpu:timeout`).
If the GPU code is unknown, both codes are `timeout`. The Worker validates
the pair for logging only and sends neither code to the container.
`X-Default-Zoom: 1` marks a fixed zoom recording with `X-Face-Size: na`.
`X-Canvas-Luma` gives the rounded mean brightness of the framed recording.
`X-Rec-Mime` gives the recording format (mp4, webm or other).
These headers have no effect on the verdict.

The Worker uses the first 32 random UUID bits
to choose one left or right turn. After a two-second countdown the voice
says “Look at the camera”. Separate UUID bits vary the steady interval
from 4.5 to 5 seconds. Two seconds before the first tone, a dim arrow
points to the viewer's own side and the voice says “Get ready to turn
left” or “Get ready to turn right”. At 6.5 to 7 seconds the first tone
sounds, the arrow brightens and the voice says “Turn now and hold”.
A bar fills over 2.5 seconds. At the second tone the arrow and bar
disappear and the voice says “Look back at the camera”. Two seconds
later the voice says “Hold still”. Recording continues for 4.5 more
seconds, for a total of 15.5 to 16 seconds.

D1 binds this timeline to the proposal, digest and account. The Worker spends
the nonce before forwarding a bounded clip to a single-session SmartSpectra
process. The container probes the coded size and rotation with ffprobe, then
finishes ffmpeg decoding with autorotation before starting the SDK
so they do not compete for CPU. At most 690 RGB frames occupy about
607 MiB for the single active job, well within 12 GiB on standard-4.
Process memory avoids relying on the capacity of the shared tmpfs mount.
The server paces frames at 30 fps with increasing timestamps and clears
the frame buffers on success, failure or timeout. If the first second has mean
brightness above 150, measured outside the #808080
padding (each channel within 4 of 128), both passes use the same RGB contrast table. Each
channel maps to `clamp(round(1.4 * (v - 127.5) + 76.5), 0, 255)`.
When coverage falls below 70% and fewer than three frames show landmarks
in the first five seconds, the server can retry in a fresh session using
the same frames scaled down on gray. It skips the retry for reported face
widths at or below 20%. For larger faces, it divides 0.14 by the reported
fraction and clamps the scale to 0.35 through 0.8. Missing or invalid sizes
use 40% scale for raw clips. Framed clips skip the retry when the size is known
or default zoom was applied. Other framed clips use half scale. The 75-second job must have room for
another pass and cleanup. The higher coverage pass supplies the entire
verdict, with ties going to the first.

### Browser clip retention

The Worker validates bindings at request entry. Staging uses
`CLIP_RETENTION_MODE=all`, `CLIP_RETENTION_DAYS=30` and private R2 binding
`CLIPS` to `pulse-gate-staging-clips`. Production defaults to `off`, 30 days
and no binding. Missing `CLIPS` forces `off`. Unrecognized modes warn once
per isolate and disable retention. Days outside integers 1 through 90
fall back to 30. The existing uncached availability response supplies
consent text and, only in `optin`, the optional checkbox label. The
Worker independently requires `X-Keep-Clip: 1` in that mode.

Only eligible uploads need to stay in memory through the verdict.
The Worker uses a background write for passes and failures. A storage
error increments a counter and leaves the verdict alone. R2 encrypts
the sole retained copy at rest. Keys use a UTC date and independent
random UUID under `clips/`, with an MP4 or WebM extension. Metadata
contains only the filtered reason, rounded coverage, device class,
framing flag and ISO UTC `deleteAfter`. There is no account index.
For deletion requests ask for the check time to narrow the search.

The minute cron pages through R2 metadata even in `off` mode, deleting
only objects whose stored deadline has arrived. Period changes affect
new writes. Backstop the cron with an R2 lifecycle rule expiring
`clips/` after the configured age (30 days in staging).

### Browser verdict

The container checks for anticipation before the first tone.
A shift of 5% of frame width toward the requested side from the initial
position fails. The median horizontal face position in the last 500 ms
before the tone sets the baseline. Drift at the tone can reach 4% of
frame width. The turn must start 200 to 2,000 ms after the first tone,
reach 6% depth and hold until the second tone. The face must return
within two seconds of that tone. The detector uses the last visible
hold position at the second tone. An early return during a landmark gap
around that tone can go unseen.

The server removes the time from the first tone through the return window
and groups the remaining timeline into 250 ms bins. At least 70% of bins
must contain a landmark sample. A gap during the turn still matters for
turn detection. For a browser pass, `attention: "ok"` rests only on the timed turn
and return and a live presence signal from a stable pulse or breathing
sample. There is no eyes step or blink assessment.

The Worker logs the final verdict reason, rounded time coverage, frame count,
device class, covered and total bins (`bins`), landmark frame counts for
each second including the turn (`perSec`, 0 to 30), and the local share
(`clientFace` or `na`). It also logs video size (`srcW`, `srcH`), rotation,
framing (`framed`), guide status (`guide`) and use of the default zoom (`defaultZoom`). It logs median face width as a fraction of camera width (`faceSize`, rounded to 0.05), whether exposure was adjusted (`exposure`, 0 or 1) and the pass used (`pass`, 1 or 2). Unavailable fields use `na`. If the face guide fails to load, we log a technical error category (`guideErr`) for the GPU and CPU delegates. It carries no personal data or error message. We log the rounded mean brightness of the first second excluding gray padding (`srcLuma`). The Worker records average brightness during canvas recording (`canvasLuma`), average decoded brightness each second (`lumaPerSec`), recording format (`recMime`) and the video probe error category (`probeErr`). These fields go to the console and
to Sentry Logs in the EU when enabled. A container pass that fails acceptance logs `not_accepted`. A current pass enters the hashed presence and passkey transaction as
`smartspectra-server`. Receipts carry the one turn or all three step names
for an older accepted result. A single turn offers less replay resistance
than three steps. The browser knows the timeline and can fabricate footage.
The replay estimates above apply only to the companion.
