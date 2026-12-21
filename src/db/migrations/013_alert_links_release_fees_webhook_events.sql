ALTER TABLE campaign_metadata
  ADD COLUMN alert_id TEXT REFERENCES gdacs_alerts (id);
CREATE INDEX campaign_metadata_alert_id_idx
  ON campaign_metadata (alert_id) WHERE alert_id IS NOT NULL;

ALTER TABLE milestone_releases
  ADD COLUMN fee NUMERIC(39, 0) NOT NULL DEFAULT 0;

ALTER TABLE webhook_subscriptions
  ADD COLUMN event_types TEXT[] NOT NULL DEFAULT ARRAY['milestone_released']::TEXT[];
ALTER TABLE webhook_subscriptions
  ADD CONSTRAINT webhook_subscriptions_event_types_check
  CHECK (
    cardinality(event_types) > 0
    AND event_types <@ ARRAY['donation', 'milestone_released', 'cancellation', 'refund']::TEXT[]
  );
