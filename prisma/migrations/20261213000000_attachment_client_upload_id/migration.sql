-- Upload Improvement Unit 2: retry protection for attachment uploads.
--
-- Additive only. Each attachment row may carry the id the browser generated
-- for that one file upload, so a retried upload is recognised instead of
-- being saved twice (used from Upload Improvement Unit 4).
--
--   * Nullable: every existing row keeps NULL; no existing data is changed.
--   * UNIQUE across the whole table (PostgreSQL treats NULLs as distinct, so
--     any number of rows may have NULL). One upload id can therefore belong to
--     ONE attachment row only — it can never be linked to a second Job Card /
--     Materials Request. The upload code must still check, on a repeated id,
--     that the existing row has the same parent and uploaded_by before
--     treating it as "already saved".
--   * Not yet in prisma/schema.prisma: no code reads or writes the column
--     until Unit 4, so this release does not depend on the migration.
--
-- Rollback: scripts/sql/rollback-20261213000000_attachment_client_upload_id.sql

ALTER TABLE public.work_order_attachments
  ADD COLUMN IF NOT EXISTS client_upload_id uuid;

ALTER TABLE public.parts_request_attachments
  ADD COLUMN IF NOT EXISTS client_upload_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS work_order_attachments_client_upload_id_key
  ON public.work_order_attachments (client_upload_id);

CREATE UNIQUE INDEX IF NOT EXISTS parts_request_attachments_client_upload_id_key
  ON public.parts_request_attachments (client_upload_id);
