-- Existing rows lack a verified visibility. A successful public backfill enables the widget.
ALTER TABLE repositories ADD COLUMN widget_enabled BOOLEAN NOT NULL DEFAULT FALSE;
