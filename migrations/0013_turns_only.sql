ALTER TABLE staging_presence ADD COLUMN turns_only INTEGER NOT NULL DEFAULT 0 CHECK (turns_only IN (0, 1));
