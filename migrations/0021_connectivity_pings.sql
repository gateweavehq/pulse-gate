-- Staging connectivity ping dispatches. One per approver and flag nonce within 24 hours.
-- The approver ID is stored only as a SHA-256 hash. result is 'sending' until the push service answers.
CREATE TABLE staging_connectivity_pings (
  approver_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  result TEXT NOT NULL
) STRICT;
CREATE INDEX staging_connectivity_pings_approver ON staging_connectivity_pings(approver_hash, nonce, sent_at);
