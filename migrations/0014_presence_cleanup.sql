-- Receipt insertion has already verified and signed the presence claim by
-- the time approval changes status. This also covers trigger-driven redemption.
CREATE TRIGGER clear_completed_presence AFTER UPDATE OF status ON staging_proposals
WHEN NEW.status <> 'pending'
BEGIN
  DELETE FROM staging_presence WHERE proposal_id = NEW.id;
END;

-- Deleting attempts clears any challenge reference via ON DELETE SET NULL.
CREATE INDEX challenge_presence ON challenges(presence_id);
