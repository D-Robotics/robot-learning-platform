-- Pull-based worker job queue state for multi-instance API deployments.
--
-- The standalone server keeps `<storage>/worker-queue.json`. When the control
-- plane is configured with RDK_SIM2REAL_STORAGE_BACKEND=postgres, the same
-- queue document lives in this single row and every mutation runs inside a
-- transaction holding `SELECT ... FOR UPDATE` on it, so multiple API replicas
-- (or the queue shared with the ledger backend) never lose an update or hand
-- the same job to two workers.
--
-- Access is gated by a service setting (`rdk.worker_queue_service = 'on'`)
-- which the adapter sets transaction-locally after BEGIN; RLS is forced so no
-- tenant account can read the queue through the tenant-scoped policy.

CREATE TABLE IF NOT EXISTS sim2real_worker_queue_state (
  id text PRIMARY KEY CHECK (id = 'default'),
  doc jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sim2real_worker_queue_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE sim2real_worker_queue_state FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = current_schema()
      AND tablename = 'sim2real_worker_queue_state'
      AND policyname = 'worker_queue_service_only'
  ) THEN
    CREATE POLICY worker_queue_service_only ON sim2real_worker_queue_state
      USING (current_setting('rdk.worker_queue_service', true) = 'on')
      WITH CHECK (current_setting('rdk.worker_queue_service', true) = 'on');
  END IF;
END $$;
