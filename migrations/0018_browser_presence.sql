-- Only create this inert FK target on first use. It can never sign in.
CREATE TRIGGER reserve_browser_agent BEFORE INSERT ON staging_presence
WHEN NEW.agent_id = 'browser-live'
BEGIN
  INSERT INTO staging_agents (id, name, key_hash, created_at, revoked_at)
  VALUES ('browser-live', 'browser-live', 'disabled', 0, 0) ON CONFLICT(id) DO NOTHING;
END;

ALTER TABLE staging_presence ADD COLUMN schedule TEXT;
ALTER TABLE staging_presence ADD COLUMN timeout_retried INTEGER NOT NULL DEFAULT 0;
CREATE INDEX browser_attempts ON staging_presence(approver_id, agent_id, created_at);
CREATE TABLE live_limits (
  approver_id TEXT PRIMARY KEY REFERENCES staging_approvers(id),
  since INTEGER NOT NULL, attempts INTEGER NOT NULL
) STRICT;

DROP VIEW current_presence;
CREATE VIEW current_presence AS
SELECT r.* FROM staging_presence r
JOIN staging_companions d ON d.agent_id = r.agent_id AND d.approver_id = r.approver_id
JOIN staging_agents k ON k.id = d.agent_id AND k.name = 'companion' AND k.revoked_at IS NULL
WHERE NOT EXISTS (SELECT 1 FROM staging_presence newer
  WHERE newer.proposal_id = r.proposal_id AND newer.agent_id = r.agent_id AND newer.rowid > r.rowid)
UNION ALL
SELECT r.* FROM staging_presence r
WHERE r.agent_id = 'browser-live' AND NOT EXISTS (SELECT 1 FROM staging_presence newer
  WHERE newer.proposal_id = r.proposal_id AND newer.agent_id = r.agent_id
    AND newer.approver_id = r.approver_id AND newer.rowid > r.rowid);
