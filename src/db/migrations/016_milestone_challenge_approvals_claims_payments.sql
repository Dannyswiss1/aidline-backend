-- #204 milestone challenge window state
CREATE TABLE milestone_challenge_state (
  campaign_id BIGINT NOT NULL REFERENCES campaigns (id),
  milestone_index INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('proposed', 'blocked', 'finalized')),
  ready_at TIMESTAMPTZ,
  blocked_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (campaign_id, milestone_index)
);

-- #205 approvals / rejections
CREATE TABLE milestone_approvals (
  event_id TEXT PRIMARY KEY,
  campaign_id BIGINT NOT NULL REFERENCES campaigns (id),
  milestone_index INTEGER NOT NULL,
  verifier TEXT NOT NULL,
  approvals_count INTEGER NOT NULL,
  threshold INTEGER NOT NULL,
  ledger INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (campaign_id, milestone_index, verifier)
);

CREATE TABLE milestone_rejections (
  event_id TEXT PRIMARY KEY,
  campaign_id BIGINT NOT NULL REFERENCES campaigns (id),
  milestone_index INTEGER NOT NULL,
  verifier TEXT NOT NULL,
  reason INTEGER NOT NULL,
  details_uri TEXT NOT NULL,
  ledger INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

-- #206 streamed claims
CREATE TABLE milestone_claims (
  event_id TEXT PRIMARY KEY,
  campaign_id BIGINT NOT NULL REFERENCES campaigns (id),
  amount NUMERIC(39, 0) NOT NULL,
  ledger INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

-- #207 split payout recipients
CREATE TABLE milestone_payments (
  event_id TEXT PRIMARY KEY,
  campaign_id BIGINT NOT NULL REFERENCES campaigns (id),
  recipient TEXT NOT NULL,
  amount NUMERIC(39, 0) NOT NULL,
  ledger INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX milestone_payments_release_idx ON milestone_payments (campaign_id, tx_hash);
