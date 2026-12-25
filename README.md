<p align="center"><img src="logo-wordmark.svg" alt="PulseGate" width="360"></p>

# PulseGate by Gateweave

**Agents propose. A live human approves.**

PulseGate adds a step-up approval for AI agents. A person approves one exact
action with a passkey that verifies the user. The server records the approval
atomically and signs a short-lived receipt that the executor can redeem only
once. Staging requires a live check using SmartSpectra for selected proposals.
The Electron companion defaults to mock mode. Simulation cannot satisfy a required check.

## Judge quickstart (one computer, real camera)

Use Windows x64 for the SmartSpectra native runtime, Node 22.12+, Bun 1.5, a
webcam, a passkey-capable browser and a SmartSpectra API key. In the repo root, put
`SMARTSPECTRA_API_KEY=your-key` in `.env`. Setup preserves it and replaces
the companion key and staging URL with local values. Use fresh PowerShell
terminals without exported PulseGate settings.

**Terminal 1** installs the dependencies and starts the local Worker.
Setup uses npx to fetch Wrangler and applies migrations only to local D1.

```powershell
bun install --frozen-lockfile
bun x install-electron
node scripts/local-demo.mjs
bun run dev:local
```

Once the Worker is ready, open the private invite printed by setup.
Register a passkey on `http://localhost:8787` and keep that browser signed in.
After signing in locally, run `bun run seed:local` to add sample requests, rules and history to local D1.
Run it again to refresh the sample. It replaces only rows with IDs starting with `seed-`.

**Terminal 2** links the companion to your passkey account and launches it.

```powershell
node scripts/local-demo.mjs --link
bun run start
```

**Terminal 3** proposes a simulated €4,900 payment. No money moves.

```powershell
$env:PULSEGATE_STAGING_URL='http://localhost:8787'
node demo-agent.mjs --staging --key-file .local-demo/executor.key --amount 4900 --to vendor@gateweave.com
```

Review the payment in the companion, select **Use real camera measurement**
and choose **Start check**. The camera opens only after you consent with
**Continue**. Follow the prompts to check for a live presence signal.
Video stays on the computer. After an accepted check, open the approval
page in the same browser and approve with your passkey. Terminal 3 should
print `Simulated payment redeemed.` Mock mode needs no API key and cannot
satisfy this payment’s live check.

To start over, stop the Worker, save any needed `.env` backups elsewhere, then delete `.local-demo/` and `staging/.wrangler/state`.

## Status

The public Worker ([worker/index.ts](worker/index.ts)) still returns HTTP 503
for challenge, verification, redemption and key discovery.

