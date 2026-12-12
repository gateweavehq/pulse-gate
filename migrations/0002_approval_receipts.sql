CREATE TABLE approval_receipts (
  jti TEXT PRIMARY KEY NOT NULL CHECK (length(jti) > 0),
  challenge_id TEXT NOT NULL UNIQUE REFERENCES challenges(id),
  audience TEXT NOT NULL CHECK (length(audience) > 0),
  action_hash TEXT NOT NULL CHECK (
    length(action_hash) = 64 AND action_hash NOT GLOB '*[^0-9a-f]*'
  ),
  issued_at INTEGER NOT NULL CHECK (issued_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  consumed_at INTEGER CHECK (consumed_at >= issued_at AND consumed_at < expires_at)
) STRICT;
