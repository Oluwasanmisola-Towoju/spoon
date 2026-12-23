-- A unique claim serializes writers even when the address has no repository row
-- to lock yet. Each transaction removes its claim before committing.
CREATE TABLE repository_slug_claims (digest bytea PRIMARY KEY);
