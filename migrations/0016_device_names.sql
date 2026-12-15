ALTER TABLE approval_passkeys ADD COLUMN created_at INTEGER;
ALTER TABLE approval_passkeys ADD COLUMN last_used_at INTEGER;
ALTER TABLE approval_passkeys ADD COLUMN label TEXT;

ALTER TABLE staging_sessions ADD COLUMN last_seen_at INTEGER;
ALTER TABLE staging_sessions ADD COLUMN user_agent_label TEXT;
