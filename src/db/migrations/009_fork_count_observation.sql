-- The newest known fork total wins even when GitHub delivers fork events out of order.
ALTER TABLE repositories ADD COLUMN forks_count_observed_at TIMESTAMPTZ;
