# PulseGate overview

Agents propose. A live human approves.

PulseGate adds a step-up approval for AI agents. A person approves one exact action with a
passkey that verifies the user. The server records the approval atomically and signs a short-lived
receipt that the executor can redeem only once. For selected proposals, staging can require a live
presence check using SmartSpectra before the approval; a simulation cannot satisfy a required check.

## What an agent can do

Agents connect over Streamable HTTP to the MCP endpoint with a bearer key the operator issues.
The tools are `request_payment_approval`, `request_human_approval`, `get_approval_status`,
`redeem_simulated_payment` and `redeem_approved_action`. An approver's rule may approve a small
request immediately; `requireHuman: true` requires a person to approve with a passkey, and
`requirePresence: true` requires the live check too. Critical actions and EUR payments or refunds
of €100 or more always require both.

## How an approval works

1. The person reviews the proposal in the companion. When a live check is required, the camera
   opens only after consent, video stays on the computer, and an accepted check gives a short
   window to approve with a passkey, locally or on a phone signed in to the named account.
2. The action digest is the lowercase SHA-256 hex of the RFC 8785 canonical JSON object containing
   the tool name and arguments. The executor recomputes it from the validated instruction it will
   execute.
3. After verifying the passkey, the server records the receipt, marks the challenge approved and
   updates the passkey counter in one D1 operation.
4. The server then signs an Ed25519 receipt bound to the action digest and executor. The receipt
   lasts at most 120 seconds.
5. Redemption checks the signed receipt against the executor and action digest, and a conditional
   database update consumes a matching, unused, unexpired receipt only once.

## Status

The public Worker still returns HTTP 503 for challenge, verification, redemption and key
discovery. The staging Worker runs the full passkey flow, and EUR test payments against staging
are simulated and move no money. The [README](../README.md) has the layout of the repository, the
demo agent and the development commands.