The staging Worker ([worker/staging.mts](worker/staging.mts)) runs the full
passkey flow. The companion presence path needs migrations through 0022, a companion key
linked to the enrolled approver and that approver’s signed-in browser.
See [agent handoff](staging/README.md#agent-handoff). Agents can propose EUR test payments and
collect a single-use receipt after browser approval.
The test payment is simulated and moves no money.
[Hosted staging](https://pulse-staging.gateweave.com/)

## MCP clients

Connect over Streamable HTTP to `https://pulse-staging.gateweave.com/mcp`.
Send `Authorization: Bearer <agent key>` with the key issued by the operator
for your agent. Set a descriptive `User-Agent` such as `AcmeConnector/1.0`.
Staging bot protection may reject a generic HTTP library default.

| Tool | Inputs |
| --- | --- |
| `request_payment_approval` | `amountMinor` (EUR cents), `recipient` (email), optional `requireHuman`, `requirePresence` |
| `request_human_approval` | `action`, `args`, optional `reason`, `requireHuman`, `requirePresence` |
| `get_approval_status` | `id`, optional `claim` (defaults to `true`) |
| `redeem_simulated_payment` | `id`, `receipt` |
| `redeem_approved_action` | `id`, `receipt` |

An approver’s rule may approve a small request immediately. Set
`requireHuman: true` on either request tool to require a person to approve
with a passkey. Set `requirePresence: true` on either tool or the REST
`/api/agent/propose` body to require the live check too. Critical actions
and EUR payments or refunds of €100 or more always require both. Poll with `claim: false` to read status and expiry without
taking the receipt. Once approved, call again with the default to claim it
once. Pass the single-use receipt directly to the executor for redemption
against the approved action digest.

High-risk receipts must carry presence. Executors must require the signed
`presence` claim for critical actions, EUR payments or refunds of €100 or more,
and any request marked `requirePresence`. Determine the tier from the validated
action and request policy. Reject `practice: true` for real actions. Use
`node scripts/verify-receipt.mjs <receipt-file> --require-presence` to check
the claim before single-use redemption.

## How it works

1. Review the proposal in the companion. For required checks, select real
   measurement. Each check and re-check asks for consent. Cancel leaves the
   request pending. Only after Continue does the companion open the camera. It waits up to
   six seconds for a forward-facing view at 24 fps or more before requesting
   a single-use nonce for a required live check. It checks for a live presence signal and prompts
   you through three timed steps. Hold still until the tone. For a turn,
   the arrow appears at the first tone. Follow it, then face forward at the
   second tone. For an eye step, close both eyes at the first tone and open
   them at the second. You have up to two seconds to start a turn, return
   or close your eyes, allowing for audio latency and time to reach the turn
   threshold. Reopen within 1.3 seconds. After a timing miss, the same step
   repeats automatically up to three times across the check, time permitting.
   The check stops after 45 seconds at most.
   The companion sends step names, sides, cue delays and reaction times as
   step metadata. Low attention pauses the
   check. Re-check after ten seconds or defer and leave the proposal pending.
   Choose **Head turns only (better with glasses)** near Start check to skip
   eye closure. Switching after an eye timing miss starts a new consent step.
   The companion remembers this choice on this computer.
   An accepted check gives up to 180 seconds (until the proposal expires at the latest) to open the approval page locally or scan
   the QR code on a phone signed in to the named account, review the action and approve with a passkey.
   When asked to hold, wait for “Release to approve” and lift your finger
   or release Space or Enter to start the passkey prompt.
2. The action digest is the lowercase SHA-256 hex of the UTF-8 bytes of the
   RFC 8785 canonical JSON object containing the tool name and arguments
   (`tool` and `args`). The executor recomputes it from the validated
   instruction it will execute. [Action digest code](shared/action.mjs)
3. For required checks the passkey challenge includes the digest and the
   accepted presence record’s ID and hash. After verifying the passkey, the server records the receipt, marks the
   challenge approved and updates the passkey counter in one D1 operation.
   [Issuance code](worker/issuance.ts) ·
   [Migration 0003](migrations/0003_atomic_approval_issuance.sql)
4. After D1 commits, the server signs an Ed25519 receipt bound to the action
   digest and executor. When required, its `presence` claim gives the method,
   ordered step names and server verification time. The receipt lasts at most 120 seconds.
   [Approval service](worker/approval.mts)
5. Redemption checks the signed receipt against the executor and action
   digest. A conditional database update consumes a matching, unused,
   unexpired receipt only once. [Redemption code](worker/receipts.ts)

See the [design notes](DESIGN.md) and the proposed
[shared approval receipt v1 profile](APPROVAL-RECEIPT.md) for PulseGate, Track
and Guard. Staging still uses the earlier `pulsegate-approval+jwt` profile.

## Layout

- `src/` holds the Electron companion.
- `worker/` holds the public and staging Workers and approval logic.
- `shared/` holds the action digest code.
- `migrations/` holds the D1 schema migrations.
- `staging/` holds the staging UI and local Worker config.
- `test/` holds the automated tests.
- [tests/attack-cases.md](tests/attack-cases.md) lists approval abuse cases.
- `web/` holds the public browser demo.
- `demo-agent.mjs` prints an example proposal and its digest.

## Develop

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run test
```

See the [staging guide](staging/README.md) for running the staging Worker locally.

### Run the Electron companion in mock mode

After the install above, download the Electron runtime. Mock mode
uses simulated signals and needs no camera, API key or credits.

```sh
bun x install-electron
bun run start
```

### Run the companion and demo agent against staging

Set these variables in the launching environment. The companion can also read
them from a local root `.env` file. Use an HTTPS staging origin reachable from
the phone, or `http://localhost:8787` for same-computer development.

```sh
export PULSEGATE_STAGING_URL='https://<staging-host>'
key_dir="$HOME/.config/pulsegate"
node demo-agent.mjs --staging --key-file "$key_dir/executor.key" --amount 12.34 --to vendor@gateweave.com
```

Launch the companion in a second terminal with the same staging URL and
`PULSEGATE_AGENT_KEY="$(cat "$HOME/.config/pulsegate/companion.key")" bun run start`.
Key provisioning is documented in [Hosted deploy](staging/README.md#hosted-deploy). The agent
waits for the receipt, checks its own action and redeems once. With no staging
configuration, the companion shows the local €240 request.

### SmartSpectra

On Windows x64, use Node 22.12 or later and Bun 1.5, and run `bun install --frozen-lockfile`
in the repo root to install SmartSpectra 3.5.0 and its native runtime.
Main reads `SMARTSPECTRA_API_KEY` from the launching environment or from
a local `.env` beside the root `package.json`. Restart the companion after
changing the environment. Keep credentials out of Git and distributed builds.

Run `bun run start`, select **Use real camera measurement**, then **Start check**.
Read the consent panel and choose **Continue** to open the camera.
The companion refuses known virtual camera labels before requesting a nonce.
For local testing, set both `PULSEGATE_DEBUG=1` and
`PULSEGATE_ALLOW_VIRTUAL_CAMERA=1`. A red badge appears when the override is used.
The companion displays signal quality and step instructions for up to
45 seconds. Cancel or close the window to end the check early. When
real measurement is unavailable, **Start check** can still run a labeled
simulation. In staging mode, the browser passkey completes approval.
The SmartSpectra software checks its license with Presage's servers; video and images never leave this computer. Telemetry is off. The companion requests no insights and caps each SDK session at 45 seconds to stay below the [documented 60-second automatic insight interval](https://presagetech.com/docs/smartspectra-sdk/llm-insights.md). The SDK does not document whether disabling telemetry disables automatic insights.

[Get a SmartSpectra API key](https://physiology.presagetech.com)

## Browser live check (optional server path)

This staging feature stays off until you bind `LIVE_CHECK`. A signed-in approver can choose **Check with this device's camera** without a companion. The browser checks availability with HEAD, asks for consent on each attempt and shows a preview. Your device frames your face and uploads the framed video. When the guide zooms out, this can include more of the camera view, with gray padding. If your browser cannot record the framed view, it uploads the full camera view instead. The on-device guide gives one framing or lighting hint at a time. A green preview border means the framing looks good. Hold still for one second to enable **Start** or for 1.5 seconds to start automatically. If the guide is unavailable, press **Start** manually. The browser records about 16 seconds of silent face video. You can keep your glasses on. Wait for the first tone and the bright arrow to turn. Hold until the second tone, then face the camera and hold still. The browser speaks the cues when speech is available. It stops the camera before uploading WebM or MP4 over HTTPS. The Worker issues a single-use challenge valid for up to 120 seconds and allows five starts and three submissions per approver per two minutes. Browser and companion attempts are independent. Starting one does not replace a pass or use an attempt on the other path.

The Worker must claim the nonce before it expires. A pass can arrive up to 180 seconds after that claim while the proposal is still pending and valid. The container allows 30 seconds for upload and 75 seconds total, including SDK shutdown. The Worker times out after 90 seconds. A busy response or timeout refunds the submission. A timeout releases the nonce for just one retry within its original lifetime. Busy responses leave it available. When the Worker signals a retry, the browser waits one second and resends the same clip once without reopening the camera.

A private Cloudflare Container decodes the entire clip into RAM with ffmpeg before feeding Presage SmartSpectra at 30 fps. It requires a live presence signal (a stable pulse or a breathing sample), one timed head turn and return, and at least one face landmark sample in 70% or more of the 250 ms intervals outside the turn and return window. Start turning 200 to 2,000 ms after the first tone. The passkey and receipt flow is the same as for a companion check. The method is `smartspectra-server`. The browser needs the cue times to play the tones, so a tampered client knows them in advance by design. A recording from an untrusted device cannot prove camera provenance. Approval still requires the approver’s passkey.

Run `bun run test` on Linux to exercise the MP4 path and crash cleanup with the fake SDK. These tests require tmpfs at `/dev/shm`. Other platforms exercise WebM only. The container clears its dedicated `/dev/shm/pulsegate-live` directory before listening.

The container processes clips in memory, including a temporary RAM file for seekable MP4 input. It clears its copy after processing. The Worker can retain the uploaded clip as described below. We do not archive landmarks or readings. Only measurements without video may reach Presage. Telemetry is off. Verify SDK traffic independently before launch. The Worker logs the outcome, rounded time coverage, frame count, device class, covered and total intervals (`bins`), landmark frame counts by second (`perSec`) and the browser's face detection share (`clientFace`, rounded to one decimal or `na`). It also logs video size (`srcW`, `srcH`), rotation, framing (`framed`), guide status (`guide`) and use of the default zoom (`defaultZoom`). It logs median face width as a fraction of camera width (`faceSize`, rounded to 0.05), whether exposure was adjusted (`exposure`, 0 or 1) and the pass used (`pass`, 1 or 2). Unavailable fields use `na`. If the face guide fails to load, we log a technical error category (`guideErr`) for the GPU and CPU delegates. It carries no personal data or error message. We log the rounded mean brightness of the first second excluding gray padding (`srcLuma`). The Worker records average brightness during canvas recording (`canvasLuma`), average decoded brightness each second (`lumaPerSec`), recording format (`recMime`) and the video probe error category (`probeErr`). The same fields go to Sentry Logs in the EU when enabled. The guide sends no images or boxes. The detection share and guide status are for logging only. Face size and default zoom help decide whether to retry. D1 also holds challenge and approval metadata, and the receipt identifies the method, step names and verification time. See [the draft privacy note](PRIVACY.md).

### Browser clip retention

Set these on the browser check Worker. Changes need no code edits.

| Setting | Staging example | Production today |
| --- | --- | --- |
| `CLIP_RETENTION_MODE` | `all` | `off` (default) |
| `CLIP_RETENTION_DAYS` | `30` | `30` (default, inactive) |
| Private R2 binding `CLIPS` | `pulse-gate-staging-clips` | Omit |

`off` discards every clip after processing. `all` keeps every clip with a verdict for debugging. For a future beta, bind a separate private bucket and select `optin` to offer an optional, unticked checkbox. Only a checked box sends `X-Keep-Clip: 1`. Unknown modes warn once per Worker isolate and fall back to `off`. Missing `CLIPS` also forces `off`. Use a whole number of days from 1 to 90. Invalid values fall back to 30.

In R2 bucket settings, add an object lifecycle rule for prefix `clips/` to delete objects 30 days after upload in staging. Match that age to the configured days as a backstop for the minute cron. When changing the period, account for existing objects before shortening the lifecycle rule. Keep the binding and cron until the bucket drains after switching off writes.

### Deploy to staging

Cloudflare Containers requires a Workers Paid plan. Budget for compute, memory, disk, network and Presage usage. The example runs one `standard-3` instance (2 vCPU, 8 GiB RAM, 16 GB disk), one analysis at a time, sleeping after two idle minutes. Keep outbound HTTPS enabled for Presage authorization and model downloads on every session.

1. Install dependencies with `bun install --frozen-lockfile` and use Docker with Linux amd64 support and a recent Wrangler 4. Merge the [commented staging example](staging/README.md#optional-browser-check) into a private staging config. Apply D1 migrations through 0022. 0022 gives every proposal its owner and fills it in for the existing ones; a pending proposal it cannot place expires.
2. Run the following from the root, replacing the config path and D1 database name with yours. Enter the key at the secret prompt. The Container class supplies it at runtime.

   ```sh
   wrangler d1 migrations apply pulse-staging --remote --config staging/wrangler.jsonc
   wrangler secret put SMARTSPECTRA_API_KEY --config staging/wrangler.jsonc
   bun run build:live
   docker build --platform linux/amd64 -t pulsegate-live live
   wrangler deploy --config staging/wrangler.jsonc
   wrangler containers list --config staging/wrangler.jsonc
   ```

3. Wrangler builds and pushes the image on deploy. Check a pending presence request on HTTPS, complete the tones and confirm with the passkey. Test both Safari MP4 and Chromium WebM before rollout. Verify that `/dev/shm` is tmpfs with at least 25 MiB free for MP4 and benchmark software Vulkan under load.

## Honest limits

The live presence signal cannot identify you or tell how well you are.
The passkey binds the result to the approver account and action. A modified
client or virtual camera can mislead the check. For companion checks the approval service receives
no frames or raw readings. Optional developer recording saves video, stills
and check logs locally. See PRIVACY.md.

## Founding Beta signup

`/beta` uses a separate public D1 database. Confirmed signups are counted in signup order. The first `BETA_SEATS` (200) hold seats and the next `BETA_RESERVES` (50) are reserves. The page shows no queue position. Pending signups also count toward capacity. Once full, new addresses join the interest list without mail. Hourly cleanup deletes interest entries after 90 days. When someone leaves, their address is deleted and the queue moves up. Unconfirmed signups expire 48 hours after the last confirmation mail, or after signup if no mail was sent. Cleanup runs hourly and on signup.

The Worker sends transactional confirmation mail from PulseGate <beta@gateweave.com> to the trimmed address as entered. It keeps the first spelling on the signup row. Duplicate detection and the limit of three confirmations in seven days use a keyed hash of the lowercase address without the local part’s `+tag`. Gmail and Googlemail addresses also ignore dots in the local part and share the domain `gmail.com`.

### Security notes

- Rolling mail limits default to 100 per hour across all recipients (`BETA_MAIL_HOURLY`), 500 per day (`BETA_MAIL_DAILY`) and 10 per hour (`BETA_MAIL_DOMAIN_HOURLY`) and 30 per day (`BETA_DOMAIN_DAILY`) per registrable domain. Set positive integers to override them. The consumer providers in `exemptDomains` in `worker/public.mts` are exempt only from the domain limit.
- The Worker uses keyed hashes to limit requests to five per hour per IPv4 address or IPv6 /64 and twenty per hour per IPv6 /48.
- Response timing can reveal whether a request sent mail. An attacker can use all three sends for someone else's address and lock them out for up to seven days. Email support@gateweave.com for help.

### Deployment

Keep the real configuration outside the repo or in the ignored `wrangler.public.jsonc`. The commands below assume a copy of `wrangler.public.example.jsonc` at that ignored path in the repo root.

1. Run `bun run build:site`. Wrangler serves the built `site/` directory directly.
2. Create D1 with `npx wrangler d1 create pulse-gate-beta` and put the database ID in the real config.
3. Apply `migrations-public/` with `npx wrangler d1 migrations apply BETA_DB --remote --config wrangler.public.jsonc`.
4. Set a strong random secret with `npx wrangler secret put BETA_HASH_KEY --config wrangler.public.jsonc`.
5. Onboard and verify `gateweave.com` as a sending domain in Cloudflare Email Service for the `EMAIL` binding.
6. **Enable Cloudflare Turnstile before public traffic (recommended).** In the Cloudflare dashboard, open Turnstile, choose Add widget, add `pulse.gateweave.com` as the hostname, choose Managed and create the widget. Copy its public sitekey into `vars.TURNSTILE_SITEKEY` in the real config. Run `npx wrangler secret put TURNSTILE_SECRET --config wrangler.public.jsonc` and paste the widget secret at the prompt. The check stays off unless both values are set.
7. Deploy with `npx wrangler deploy --config wrangler.public.jsonc`.
