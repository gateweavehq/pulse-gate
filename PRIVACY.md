# PulseGate privacy & consent (draft)

The public page is `web/privacy.html` (pulse.gateweave.com/privacy). Keep the two in step. Not legal advice.

- Manual approval uses a passkey in the browser and does not require a camera. Rules the user configures can approve eligible actions automatically.
- The companion's optional presence check is started by the user, asks for video only (no microphone) and passes frames to the SmartSpectra SDK locally. Frames and readings are not sent to the approval service. SmartSpectra telemetry is disabled; the SDK's own network traffic is still to be verified before launch.
- Optional developer recording saves video, frames, pulse readings, breathing readings when the SDK supplies them, and diagnostic logs locally, with no automatic deletion.
- The service stores the proposed action and arguments, summary, action hash, timestamps and status, the agent's reason if supplied, any decision and receipt details, passkey public credentials, challenges and sessions (Cloudflare Workers, D1, Durable Objects). IP addresses are used for rate limits. Expiry is not deletion.
- Push subscriptions (browser push services), Sentry traces (no model/tool inputs or outputs), OpenRouter for the optional demo agent and Stripe test mode are outside providers; their legal role is still to be classified.
- Controller, contact, legal bases, retention periods and data subject rights: to settle with a lawyer. GDPR Art. 9 / BIPA review and DPIA before public launch.
