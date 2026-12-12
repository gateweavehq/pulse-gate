CREATE TABLE staging_proposals (
  id TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','redeemed','expired')),
  challenge_id TEXT UNIQUE REFERENCES challenges(id) DEFERRABLE INITIALLY DEFERRED,
  token TEXT,
  token_taken_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX staging_proposals_pending ON staging_proposals(status, expires_at);

CREATE TRIGGER reject_staging_proposal AFTER UPDATE OF status ON challenges
WHEN NEW.status = 'rejected'
BEGIN
  UPDATE staging_proposals SET status = 'rejected'
  WHERE challenge_id = NEW.id AND action_hash = NEW.action_hash AND status = 'pending';
END;

CREATE TRIGGER redeem_staging_proposal AFTER UPDATE OF consumed_at ON approval_receipts
WHEN NEW.consumed_at IS NOT NULL
BEGIN
  UPDATE staging_proposals SET status = 'redeemed', token = NULL
  WHERE challenge_id = NEW.challenge_id AND action_hash = NEW.action_hash AND status = 'approved';
END;
