-- The base the requesting event reported. A worker may complete the row only for this comparison.
-- Existing rows have no requirement and keep accepting the base GitHub reports.
ALTER TABLE secret_scans ADD COLUMN requested_base_sha TEXT;
