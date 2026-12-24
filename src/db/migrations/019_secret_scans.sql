-- One lock row per PR remembers which head was scanned last, without comparing SHAs or timestamps.
CREATE TABLE secret_scan_pull_requests (
    repository_github_id BIGINT NOT NULL,
    pull_request_number  INTEGER NOT NULL,
    scanned_head_sha     TEXT,
    PRIMARY KEY (repository_github_id, pull_request_number)
);

-- One row per PR head holds identifiers, status and counts. It never holds source, paths or matches.
CREATE TABLE secret_scans (
    repository_github_id BIGINT NOT NULL,
    pull_request_number  INTEGER NOT NULL,
    head_sha             TEXT NOT NULL,
    installation_id      BIGINT NOT NULL,
    delivery_id          TEXT, -- the webhook that asked for the scan, when one did
    status               TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'completed', 'superseded', 'blocked', 'failed')),
    requests             INTEGER NOT NULL DEFAULT 1, -- rises when a new event arrives during a scan
    attempts             INTEGER NOT NULL DEFAULT 0, -- survives lost queue jobs and restarts
    finding_count        INTEGER,
    skipped_files        INTEGER,
    more_files           BOOLEAN,
    complete             BOOLEAN,
    detail               TEXT,
    requested_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at          TIMESTAMPTZ,
    PRIMARY KEY (repository_github_id, pull_request_number, head_sha)
);

-- Recovery only looks for unfinished work, so index just those rows.
CREATE INDEX secret_scans_pending_idx ON secret_scans (requested_at) WHERE status = 'pending';
