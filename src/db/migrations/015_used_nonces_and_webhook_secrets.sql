-- Migration 015: persistent signature nonces (#236) and webhook signing secrets (#235).

-- One row per nonce a valid wallet signature has used, kept until the signature itself would
-- have expired. Shared by every API instance and kept across restarts, so a captured signed
-- request cannot be replayed against another instance or after a restart.
CREATE TABLE used_nonces (
  key        TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX used_nonces_expires_at_idx ON used_nonces (expires_at);

-- The HMAC key for each subscription's deliveries. It is shown once, when the subscription is
-- created. Subscriptions made before this migration get a random secret nobody has seen, so every
-- delivery is signed; their owners must subscribe again to receive a secret they can verify with.
ALTER TABLE webhook_subscriptions ADD COLUMN secret TEXT;
UPDATE webhook_subscriptions
SET secret = 'whsec_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
ALTER TABLE webhook_subscriptions ALTER COLUMN secret SET NOT NULL;
