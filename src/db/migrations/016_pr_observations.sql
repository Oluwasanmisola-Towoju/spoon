-- Even an event ignored by stats can supersede a queued advisory.
CREATE TABLE pr_advisory_observations (
    github_id bigint PRIMARY KEY,
    source_updated_at timestamptz NOT NULL
);
