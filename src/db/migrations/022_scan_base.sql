-- Existing results have unknown bases. Recheck them on the next qualifying delivery.
ALTER TABLE secret_scans ADD COLUMN base_sha TEXT;
