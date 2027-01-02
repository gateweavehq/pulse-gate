-- Demo door: one visitor approves one simulated action. Kept apart from proposals and approvers.
CREATE TABLE demo_requests (
  id TEXT PRIMARY KEY NOT NULL,
  link_hash TEXT NOT NULL UNIQUE,
  network TEXT NOT NULL,
  args_json TEXT NOT NULL,
  action_hash TEXT NOT NULL CHECK (length(action_hash) = 64),
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'collected')),
  enroll_challenge TEXT,
  enrolled INTEGER NOT NULL DEFAULT 0 CHECK (enrolled IN (0, 1)),
  challenge_id TEXT,
  receipt TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
) STRICT;
CREATE INDEX demo_requests_network ON demo_requests(network, created_at);
CREATE INDEX demo_requests_created ON demo_requests(created_at);

CREATE TABLE demo_passkeys (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE demo_days (
  day INTEGER PRIMARY KEY NOT NULL,
  requests INTEGER NOT NULL CHECK (requests > 0)
) STRICT;
