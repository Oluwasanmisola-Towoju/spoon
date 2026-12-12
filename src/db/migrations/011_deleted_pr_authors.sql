-- A closure still needs to suppress stale advisories when GitHub no longer includes the author.
ALTER TABLE pull_requests ALTER COLUMN forker_id DROP NOT NULL;
