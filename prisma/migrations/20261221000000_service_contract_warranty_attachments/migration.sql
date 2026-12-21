-- Service Contracts & Warranty: record type, idempotent creation and
-- document attachments. Additive and backward compatible.
--
-- 1. record_type: every existing row becomes 'service_contract' through the
--    default (nothing in the old schema identified a warranty). New rows are
--    'service_contract' or 'warranty'; the same columns hold both (the
--    provider is service_company, the coverage dates are start/end_date).
-- 2. client_submission_id: a repeated Save returns the record already
--    created instead of a duplicate, and authorises that submission's
--    30-minute attachment upload window (lib/files/upload-access.ts).
-- 3. service_contract_attachments: one row per uploaded file. The file lives
--    in the existing private "asset-files" bucket under the asset's folder,
--    so download authorisation (assets.view + the asset) and backups are
--    unchanged. client_upload_id ties the row to attachment_uploads.
--
-- Rollback (only after confirming no warranty records or contract files are
-- needed; remove the files under uploads/asset-files listed in the table
-- first):
--   DROP TABLE service_contract_attachments;
--   ALTER TABLE service_contracts DROP CONSTRAINT service_contracts_record_type_check,
--     DROP COLUMN record_type, DROP COLUMN client_submission_id;

ALTER TABLE service_contracts
  ADD COLUMN record_type TEXT NOT NULL DEFAULT 'service_contract',
  ADD COLUMN client_submission_id UUID;

ALTER TABLE service_contracts
  ADD CONSTRAINT service_contracts_record_type_check
  CHECK (record_type IN ('service_contract', 'warranty'));

CREATE UNIQUE INDEX service_contracts_client_submission_id_key
  ON service_contracts (client_submission_id);

CREATE INDEX idx_sc_record_type ON service_contracts (record_type);

CREATE TABLE service_contract_attachments (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  service_contract_id UUID        NOT NULL REFERENCES service_contracts(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  asset_id            UUID        NOT NULL REFERENCES assets(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  client_upload_id    UUID        UNIQUE,
  document_type       TEXT        NOT NULL,
  file_name           TEXT        NOT NULL,
  file_path           TEXT        NOT NULL,
  content_type        TEXT,
  file_size           INTEGER,
  remarks             TEXT,
  uploaded_by         UUID        REFERENCES profiles(id) ON DELETE SET NULL ON UPDATE NO ACTION,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_sca_service_contract_id ON service_contract_attachments (service_contract_id);
