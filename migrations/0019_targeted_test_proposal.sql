-- Staging-only test proposals addressed to one approver. NULL keeps the shared queue behaviour.
ALTER TABLE staging_proposals ADD COLUMN target_approver_id TEXT REFERENCES staging_approvers(id);
