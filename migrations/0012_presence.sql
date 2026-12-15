ALTER TABLE staging_proposals ADD COLUMN require_presence INTEGER NOT NULL DEFAULT 0 CHECK (require_presence IN (0,1));

-- Provision alongside the existing per-device key. Shared legacy keys cannot attest.
CREATE TABLE staging_companions (
  agent_id TEXT PRIMARY KEY REFERENCES staging_agents(id),
  approver_id TEXT NOT NULL REFERENCES staging_approvers(id)
) STRICT;

CREATE TABLE staging_presence (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES staging_proposals(id),
  action_hash TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES staging_agents(id),
  approver_id TEXT NOT NULL REFERENCES staging_approvers(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  result_json TEXT,
  result_hash TEXT
) STRICT;
CREATE INDEX presence_lookup ON staging_presence(proposal_id, approver_id, used_at DESC);
ALTER TABLE challenges ADD COLUMN presence_id TEXT REFERENCES staging_presence(id);
ALTER TABLE challenges ADD COLUMN presence_hash TEXT;

-- Run in the same statement as 0003's counter and challenge transition.
CREATE TRIGGER require_accepted_presence BEFORE INSERT ON approval_receipts
WHEN EXISTS (SELECT 1 FROM staging_proposals WHERE challenge_id = NEW.challenge_id AND require_presence = 1)
AND NOT EXISTS (
  SELECT 1 FROM staging_proposals s JOIN challenges c ON c.id = s.challenge_id
  JOIN staging_presence r ON r.id = c.presence_id AND r.result_hash = c.presence_hash
  JOIN approval_passkeys p ON p.id = NEW.credential_id AND p.approver_id = r.approver_id
  JOIN staging_approvers a ON a.id = r.approver_id AND a.revoked_at IS NULL
  WHERE c.id = NEW.challenge_id AND s.status = 'pending' AND s.expires_at > NEW.issued_at
    AND r.proposal_id = s.id AND r.action_hash = s.action_hash AND s.action_hash = NEW.action_hash
    AND r.used_at <= NEW.issued_at AND r.expires_at > NEW.issued_at
)
BEGIN
  SELECT RAISE(IGNORE);
END;
