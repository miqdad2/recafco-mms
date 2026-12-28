-- READ ONLY. Before the combined pricing release: what Correct inventory unit
-- costs will apply to. Works before and after the migrations.
BEGIN TRANSACTION READ ONLY;

\echo 1. Must all be false before the migrations (true after them, except the last)
SELECT EXISTS (SELECT 1 FROM permissions WHERE key = 'material_prices.edit_inventory_cost') AS permission_exists,
       to_regclass('public.inventory_unit_cost_corrections') IS NOT NULL AS history_table_exists,
       to_regclass('public.inventory_unit_cost_rollback') IS NOT NULL AS rollback_table_exists;

\echo 2. Administrator choices already made for this switch (none expected before the migrations)
SELECT metadata->>'role' AS role, metadata->>'to' AS switched_to, created_at
FROM audit_logs
WHERE action = 'settings.material_price_permission.update' AND metadata->>'right' = 'inventory_cost'
ORDER BY created_at DESC;

\echo 3. Active users the switch applies to (on for both roles after the migrations)
SELECT p.full_name, r.slug AS role,
       (SELECT string_agg(o.permission_key || ' ' || o.override_type, ', ') FROM user_permission_overrides o
        WHERE o.profile_id = p.id AND (o.permission_key LIKE 'material_prices.%' OR o.permission_key = 'costs.view')) AS personal_overrides
FROM profiles p JOIN roles r ON r.id = p.role_id
WHERE r.slug IN ('super_admin', 'maintenance_manager', 'maintenance_data_entry') AND p.is_active AND p.deleted_at IS NULL
ORDER BY 2, 1;

\echo 4. Stock records whose cost can be corrected or added
SELECT movement_type, count(*) FILTER (WHERE unit_cost IS NOT NULL) AS with_cost, count(*) FILTER (WHERE unit_cost IS NULL) AS without_cost
FROM offline_inventory_movements
WHERE deleted_at IS NULL AND movement_type IN ('RECEIVED', 'OPENING_STOCK') AND quantity > 0
GROUP BY 1 ORDER BY 1;

\echo 5. Closed Job Cards with an issue that has no saved price. Their totals use the cost at
\echo    closure. After any correction, never start a plain older release: use a
\echo    fallback build (scripts/release/combined-pricing/ROLLBACK.md).
SELECT count(DISTINCT w.id) AS closed_job_cards, count(*) AS issues
FROM offline_inventory_movements m JOIN work_orders w ON w.id = m.related_work_order_id
WHERE m.movement_type = 'ISSUED' AND m.deleted_at IS NULL AND m.unit_cost IS NULL AND w.status = 'Closed' AND w.deleted_at IS NULL;

ROLLBACK;
