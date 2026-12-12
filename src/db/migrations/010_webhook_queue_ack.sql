-- A recorded delivery can still need enqueueing after a lost acknowledgement or receiver restart.
ALTER TABLE webhook_deliveries ADD COLUMN queued_at TIMESTAMPTZ;
