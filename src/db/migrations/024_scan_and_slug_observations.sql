-- A queued delivery must not evict a repository observed after its receipt.
ALTER TABLE repositories ADD COLUMN slug_observed_at timestamptz;
UPDATE repositories SET slug_observed_at = updated_at;
ALTER TABLE repositories ALTER COLUMN slug_observed_at SET DEFAULT clock_timestamp(),
    ALTER COLUMN slug_observed_at SET NOT NULL;

-- Title changes and REST stats refreshes cannot advance scan ordering.
ALTER TABLE secret_scan_pull_requests ADD COLUMN comparison_updated_at timestamptz;

-- Each dispatched edit survives loss of its worker's transaction independently.
CREATE TABLE secret_advisory_edits (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    repository_github_id bigint NOT NULL,
    pull_request_number integer NOT NULL,
    recover_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 seconds',
    FOREIGN KEY (repository_github_id, pull_request_number)
        REFERENCES secret_scan_pull_requests ON DELETE CASCADE
);
