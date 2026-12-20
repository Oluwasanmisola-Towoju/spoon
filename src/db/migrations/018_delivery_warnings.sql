-- Each advisory type records its own result, while warning_outcome stays as the legacy summary.
CREATE TABLE webhook_delivery_warnings (
    delivery_id TEXT NOT NULL REFERENCES webhook_deliveries(delivery_id) ON DELETE CASCADE,
    warning     TEXT NOT NULL,
    outcome     TEXT NOT NULL,
    detail      TEXT NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (delivery_id, warning)
);
