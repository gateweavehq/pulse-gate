CREATE TABLE staging_agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

ALTER TABLE staging_proposals ADD COLUMN agent_id TEXT;
