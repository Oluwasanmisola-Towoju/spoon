-- Track GitHub writes independently of whether the webhook's stats were stored.
ALTER TABLE webhook_deliveries
    ADD COLUMN warning_outcome TEXT,
    ADD COLUMN warning_detail TEXT;

-- Commit the claim before calling GitHub. An unconfirmed claim survives process crashes.
CREATE TABLE pull_request_warnings (
    repository_github_id BIGINT NOT NULL,
    pull_request_number INTEGER NOT NULL,
    marker TEXT NOT NULL,
    posted BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (repository_github_id, pull_request_number, marker)
);
