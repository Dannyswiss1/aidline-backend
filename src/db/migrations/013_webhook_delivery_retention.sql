CREATE INDEX webhook_deliveries_retention_created_idx
  ON webhook_deliveries (created_at)
  WHERE status <> 'pending';

CREATE INDEX webhook_deliveries_subscription_created_idx
  ON webhook_deliveries (subscription_id, created_at DESC, id DESC);
