-- Recovery authorizes exactly the next attempt without resetting the scan's history.
ALTER TABLE secret_scans ADD COLUMN repair_attempt integer;
