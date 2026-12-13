BEGIN;
ALTER TABLE public.parts_requests ADD COLUMN client_submission_id uuid UNIQUE;
ALTER TABLE public.asset_documents ADD COLUMN client_upload_id uuid UNIQUE;

-- One durable receipt per upload across all destinations, including replaceable
-- purchase slots. Retain the receipt on deletion so a late retry cannot restore it.
CREATE TABLE public.attachment_uploads (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES public.profiles(id),
  parent_id uuid NOT NULL,
  kind text NOT NULL,
  fingerprint text NOT NULL,
  file_size integer NOT NULL CHECK (file_size > 0),
  file_path text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX attachment_uploads_batch_id_idx ON public.attachment_uploads(batch_id);
COMMIT;
