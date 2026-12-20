-- Count every receipt Spoon accepted so repeats stay distinct from repeat processing.
ALTER TABLE webhook_deliveries ADD COLUMN accepted_receipts INTEGER NOT NULL DEFAULT 0;

-- Deliveries acknowledged before this migration were accepted at least once.
UPDATE webhook_deliveries SET accepted_receipts = 1 WHERE queued_at IS NOT NULL OR processed_at IS NOT NULL;

-- Derive duplicates in the database so the two numbers can never disagree.
ALTER TABLE webhook_deliveries ADD COLUMN duplicate_receipts INTEGER
    GENERATED ALWAYS AS (GREATEST(accepted_receipts - 1, 0)) STORED;
