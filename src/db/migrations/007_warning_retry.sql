-- A rejected request can release its claim, but only after GitHub's cooldown.
ALTER TABLE pull_request_warnings
    ADD COLUMN state TEXT NOT NULL DEFAULT 'sending' CHECK (state IN ('ready', 'sending', 'posted', 'failed')),
    ADD COLUMN retry_at TIMESTAMPTZ;

UPDATE pull_request_warnings SET state = 'posted' WHERE posted;
ALTER TABLE pull_request_warnings DROP COLUMN posted;
