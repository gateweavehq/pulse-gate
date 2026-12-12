CREATE TABLE staging_enrollments (
  id TEXT PRIMARY KEY NOT NULL,
  challenge TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
) STRICT;
