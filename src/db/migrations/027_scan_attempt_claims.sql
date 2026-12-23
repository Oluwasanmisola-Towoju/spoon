-- One worker at a time may run an attempt, so a duplicate cannot spend the budget or close
-- the scan while that worker is still reading from GitHub. The claim expires if it dies.
ALTER TABLE secret_scans ADD COLUMN attempt_owner uuid, ADD COLUMN attempt_expires_at timestamptz;

-- repair_attempt now means the last attempt recovery authorizes, so an interrupted repair can resume.
COMMENT ON COLUMN secret_scans.repair_attempt IS 'Last attempt number authorized by advisory recovery';
