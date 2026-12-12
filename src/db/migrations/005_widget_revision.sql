-- Readers compare this value with the cached SVG to see committed stats across processes.
ALTER TABLE repositories ADD COLUMN widget_revision BIGINT NOT NULL DEFAULT 0;
