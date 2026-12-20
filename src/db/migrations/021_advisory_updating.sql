-- True while a comment may already show a result that PostgreSQL has not recorded as finished.
ALTER TABLE pull_request_warnings ADD COLUMN updating BOOLEAN NOT NULL DEFAULT FALSE;
