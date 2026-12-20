-- Remember which GitHub comment an advisory lives in, for operators and later deletion checks.
ALTER TABLE pull_request_warnings ADD COLUMN comment_id BIGINT;
