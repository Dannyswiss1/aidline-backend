ALTER TABLE campaigns ADD COLUMN beneficiaries JSONB NOT NULL DEFAULT '[]';

ALTER TABLE campaigns ADD COLUMN milestone_due_dates JSONB NOT NULL DEFAULT '[]';
