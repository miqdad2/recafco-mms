-- Worker Hours Manager Review: hours entered, changed or corrected by
-- Maintenance Data Entry are flagged "Needs Review" for the Maintenance
-- Manager until the Manager marks that specific change Reviewed.
--
-- Additive only. No existing row is rewritten:
--   * review_required — set true only by the application, on the history row
--     of a Data Entry change (manual entry, change of manual hours, timer
--     correction). Every existing row gets false: older entries are "not
--     tracked", never falsely shown as reviewed, and no retroactive alerts.
--   * manager_reviewed_at / manager_reviewed_by — the Manager's
--     acknowledgement of THIS row (one version of the hours). A later change
--     is a new row, so it needs its own review. Separate from reviewed_at /
--     reviewed_by, which keep their meaning for older Pending approvals.
--
-- Rollback (remove the code that reads/writes these columns first):
--   DROP INDEX IF EXISTS idx_work_session_time_corrections_needs_review;
--   ALTER TABLE work_session_time_corrections
--     DROP CONSTRAINT work_session_time_corrections_manager_review_check,
--     DROP COLUMN manager_reviewed_by,
--     DROP COLUMN manager_reviewed_at,
--     DROP COLUMN review_required;
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261222010000_worker_hours_manager_review';

ALTER TABLE work_session_time_corrections
  ADD COLUMN review_required boolean NOT NULL DEFAULT false,
  ADD COLUMN manager_reviewed_at timestamptz NULL,
  ADD COLUMN manager_reviewed_by uuid NULL
    REFERENCES profiles(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT work_session_time_corrections_manager_review_check
    CHECK (
      (manager_reviewed_at IS NULL AND manager_reviewed_by IS NULL)
      OR (review_required AND manager_reviewed_at IS NOT NULL AND manager_reviewed_by IS NOT NULL)
    );

CREATE INDEX idx_work_session_time_corrections_needs_review
  ON work_session_time_corrections (work_order_id)
  WHERE review_required AND manager_reviewed_at IS NULL;
