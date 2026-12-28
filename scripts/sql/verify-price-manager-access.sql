-- Who can use Verify Price (READ-ONLY). Lists only; changes nothing.
-- Works before and after migrations 20261227000000 - 20261229000000.
-- psql -h <host> -U <user> -d <db> -f scripts/sql/verify-price-manager-access.sql
--
-- Same rules as canVerifyRequestPrices (lib/security/permissions.ts):
-- active Maintenance Manager or Super Admin, cost access, and
-- material_prices.edit_receipt. A deny override removes that permission, except
-- for a Super Admin. A costs.view deny does not remove cost access while
-- can_view_costs is on (canViewCosts). The receiving-price permission does not
-- exist before 20261228000000, which grants it to the Maintenance Manager role;
-- until then verify_price says "READY ..." or what is missing now.

BEGIN TRANSACTION READ ONLY;

\echo '-- 1. material price migrations and the receiving-price permission'
SELECT (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
          AND migration_name IN ('20261227000000_material_price_permissions',
                                 '20261228000000_material_price_issue_request_receipt',
                                 '20261229000000_request_price_verification_guard')) AS price_migrations_applied_of_3,
       EXISTS (SELECT 1 FROM permissions WHERE key = 'material_prices.edit_receipt') AS permission_exists;

\echo '-- 2. Maintenance Managers and Super Admins'
WITH people AS (
  SELECT p.id, p.full_name, p.employee_number, r.slug, r.slug = 'super_admin' AS super,
         p.is_active AND p.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM auth_users a WHERE a.profile_id = p.id AND a.is_active AND a.deleted_at IS NULL) AS active,
         p.can_view_costs AS cost_flag,
         ARRAY(SELECT pe.key::text FROM role_permissions rp JOIN permissions pe ON pe.id = rp.permission_id WHERE rp.role_id = p.role_id) AS granted,
         ARRAY(SELECT o.permission_key FROM user_permission_overrides o WHERE o.profile_id = p.id AND o.override_type = 'allow') AS allowed,
         ARRAY(SELECT o.permission_key FROM user_permission_overrides o WHERE o.profile_id = p.id AND o.override_type = 'deny') AS denied
  FROM profiles p JOIN roles r ON r.id = p.role_id
  WHERE r.slug IN ('maintenance_manager', 'super_admin')
), rights AS (
  SELECT *,
         super OR cost_flag OR ('costs.view' = ANY (granted || allowed) AND NOT 'costs.view' = ANY (denied)) AS cost_access,
         super OR ('material_prices.edit_receipt' = ANY (granted || allowed) AND NOT 'material_prices.edit_receipt' = ANY (denied)) AS receipt_right,
         EXISTS (SELECT 1 FROM permissions WHERE key = 'material_prices.edit_receipt') AS migrated
  FROM people
)
SELECT full_name, employee_number, slug AS role, active, cost_flag AS can_view_costs, cost_access,
       CASE WHEN NOT migrated THEN 'not created yet' WHEN receipt_right THEN 'yes' ELSE 'NO' END AS receiving_price_right,
       CASE WHEN NOT active THEN 'NO - account not active'
            WHEN NOT cost_access THEN 'NO - no cost access'
            WHEN NOT migrated THEN 'READY - will work after the migration'
            WHEN NOT receipt_right THEN 'NO - receiving-price right is off or denied'
            ELSE 'YES' END AS verify_price
FROM rights
ORDER BY slug, full_name;

\echo '-- 3. their personal cost / price overrides (0 rows is normal)'
SELECT p.full_name, o.permission_key, o.override_type, o.reason
FROM user_permission_overrides o JOIN profiles p ON p.id = o.profile_id JOIN roles r ON r.id = p.role_id
WHERE r.slug IN ('maintenance_manager', 'super_admin')
  AND (o.permission_key = 'costs.view' OR o.permission_key LIKE 'material_prices.%')
ORDER BY 1, 2;

ROLLBACK;
