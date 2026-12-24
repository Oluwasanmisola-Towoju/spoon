-- Releases before 024 rename a repository without recording when they saw the address. After a
-- rollback, that would leave a new address with an old time, and a stale delivery could replace it.
CREATE FUNCTION stamp_slug_observation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.slug_observed_at := clock_timestamp();
    RETURN NEW;
END $$;

-- Current writers always advance the time when they rename, so this only fires for older ones.
CREATE TRIGGER repositories_slug_observation BEFORE UPDATE ON repositories FOR EACH ROW
    WHEN ((NEW.owner, NEW.name) IS DISTINCT FROM (OLD.owner, OLD.name) AND NEW.slug_observed_at = OLD.slug_observed_at)
    EXECUTE FUNCTION stamp_slug_observation();
