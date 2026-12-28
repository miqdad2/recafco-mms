-- Correct Unit Cost / Add Missing Cost on a receipt or opening-stock record.
--
-- Additive only. No existing cost, movement, request, import row or grant is
-- changed.
--
-- inventory_unit_cost_corrections - one row per correction. The movement gets
--   the corrected unit_cost / total_cost; this table keeps what it was before,
--   why, who and when. previous_unit_cost NULL = the cost was missing. A closed
--   Job Card without saved prices is priced from the cost in force at its
--   closure, read back through these rows (closed-card-stock-price.ts), so a
--   correction never changes it. The rows are therefore append-only: the
--   trigger refuses UPDATE and DELETE.
-- corrected_at is the moment of the write (clock_timestamp), after the locks.
--
-- Permission material_prices.edit_inventory_cost (switched per role in Admin
-- Settings > Material Prices). Start: Super Admin and Maintenance Manager on,
-- Data Entry off.
--
-- Rollback (roll back the code first; corrected costs stay as corrected):
--   DROP TABLE inventory_unit_cost_corrections;
--   DROP FUNCTION inventory_unit_cost_corrections_append_only();
--   DELETE FROM user_permission_overrides WHERE permission_key = 'material_prices.edit_inventory_cost';
--   DELETE FROM permissions WHERE key = 'material_prices.edit_inventory_cost';  -- cascades to role_permissions
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261230000000_inventory_unit_cost_corrections';
-- Note: after that rollback, closed Job Cards without saved prices would use
-- the corrected costs. Keep the table if any correction was made.

INSERT INTO permissions (key, description) VALUES
  ('material_prices.edit_inventory_cost', 'Correct or add the unit cost of a stock receipt or opening stock')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id, created_at)
SELECT r.id, p.id, now()
FROM roles r
JOIN permissions p ON p.key = 'material_prices.edit_inventory_cost'
WHERE r.slug IN ('super_admin', 'maintenance_manager')
ON CONFLICT DO NOTHING;

CREATE TABLE inventory_unit_cost_corrections (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_submission_id uuid NOT NULL,
  movement_id          uuid NOT NULL REFERENCES offline_inventory_movements(id) ON DELETE RESTRICT,
  material_key         text NOT NULL,
  material_name        text NOT NULL,
  unit                 text NOT NULL,
  movement_type        text NOT NULL,
  movement_date        date NOT NULL,
  quantity             numeric(12,3) NOT NULL,
  previous_unit_cost   numeric(14,6),
  previous_total_cost  numeric(14,3),
  new_unit_cost        numeric(14,6) NOT NULL,
  new_total_cost       numeric(14,3) NOT NULL,
  reason               text NOT NULL,
  corrected_by         uuid NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  corrected_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT inventory_unit_cost_corrections_submission_unique UNIQUE (client_submission_id),
  CONSTRAINT inventory_unit_cost_corrections_type_check CHECK (movement_type IN ('RECEIVED', 'OPENING_STOCK')),
  CONSTRAINT inventory_unit_cost_corrections_cost_check
    CHECK (new_unit_cost >= 0 AND new_total_cost >= 0
           AND (previous_unit_cost IS NULL OR previous_unit_cost >= 0)
           AND previous_unit_cost IS DISTINCT FROM new_unit_cost),
  CONSTRAINT inventory_unit_cost_corrections_reason_check CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500)
);
CREATE INDEX idx_iucc_movement ON inventory_unit_cost_corrections (movement_id, corrected_at);

CREATE FUNCTION inventory_unit_cost_corrections_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'inventory_unit_cost_corrections is append-only';
END;
$$;
CREATE TRIGGER inventory_unit_cost_corrections_append_only
  BEFORE UPDATE OR DELETE ON inventory_unit_cost_corrections
  FOR EACH ROW EXECUTE FUNCTION inventory_unit_cost_corrections_append_only();
