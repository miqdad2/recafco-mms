-- Material price permissions for stock issues, standalone Materials Requests
-- and receiving.
--
-- Additive only. No existing price, movement, request or grant is changed.
--
-- Permissions (switched per role in Admin Settings > Material Prices). They
-- only narrow what the existing cost / workflow permissions already allow:
--   material_prices.edit_issue   - type a price when issuing stock
--   material_prices.edit_request - price a standalone Materials Request
--   material_prices.edit_receipt - enter / replace a price when receiving
-- Start: Manager all on; Data Entry only edit_request.
--
-- general_inventory_request_items.authorized_*: the price a user with the
-- request-price right saved, who and when. A receiver without the receiving
-- right may use the request's price only while it equals this value. Requests
-- saved before this migration stay NULL = not verified: their price is never
-- turned into stock cost unless someone with the receiving right enters it.
--
-- Rollback (roll back the code first):
--   ALTER TABLE general_inventory_request_items
--     DROP COLUMN authorized_unit_price, DROP COLUMN price_authorized_by, DROP COLUMN price_authorized_at;
--   DELETE FROM user_permission_overrides WHERE permission_key IN ('material_prices.edit_issue','material_prices.edit_request','material_prices.edit_receipt');
--   DELETE FROM permissions WHERE key IN ('material_prices.edit_issue','material_prices.edit_request','material_prices.edit_receipt');
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261228000000_material_price_issue_request_receipt';

INSERT INTO permissions (key, description) VALUES
  ('material_prices.edit_issue',   'Enter a material price when issuing stock'),
  ('material_prices.edit_request', 'Enter material prices on standalone Materials Requests'),
  ('material_prices.edit_receipt', 'Enter or replace a material price when receiving stock')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id, created_at)
SELECT r.id, p.id, now()
FROM roles r
JOIN permissions p ON
     (p.key IN ('material_prices.edit_issue', 'material_prices.edit_receipt')
      AND r.slug IN ('super_admin', 'maintenance_manager'))
  OR (p.key = 'material_prices.edit_request'
      AND r.slug IN ('super_admin', 'maintenance_manager', 'maintenance_data_entry'))
ON CONFLICT DO NOTHING;

ALTER TABLE general_inventory_request_items
  ADD COLUMN authorized_unit_price numeric(12,3),
  ADD COLUMN price_authorized_by   uuid REFERENCES profiles(id) ON DELETE SET NULL,
  ADD COLUMN price_authorized_at   timestamptz;

ALTER TABLE general_inventory_request_items
  ADD CONSTRAINT general_inventory_request_items_authorized_price_check
    CHECK (authorized_unit_price IS NULL OR (authorized_unit_price >= 0 AND price_authorized_at IS NOT NULL));
