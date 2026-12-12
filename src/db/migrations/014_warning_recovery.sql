-- Operators release a single claim only after checking why the previous send failed.
CREATE FUNCTION recover_pr_warning(bigint, integer, text, text) RETURNS boolean
LANGUAGE sql AS $$
    WITH released AS (
        UPDATE pull_request_warnings SET state = 'ready', retry_at = now()
        WHERE repository_github_id = $1 AND pull_request_number = $2 AND marker = $3
          AND ((state = 'failed' AND $4 = 'permission-repaired')
            OR (state = 'sending' AND $4 = 'confirmed-unsent'))
        RETURNING 1
    ) SELECT EXISTS (SELECT FROM released);
$$;
