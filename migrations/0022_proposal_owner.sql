-- Every proposal belongs to exactly one approver. Delivery, listings, reads and decisions are scoped to it.
ALTER TABLE staging_proposals ADD COLUMN owner_approver_id TEXT REFERENCES staging_approvers(id);

-- Backfill: the targeted approver, else the proposing agent's linked approver. Decided rows that are still
-- ownerless fall back to the approver who decided them, so their History stays with that account.
UPDATE staging_proposals SET owner_approver_id = coalesce(
  target_approver_id,
  (SELECT c.approver_id FROM staging_companions c WHERE c.agent_id = staging_proposals.agent_id),
  (SELECT r.approver_id FROM approval_receipts r WHERE r.challenge_id = staging_proposals.challenge_id),
  (SELECT r.approver_id FROM staging_policy_rules r WHERE 'policy:' || r.id = staging_proposals.decided_by),
  (SELECT a.id FROM staging_approvers a WHERE a.id = staging_proposals.decided_by)
) WHERE owner_approver_id IS NULL;

-- Nothing ownerless stays decidable.
UPDATE staging_proposals SET status = 'expired' WHERE status = 'pending' AND owner_approver_id IS NULL;

-- D1 cannot add NOT NULL to an existing column. Refuse ownerless new rows instead.
CREATE TRIGGER require_proposal_owner BEFORE INSERT ON staging_proposals
WHEN NEW.owner_approver_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'proposal owner required');
END;

CREATE INDEX staging_proposals_owner ON staging_proposals(owner_approver_id, status, expires_at);
CREATE INDEX staging_push_subscriptions_approver ON staging_push_subscriptions(approver_id, created_at);
