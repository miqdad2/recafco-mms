-- Correct inventory unit costs: on for Maintenance Data Entry by default.
--
-- 20261230000000 started this right on for Super Admin and Maintenance Manager
-- and off for Data Entry. This adds the Data Entry grant. Nothing else changes:
-- no other right, role, personal override, cost or record.
--
-- An administrator's own choice is kept: every use of the switch in Admin
-- Settings > Material Prices is in audit_logs, so when this switch was already
-- used for Data Entry, its current position stays as it is.
--
-- Rollback (Data Entry off again; or use the switch):
--   DELETE FROM role_permissions rp USING roles r, permissions p
--    WHERE rp.role_id = r.id AND rp.permission_id = p.id
--      AND r.slug = 'maintenance_data_entry' AND p.key = 'material_prices.edit_inventory_cost';
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261231000000_data_entry_inventory_cost_default';

INSERT INTO role_permissions (role_id, permission_id, created_at)
SELECT r.id, p.id, now()
FROM roles r
JOIN permissions p ON p.key = 'material_prices.edit_inventory_cost'
WHERE r.slug = 'maintenance_data_entry'
  AND NOT EXISTS (
    SELECT 1 FROM audit_logs a
    WHERE a.action = 'settings.material_price_permission.update'
      AND a.metadata->>'role' = 'maintenance_data_entry'
      AND a.metadata->>'right' = 'inventory_cost'
  )
ON CONFLICT DO NOTHING;
