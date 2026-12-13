-- Rollback for prisma/migrations/20261213000000_attachment_client_upload_id.
--
-- Run ONLY after a backup (pg_dump), and only while no deployed code reads
-- or writes client_upload_id (true for Upload Improvement Unit 2 and 3).
-- Removes the two columns and their unique indexes, and the migration's
-- _prisma_migrations row so `prisma migrate deploy` can apply it again later.
-- No attachment row, file path or file is touched.

BEGIN;

DROP INDEX IF EXISTS public.work_order_attachments_client_upload_id_key;
DROP INDEX IF EXISTS public.parts_request_attachments_client_upload_id_key;

ALTER TABLE public.work_order_attachments DROP COLUMN IF EXISTS client_upload_id;
ALTER TABLE public.parts_request_attachments DROP COLUMN IF EXISTS client_upload_id;

DELETE FROM public._prisma_migrations
 WHERE migration_name = '20261213000000_attachment_client_upload_id';

COMMIT;
