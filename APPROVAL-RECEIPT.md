# Gateweave approval receipt v1

A receipt records a successful approval for one exact action and executor. The
executor must redeem it with the issuer before acting. Rejections produce no
receipt. This is a proposed shared profile for PulseGate, Track and Guard.

## PulseGate staging executor rule

High-risk receipts must carry presence. Executors must require the signed
`presence` claim for critical actions, EUR payments or refunds of €100 or more,
and any request marked `requirePresence`. Determine the tier from the validated
action and request policy. Reject `practice: true` for real actions. Use
`node scripts/verify-receipt.mjs <receipt-file> --require-presence` to check
the claim before single-use redemption.

## Token

The issuer signs a compact JWT using Ed25519. The protected header contains
`alg: "Ed25519"`, `typ: "gateweave-approval-v1+jwt"` and a nonempty `kid`.
The executor configures the trusted issuer, its HTTPS JWKS URL and the audience.
The JWKS publishes public signing keys only, with distinct key IDs per issuer.
Keep retired, uncompromised public keys available through their last receipt's
expiry. A revoked key must cease to be trusted immediately.
[RFC 7517](https://www.rfc-editor.org/rfc/rfc7517) ·
[RFC 7519](https://www.rfc-editor.org/rfc/rfc7519) ·
[RFC 8725](https://www.rfc-editor.org/rfc/rfc8725) ·
[RFC 9864](https://www.rfc-editor.org/rfc/rfc9864)

| Claim | Value |
| --- | --- |
| `iss` | Exact configured HTTPS issuer identifier, specific to the environment |
| `sub` | Issuer-assigned opaque reference to the authenticated approver |
| `aud` | One exact executor identity as a string |
| `act` | Lowercase SHA-256 hex of the canonical action |
| `method` | `passkey`, `passkey+presence`, or `track` |
| `jti` | Unique receipt ID within the issuer |
| `iat`, `exp` | Whole UTC epoch seconds. Expiry is later than issuance, at most 120 seconds later and at or before the underlying approval expires |

`passkey` attests user verification. `passkey+presence` additionally attests
the issuer's live presence signal. `track` attests an authorized human's
revision-bound Track approval. The executor checks the approver and evidence
method its policy accepts for the action. Keep emails, biometrics, raw action
inputs and the raw token out of receipt logs.

## Action and redemption

The issuer and executor independently hash the UTF-8 bytes of the same
canonical JSON object `{ "tool": <name>, "args": <object> }`. The issuer hashes
the exact instruction presented for approval. The executor derives the object
from the validated instruction it will execute, with every execution-relevant
field. Reject duplicate JSON names at ingress and apply the tool's number
precision rules before canonicalization. [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)

The issuer commits an immutable link from each receipt ID to the source
approval ID before signing, with at most one receipt per approval decision.
The executor uses only the configured issuer's keys and requires the exact
token type, algorithm, audience and action digest. It rejects missing claims,
future issuance, expiry and evidence outside policy.

The issuer authenticates the executor and atomically consumes the matching
unused receipt. The same consistency boundary must check that the exact
source approval, including its pinned revision where applicable, is still
eligible, unexpired and unrevoked. A replacement approval cannot validate a
receipt bound to an earlier one. Only successful consumption permits
execution. A failure after consumption requires a fresh approval.

## First adapter and compatibility

[Track's revision-bound approval](https://github.com/gateweavehq/track/pull/519)
binds the workspace, issue, exact issue version, lane and binding. Preserve
Track's live revision and revocation checks when adapting its approval to this
profile. The example uses these values in a `track.dispatch` action:

```json
{"args":{"bindingId":"binding-1","issueId":"issue-1","issueVersion":7,"lane":"review","workspaceId":"workspace-1"},"tool":"track.dispatch"}
```

The example action digest is
`8399c1b7e366242c24d6448a9c1ad371fcd8aa7b59af29dd2a122f89cfbe176e`.

PulseGate's deployed staging profile uses `pulsegate-approval+jwt` and omits
`sub` and `method`. Migrate an issuer and its consumer together to v1.
