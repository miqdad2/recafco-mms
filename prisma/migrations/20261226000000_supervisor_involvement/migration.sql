-- 20261226000000_supervisor_involvement (sorts after 20261225000000_asset_document_renewals)
-- Additive and backward compatible: one nullable column, no data rewrite.
-- NULL = not stated (every existing assignment keeps today's meaning and behaviour).

ALTER TABLE "work_order_worker_assignments"
  ADD COLUMN "supervisor_involvement" TEXT NULL;

ALTER TABLE "work_order_worker_assignments"
  ADD CONSTRAINT "work_order_worker_assignments_supervisor_involvement_check"
  CHECK (
    "supervisor_involvement" IS NULL
    OR ("supervisor_involvement" IN ('supervision_only', 'worked') AND "worker_role" = 'Supervisor')
  );
