CREATE TABLE beta_interest (
  email_hash TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  src TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'interest' CHECK (status = 'interest')
);

CREATE INDEX beta_interest_created ON beta_interest(created_at);
