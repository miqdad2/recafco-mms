-- Asset Document Renewal and Expiry Reminders.
--
-- Additive only. No existing row is rewritten, no file is touched:
--   * asset_documents gains document details and versioning. Every existing
--     row keeps NULL in the new columns (a "legacy" upload: type shown from
--     document_type, no expiry, never superseded). A renewal creates a NEW
--     row; the previous one is kept and marked superseded (never deleted).
--   * assets.registration_expiry_date / insurance_expiry_date stay the
--     authoritative expiry dates (dashboard, vehicles list, reports, import).
--     Saving a current Vehicle Registration / Vehicle Insurance document sets
--     the matching asset date in the same transaction; other document types
--     never touch them.
--   * asset_expiry_reminders: one row per (subject, expiry date, reminder
--     threshold) — the unique key makes every reminder send at most once,
--     across restarts, missed runs and concurrent runners.
--   * Permission asset_documents.manage (Maintenance Manager): upload and
--     renew asset documents only — not files.upload, not assets.manage.
--   * Notification events asset.registration_expiry / asset.insurance_expiry /
--     asset.document_expiry (in-app, existing preferences apply).
--
-- Rollback (remove the code that reads these columns first):
--   DROP TABLE IF EXISTS asset_expiry_reminders;
--   DROP INDEX IF EXISTS asset_documents_one_current_per_version;
--   DROP INDEX IF EXISTS asset_documents_one_current_registration;
--   DROP INDEX IF EXISTS asset_documents_one_current_insurance;
--   ALTER TABLE asset_documents
--     DROP CONSTRAINT asset_documents_category_check,
--     DROP CONSTRAINT asset_documents_dates_check,
--     DROP CONSTRAINT asset_documents_no_expiry_check,
--     DROP CONSTRAINT asset_documents_registration_expiry_check,
--     DROP COLUMN document_category, DROP COLUMN document_name, DROP COLUMN document_number,
--     DROP COLUMN renewal_date, DROP COLUMN expiry_date, DROP COLUMN no_expiry,
--     DROP COLUMN reminders_enabled, DROP COLUMN notes, DROP COLUMN version_group_id,
--     DROP COLUMN superseded_at, DROP COLUMN superseded_by_document_id, DROP COLUMN superseded_by;
--   DELETE FROM role_permissions WHERE permission_id = (SELECT id FROM permissions WHERE key = 'asset_documents.manage');
--   DELETE FROM permissions WHERE key = 'asset_documents.manage';
--   DELETE FROM notification_events WHERE event_key IN ('asset.registration_expiry', 'asset.insurance_expiry', 'asset.document_expiry');
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261225000000_asset_document_renewals';

ALTER TABLE asset_documents
  ADD COLUMN document_category text NULL,
  ADD COLUMN document_name text NULL,
  ADD COLUMN document_number text NULL,
  ADD COLUMN renewal_date date NULL,
  ADD COLUMN expiry_date date NULL,
  ADD COLUMN no_expiry boolean NOT NULL DEFAULT false,
  ADD COLUMN reminders_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN notes text NULL,
  -- All versions of one document share this id (the first version's id).
  ADD COLUMN version_group_id uuid NULL,
  ADD COLUMN superseded_at timestamptz NULL,
  ADD COLUMN superseded_by_document_id uuid NULL REFERENCES asset_documents(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD COLUMN superseded_by uuid NULL REFERENCES profiles(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  ADD CONSTRAINT asset_documents_category_check CHECK (
    document_category IS NULL OR document_category IN (
      'vehicle_registration', 'vehicle_insurance', 'inspection_certificate',
      'operating_permit', 'equipment_certificate', 'photo', 'other')),
  ADD CONSTRAINT asset_documents_dates_check CHECK (
    expiry_date IS NULL OR renewal_date IS NULL OR expiry_date >= renewal_date),
  ADD CONSTRAINT asset_documents_no_expiry_check CHECK (NOT (no_expiry AND expiry_date IS NOT NULL)),
  -- A Vehicle Registration (Daftar) always carries its expiry date.
  ADD CONSTRAINT asset_documents_registration_expiry_check CHECK (
    document_category IS DISTINCT FROM 'vehicle_registration' OR expiry_date IS NOT NULL);

-- One current version per document, and one current Registration / Insurance
-- per asset: a second concurrent renewal fails instead of creating two.
CREATE UNIQUE INDEX asset_documents_one_current_per_version
  ON asset_documents (version_group_id) WHERE superseded_at IS NULL AND version_group_id IS NOT NULL;
CREATE UNIQUE INDEX asset_documents_one_current_registration
  ON asset_documents (asset_id) WHERE superseded_at IS NULL AND document_category = 'vehicle_registration';
CREATE UNIQUE INDEX asset_documents_one_current_insurance
  ON asset_documents (asset_id) WHERE superseded_at IS NULL AND document_category = 'vehicle_insurance';

CREATE TABLE asset_expiry_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- asset_registration / asset_insurance: subject_id = the asset (its
  -- authoritative expiry date, with or without an uploaded document);
  -- asset_document: subject_id = the current document version.
  subject_type text NOT NULL CHECK (subject_type IN ('asset_registration', 'asset_insurance', 'asset_document')),
  subject_id uuid NOT NULL,
  asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  expiry_date date NOT NULL,
  -- before_30 / before_15 / before_7 / before_1 / expires_today / expired_week_N
  reminder_key text NOT NULL,
  days_remaining integer NOT NULL,
  kuwait_date date NOT NULL,
  -- pending (saved, not yet sent) / sent / no_recipients (nobody could
  -- receive it) / failed (delivery failed: retried, at most 5 attempts).
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'no_recipients', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  recipients_count integer NOT NULL DEFAULT 0,
  -- Set when the expiry is renewed / replaced: the reminder no longer applies.
  resolved_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT asset_expiry_reminders_once UNIQUE (subject_type, subject_id, expiry_date, reminder_key)
);
CREATE INDEX idx_asset_expiry_reminders_asset ON asset_expiry_reminders (asset_id, created_at DESC);
CREATE INDEX idx_asset_expiry_reminders_pending ON asset_expiry_reminders (status) WHERE status IN ('pending', 'failed');

INSERT INTO permissions (key, description)
VALUES ('asset_documents.manage', 'Upload and renew asset documents (registration, insurance, certificates, photos)')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id, created_at)
SELECT r.id, p.id, NOW()
FROM roles r
CROSS JOIN permissions p
WHERE r.slug IN ('super_admin', 'maintenance_manager')
  AND p.key = 'asset_documents.manage'
ON CONFLICT DO NOTHING;

INSERT INTO notification_events (event_key, category, priority, description, is_critical, is_enabled)
SELECT v.event_key, 'Assets', 'high', v.description, false, true
FROM (VALUES
  ('asset.registration_expiry', 'A vehicle registration (Daftar) is expiring or has expired.'),
  ('asset.insurance_expiry', 'A vehicle insurance is expiring or has expired.'),
  ('asset.document_expiry', 'An asset document (certificate, permit, inspection) is expiring or has expired.')
) AS v(event_key, description)
WHERE NOT EXISTS (SELECT 1 FROM notification_events e WHERE e.event_key = v.event_key);
