CREATE TABLE beta_signups (
  id TEXT UNIQUE,
  email TEXT,
  email_hash TEXT NOT NULL,
  src TEXT,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  left_at INTEGER,
  position INTEGER NOT NULL,
  mail_sent_at INTEGER,
  mail_attempt_at INTEGER,
  mail_error_at INTEGER,
  confirm_token_hash TEXT,
  leave_token_hash TEXT
);

CREATE UNIQUE INDEX beta_active_email ON beta_signups(email_hash) WHERE left_at IS NULL;
CREATE UNIQUE INDEX beta_position ON beta_signups(position);

CREATE INDEX beta_pending ON beta_signups(COALESCE(mail_sent_at, created_at)) WHERE confirmed_at IS NULL AND left_at IS NULL;

CREATE TABLE beta_rate_events (ip_hash TEXT NOT NULL, prefix_hash TEXT, created_at INTEGER NOT NULL);
CREATE INDEX beta_rate_ip ON beta_rate_events(ip_hash, created_at);
CREATE INDEX beta_rate_time ON beta_rate_events(created_at);
CREATE INDEX beta_rate_prefix ON beta_rate_events(prefix_hash, created_at) WHERE prefix_hash IS NOT NULL;

CREATE TABLE beta_mail_log (email_hash TEXT NOT NULL, domain_hash TEXT, sent_at INTEGER NOT NULL);
CREATE INDEX beta_mail_address ON beta_mail_log(email_hash, sent_at);
CREATE INDEX beta_mail_domain ON beta_mail_log(domain_hash, sent_at) WHERE domain_hash IS NOT NULL;
CREATE INDEX beta_mail_time ON beta_mail_log(sent_at);

-- Start the cooldown only when the Worker actually reserves a send.
CREATE TRIGGER beta_mail_attempt AFTER INSERT ON beta_mail_log
BEGIN
  UPDATE beta_signups SET mail_attempt_at = NEW.sent_at
  WHERE email_hash = NEW.email_hash AND left_at IS NULL;
END;
