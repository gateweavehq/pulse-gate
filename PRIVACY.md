# Privacy and camera use

Last updated 16 December 2026. This page is being reviewed by a lawyer before public launch. We announce changes on the [public page](https://pulse.gateweave.com/privacy) and update its date. Keep this summary in step with `web/privacy.html`.

PulseGate is for adults only. Do not use it if you are under 18.

## Purposes and GDPR bases

- **Service (Art. 6(1)(b)).** We use approver accounts, public passkey credentials, sessions, rules, requests, decisions and receipts to provide approvals. Manual approval needs a browser passkey. Your rules can approve eligible actions automatically.
- **Security (Art. 6(1)(f)).** Our legitimate interest is preventing abuse and keeping the service secure. We use IP addresses for rate limits and logs to investigate failures.
- **Live check (Art. 6(1)(a) and, for any special-category data, Art. 9(2)(a)).** We rely on explicit consent. Every check and re-check starts with the consent screen. In the desktop companion, only Continue allows camera access or a check code, and Cancel refuses or withdraws consent. In the browser, Start the camera opens a preview, Start begins recording and Not now refuses. Either way the request stays pending. You cannot complete the check or approve a request that requires it without consent. You can still reject it.
- **Push (Art. 6(1)(a)).** We use your subscription with consent. Turn off alerts in PulseGate to withdraw.
- **Sentry (Art. 6(1)(f)).** Optional performance traces, browser check logs and error reports serve our legitimate interest in finding slow or failing operations.
- **Requested demos (Art. 6(1)(b)).** We use OpenRouter only when you start the optional AI agent. We use Stripe test mode for requested simulated payments when configured.

## Camera and sharing

With the desktop companion, SmartSpectra processes video locally without audio to derive a live presence signal. It cannot identify you. We do not use biometrics for identification. The SDK requests `PULSE_RATE`, `FACE_LANDMARKS` and, when supported, `BLINKING`. The pulse rate is used only as a yes or no sign that a live person is present; it is not shown, saved or sent. Video and images stay on the computer. Presage validates the SDK key and may see your IP address. Telemetry is off. We request no insights and cap each SDK session at 45 seconds, below the [60-second automatic insight interval](https://presagetech.com/docs/smartspectra-sdk/llm-insights.md). Whether disabling telemetry stops automatic insights is undocumented. SDK traffic needs independent verification before launch.

Setup checks face position and frame rate for up to six seconds. If lighting or frame rate prevents setup, processing stops. The preview can continue for up to 45 seconds or until retry or cancellation. Developer recording is off by default. When it is on, the consent screen says “Developer recording is on” before the camera starts. It saves video, stills and logs locally until you delete them. Logs include signal availability, timing, camera settings, processing status, validation codes and check events. The companion saves head turn and voice preferences locally. If you choose head turns only, that choice is also sent with the check. The browser can remember a credential ID and whether it offered alerts until cleared.

For required checks the companion sends the request ID and, if selected, the head turns preference (`turnsOnly`) to get a code. It returns the ID, code and result. This includes the method, live presence signal flag, pass or fail, step names, sides, cue delays, reaction times and completion time. Passing takes three steps. Interrupting after code issue triggers an attempt to report failure with completed steps. No frames, raw readings, landmarks or blink samples go to the approval service.

The companion shows the linked account name. Other approvers see a generic waiting message for your check. A passkey binds the result to the account and action. A modified client can misreport the result. The agent can collect a receipt once. Its check details are limited to method, step names and server verification time.

Signed-in approvers share a queue and history that can include approver names. We store the action, arguments, summary, hash, timestamps, status, agent reason, decisions, rejection reasons or notes and receipt details. The requesting agent can see decisions and rejection details.

## Optional browser camera check

Each attempt asks for consent. **Not now** leaves the request pending. **Start the camera** opens a preview. Your device frames your face and uploads the framed video. When the guide zooms out, this can include more of the camera view, with gray padding. If your browser cannot record the framed view, it uploads the full camera view instead. Recording starts automatically after 1.5 seconds of good framing or when you tap **Start**. We record about 16 seconds of video of your face without sound. Our Cloudflare server decodes the full video in memory before running the Presage SmartSpectra SDK. We clear the decoded frames immediately after each attempt. Outside the turn and return, at least 70% of quarter-second intervals must show a face. MP4 may use a temporary file in RAM. Only measurements without video may reach Presage. The SDK contacts Presage for authorization and models. Telemetry is off. We still need to verify that traffic independently.

By default, we delete the video after the check. In a test environment, we keep every video to fix problems. If we offer a checkbox to help improve the check, we keep your video only if you tick it. You can continue without ticking it.

We keep one encrypted copy in Cloudflare R2 for the period shown before you start the camera (normally 30 days), then delete it automatically. To request earlier deletion, email privacy@gateweave.com with the date, time and time zone of your check.

Legal review (to confirm with a lawyer). Confirm the basis for keeping videos and the process for handling deletion requests.

The optional face guide runs on your device. It sends two rounded values with the video, the share of checks with a face and the median face width as a share of the camera view. It sends no separate images or face boxes. We log the detection share (`clientFace`, one decimal or `na`), median face size (`faceSize`, rounded to 0.05), whether exposure was adjusted (`exposure`), the pass used (`pass`), the outcome, rounded face coverage, covered and total intervals (`bins`), counts of frames with face landmarks per second (`perSec`), clip length in frames, device type, video size, rotation, framing, guide status and use of the default zoom, without readings. If the face guide fails to load, we log a technical error category (`guideErr`) for each processing option. It carries no personal data or error message. We log the rounded mean brightness of the first second excluding gray padding (`srcLuma`). We also log average preview brightness during framed recording (`canvasLuma`), average video brightness each second (`lumaPerSec`), the recording format (`recMime`) and a short error category (`probeErr`) if we cannot read the video details. Our hosting provider keeps logs for a short time. When enabled, Sentry in the EU receives the same log fields. We do not keep face points, blink samples, pulse or breathing readings, or reaction times. The service keeps an attempt counter and window start for rate limits. The check code, account, proposal, issued cues and timing follow the existing check cleanup rules. A pass replaces the cues with the accepted result and its hash. The approval receipt includes the method, step names and verification time. You still approve with a passkey.

## Storage and retention

Cloudflare hosts PulseGate on Workers, D1 and Durable Objects. Expiry alone does not erase stored records.

- Invites work once within 24 hours. Two-minute sign-up and sign-in challenges are deleted on successful enrollment or submission for sign-in verification respectively. New starts clear expired challenges of the same type.
- Session cookies and sessions last up to 12 hours. Sign-out clears the cookie and revokes the session. Removing a passkey revokes it and linked sessions. Unlinking a companion deletes its link.
- Requests stay pending for up to five minutes. The queue drops completed or expired entries. Rules count the previous 24 hours. Approval challenges last up to two minutes or follow the accepted check deadline for required checks, capped by request expiry.
- D1 links the companion to the account. It stores the code, request, action hash, timestamps, head turns choice and accepted result with its hash. Failure spends the code without saving the result. Codes last up to two minutes, limited to three per companion per request in any two minutes. Accepted results are single-use for up to 180 seconds. Neither outlasts the request.
- D1 deletes attempts on approval, rejection, recorded expiry or redemption. Every minute and on each new check start, cleanup removes up to 100 leftover attempts for expired or completed requests.
- Receipts are single-use for at most 120 seconds. Redemption clears the signed token on the request. Expiry alone does not. History is kept until you ask us to delete it. This includes requests, decisions, status summaries, old rules, approval challenges with result hashes, unredeemed tokens and receipt records.
- The same retention applies to accounts, agent and invite records, passkey IDs, public keys, labels, counters and session records including token hashes, browser labels and activity times. We never receive your passkey’s private key.
- Sign-up and sign-in share 20 requests per IP per 60 seconds per Cloudflare location. Our code specifies no deletion period for provider logs, traces or other provider copies.

## Founding Beta signup

For seats and reserves we store a random ID, email, keyed hashes of the address and link tokens, source tag, queue position and signup, confirmation and mail times, including attempts and errors. Cloudflare Email Service sends confirmation mail from beta@gateweave.com. Unconfirmed entries expire 48 hours after the last send or, without a send, after signup. The Leave link deletes the address. We retain its keyed hash, position and signup, confirmation and leave times. For the interest list we keep only email, its keyed hash, source tag, signup time and interest status for 90 days. We send no confirmation mail. To leave or request deletion, email privacy@gateweave.com. Signup and confirmation are steps you request before joining (Art. 6(1)(b)). We limit abuse in our legitimate interest (Art. 6(1)(f)). Turnstile checks your IP address and token when enabled. We keep request times and keyed IP or network prefix hashes for one hour, and send times and keyed address and capped domain hashes for 8 days.

## Other providers

- Cloudflare Email Service sends beta confirmation mail. Cloudflare Turnstile checks beta signups when enabled.
- Google, Mozilla, Apple or Microsoft deliver browser alerts. We store endpoints and any encryption keys. With keys we encrypt the request ID. Otherwise the notice is empty. Delivery time is capped at five minutes.
- Unsubscribing deletes the subscription. Sign-out tries to unsubscribe. Delivery removes missing or expired endpoints (404 or 410) and clears unlinked subscriptions before sending. Registration clears revoked accounts’ subscriptions and keeps the ten newest across the service. Otherwise we keep the subscription until you ask us to delete it.
- Sentry traces and error reports can contain model and tool names, timings and token counts. Recording of model and tool inputs and outputs is disabled.
- OpenRouter and the selected model provider process instructions, conversation and tool results including request IDs. The agent holds receipts in memory and sends a placeholder.
- After redemption Stripe can receive the euro amount, recipient, request and agent IDs and a test payment method.

Some providers are in the United States. Transfers rely on providers’ standard safeguards such as the EU-US Data Privacy Framework or standard contractual clauses.

## Controller and rights

Yiğit Tanrıverdi runs PulseGate as a private individual at Aronsstraße 73, 12057 Berlin, Germany. Gateweave is not a registered company yet.

You can request access, correction, deletion, restriction or portability, object to processing and withdraw consent at any time. Email privacy@gateweave.com and include your approver name. We answer within one month. We may ask for passkey sign-in to verify identity. We never ask for a password or ID document. You can complain to the Berliner Beauftragte für Datenschutz und Informationsfreiheit.

Before public launch we will review GDPR Art. 9 and BIPA and complete a data protection impact assessment (DPIA). We will set a maximum period for every record that has no automatic deletion, delete those records automatically, and update this page.
