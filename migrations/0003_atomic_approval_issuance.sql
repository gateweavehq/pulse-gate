CREATE TABLE approval_passkeys (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
  user_handle TEXT NOT NULL CHECK (length(user_handle) > 0),
  public_key TEXT NOT NULL CHECK (length(public_key) > 0),
  counter INTEGER NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
  revoked_at INTEGER
) STRICT;

ALTER TABLE challenges ADD COLUMN approval_credential_id TEXT REFERENCES approval_passkeys(id);
ALTER TABLE challenges ADD COLUMN approval_audience TEXT;
CREATE UNIQUE INDEX approval_challenges_nonce
ON challenges(nonce) WHERE approval_credential_id IS NOT NULL;

ALTER TABLE approval_receipts ADD COLUMN credential_id TEXT REFERENCES approval_passkeys(id);
ALTER TABLE approval_receipts ADD COLUMN verified_counter INTEGER CHECK (
  (credential_id IS NULL AND verified_counter IS NULL)
  OR (credential_id IS NOT NULL AND verified_counter IS NOT NULL AND verified_counter BETWEEN 0 AND 4294967295)
);

CREATE TRIGGER commit_approval_receipt
AFTER INSERT ON approval_receipts
WHEN NEW.credential_id IS NOT NULL
BEGIN
  UPDATE challenges SET status = 'approved'
  WHERE id = NEW.challenge_id AND status = 'pending'
    AND approval_credential_id = NEW.credential_id
    AND approval_audience = NEW.audience AND action_hash = NEW.action_hash
    AND created_at <= NEW.issued_at AND expires_at > NEW.issued_at;

  SELECT RAISE(ABORT, 'Approval challenge is unavailable') WHERE changes() <> 1;

  UPDATE approval_passkeys SET counter = NEW.verified_counter
  WHERE id = NEW.credential_id AND revoked_at IS NULL
    AND (counter < NEW.verified_counter OR (counter = 0 AND NEW.verified_counter = 0));

  SELECT RAISE(ABORT, 'Approval credential is unavailable') WHERE changes() <> 1;
END;
