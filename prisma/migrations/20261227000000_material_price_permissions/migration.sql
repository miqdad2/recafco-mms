-- Material price permissions and the Default Job Card Price.
--
-- Additive only. No existing column, row, stock movement, price or grant is
-- changed, and no default price is filled in: every material starts with none.
--
-- Permissions (switched on / off per role by the System Administrator in
-- Admin Settings > Material Prices; checked again inside each save):
--   material_prices.edit_default  - change a material's Default Job Card Price
--   material_prices.edit_job_card - enter / change prices on a Job Card
--   material_prices.edit_closure  - change prices during Closure Review
-- Starting grants keep today's behaviour: Data Entry and the Manager edit Job
-- Card prices, only the Manager edits prices at closure, both edit defaults.
--
-- inventory_material_settings.default_job_card_price - KWD per stock unit,
--   suggested on new Job Cards. NULL = none, 0 = a real zero. Never used for
--   stock value, Last Unit Cost, closure or reports.
-- inventory_default_price_changes - one row per change of a default. Rows are
--   never updated or deleted by the application (settings_id is only a link).
--
-- Rollback (roll back the code first):
--   DROP TABLE inventory_default_price_changes;
--   ALTER TABLE inventory_material_settings DROP COLUMN default_job_card_price;
--   DELETE FROM user_permission_overrides WHERE permission_key LIKE 'material_prices.%';
--   DELETE FROM permissions WHERE key LIKE 'material_prices.%';  -- cascades to role_permissions
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261227000000_material_price_permissions';

INSERT INTO permissions (key, description) VALUES
  ('material_prices.edit_default',  'Edit the Default Job Card Price of Inventory materials'),
  ('material_prices.edit_job_card', 'Enter and change material prices on Job Cards'),
  ('material_prices.edit_closure',  'Change material prices during Closure Review')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id, created_at)
SELECT r.id, p.id, now()
FROM roles r
JOIN permissions p ON
     (p.key IN ('material_prices.edit_default', 'material_prices.edit_job_card')
      AND r.slug IN ('super_admin', 'maintenance_manager', 'maintenance_data_entry'))
  OR (p.key = 'material_prices.edit_closure'
      AND r.slug IN ('super_admin', 'maintenance_manager'))
ON CONFLICT DO NOTHING;

ALTER TABLE inventory_material_settings
  ADD COLUMN default_job_card_price numeric(12,3);

ALTER TABLE inventory_material_settings
  ADD CONSTRAINT inventory_material_settings_default_price_check
    CHECK (default_job_card_price IS NULL OR default_job_card_price BETWEEN 0 AND 999999.999);

CREATE TABLE inventory_default_price_changes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- SET NULL: deleting a never-used material removes its settings row; the
  -- material key, name and unit below keep the history readable.
  settings_id    uuid REFERENCES inventory_material_settings(id) ON DELETE SET NULL,
  material_key   text NOT NULL,
  material_name  text NOT NULL,
  unit           text NOT NULL,
  previous_price numeric(12,3),
  new_price      numeric(12,3),
  source         text NOT NULL,
  work_order_id  uuid REFERENCES work_orders(id) ON DELETE SET NULL,
  changed_by     uuid NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  changed_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_default_price_changes_source_check CHECK (source IN ('inventory_control', 'job_card')),
  CONSTRAINT inventory_default_price_changes_price_check
    CHECK ((previous_price IS NULL OR previous_price >= 0) AND (new_price IS NULL OR new_price >= 0)
           AND previous_price IS DISTINCT FROM new_price)
);

CREATE INDEX idx_idpc_settings ON inventory_default_price_changes (settings_id, changed_at DESC);
