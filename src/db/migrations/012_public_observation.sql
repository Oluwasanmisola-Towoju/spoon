-- Remember the last verified public observation separately from queue processing time.
ALTER TABLE repository_widget_visibility ADD COLUMN public_observed_at timestamptz;
