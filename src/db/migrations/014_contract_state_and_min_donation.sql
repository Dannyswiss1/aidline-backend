ALTER TABLE campaigns ADD COLUMN min_donation NUMERIC(39, 0);

CREATE TABLE contract_state (
  contract_id TEXT PRIMARY KEY,
  paused BOOLEAN NOT NULL DEFAULT false,
  wasm_hash TEXT,
  schema_version INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE contract_tokens (
  contract_id TEXT NOT NULL,
  token_id TEXT NOT NULL,
  allowed BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (contract_id, token_id)
);
