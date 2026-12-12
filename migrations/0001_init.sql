-- PulseGate D1 schema (skeleton)
CREATE TABLE IF NOT EXISTS challenges (
  id TEXT PRIMARY KEY,
  action_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  nonce TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | expired
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  token TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL REFERENCES challenges(id),
  action_hash TEXT NOT NULL,
  used_at INTEGER, -- single-use: set on redemption
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  challenge_id TEXT,
  event TEXT NOT NULL, -- created | verified | rejected | redeemed
  detail TEXT,         -- JSON signal summary only; never video/vitals raw
  created_at INTEGER NOT NULL
);
