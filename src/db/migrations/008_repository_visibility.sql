-- Preserve a private observation even before a repository has been backfilled.
CREATE TABLE repository_widget_visibility (
    repository_github_id BIGINT PRIMARY KEY,
    private_observed_at TIMESTAMPTZ
);
