-- A GitHub installation shares its comment quota across repositories and PRs.
CREATE TABLE installation_comment_cooldowns (
    installation_id bigint PRIMARY KEY,
    retry_at timestamptz NOT NULL
);
