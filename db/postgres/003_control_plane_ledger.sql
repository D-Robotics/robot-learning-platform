-- Additive tenant-isolated control-plane ledger table for the PostgreSQL
-- `Sim2RealStoragePort` adapter (`server/sim2real/postgres-storage-port.ts`).
--
-- Keeps 001_initial.sql and 002_mlops_platform_foundation.sql completely intact
-- while allowing full multi-writer control-plane parity (models, projects,
-- datasets, runs, artifacts, evaluations, deployments) with fail-closed RLS and
-- tenant-scoped idempotency keys.

CREATE TABLE IF NOT EXISTS sim2real_ledger_records (
  entity_kind text NOT NULL CHECK (
    entity_kind IN (
      'model',
      'project',
      'dataset',
      'run',
      'artifact',
      'evaluation',
      'deployment'
    )
  ),
  account_id text NOT NULL,
  id text NOT NULL,
  idempotency_key text,
  request_fingerprint text,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_kind, account_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS sim2real_ledger_records_idempotency_uidx
  ON sim2real_ledger_records (entity_kind, account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS sim2real_ledger_records_owner_created_idx
  ON sim2real_ledger_records (entity_kind, account_id, created_at DESC);

ALTER TABLE sim2real_ledger_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE sim2real_ledger_records FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = current_schema()
      AND tablename = 'sim2real_ledger_records'
      AND policyname = 'tenant_isolation'
  ) THEN
    CREATE POLICY tenant_isolation ON sim2real_ledger_records
      USING (account_id = current_setting('rdk.account_id', true))
      WITH CHECK (account_id = current_setting('rdk.account_id', true));
  END IF;
END $$;
