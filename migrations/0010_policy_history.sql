CREATE TABLE staging_policy_rules (
  id TEXT PRIMARY KEY,
  approver_id TEXT NOT NULL,
  action TEXT NOT NULL,
  max_amount_minor INTEGER,
  daily_limit_minor INTEGER,
  agent_id TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX staging_policy_active ON staging_policy_rules(action, approver_id) WHERE revoked_at IS NULL;

ALTER TABLE staging_proposals ADD COLUMN decided_by TEXT;
ALTER TABLE staging_proposals ADD COLUMN decided_at INTEGER;
CREATE INDEX staging_policy_usage ON staging_proposals(decided_by, decided_at);
