-- The requested base once GitHub has shown it live. A different base after that is a real retarget
-- rather than a delayed read, so any later worker may follow it.
ALTER TABLE secret_scans ADD COLUMN confirmed_base_sha TEXT;
