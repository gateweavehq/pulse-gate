CREATE TABLE staging_approvers (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

ALTER TABLE approval_passkeys ADD COLUMN approver_id TEXT REFERENCES staging_approvers(id);
ALTER TABLE approval_receipts ADD COLUMN approver_id TEXT REFERENCES staging_approvers(id);
ALTER TABLE staging_push_subscriptions ADD COLUMN approver_id TEXT REFERENCES staging_approvers(id);

INSERT INTO staging_approvers (id, name, created_at)
SELECT DISTINCT user_handle, 'existing approver', unixepoch() * 1000 FROM approval_passkeys;
UPDATE approval_passkeys SET approver_id = user_handle;

CREATE TABLE staging_invites (
  code_hash TEXT PRIMARY KEY NOT NULL,
  approver_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
) STRICT;
ALTER TABLE staging_enrollments ADD COLUMN invite_hash TEXT REFERENCES staging_invites(code_hash);

CREATE TABLE staging_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  approver_id TEXT NOT NULL REFERENCES staging_approvers(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

CREATE TABLE staging_signins (
  id TEXT PRIMARY KEY NOT NULL,
  challenge TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TRIGGER record_approval_owner AFTER INSERT ON approval_receipts
WHEN NEW.credential_id IS NOT NULL
BEGIN
  UPDATE approval_receipts SET approver_id =
    (SELECT approver_id FROM approval_passkeys WHERE id = NEW.credential_id)
  WHERE jti = NEW.jti;
END;
