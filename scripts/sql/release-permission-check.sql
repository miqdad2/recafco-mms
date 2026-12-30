-- Production permission check for the combined release (READ-ONLY).
-- Lists only; changes nothing. Works before and after the pending migrations.
--   psql -h <host> -U <user> -d <db> -f scripts/sql/release-permission-check.sql
--
-- The release changes no role permission by itself beyond its migrations. This
-- shows whether the accounts in production hold what the screens expect.
-- Every line of query 1 should say OK. Query 2 lists active accounts; query 3
-- lists personal overrides, which can switch a right off for one person.

BEGIN TRANSACTION READ ONLY;

\echo '-- 1. role permissions the release relies on'
WITH need(slug, permission, what) AS (VALUES
  ('maintenance_data_entry', 'work_orders.manage',    'Edit Job Card, Materials tab'),
  ('maintenance_data_entry', 'parts_requests.create', 'Request Materials for This Job'),
  ('maintenance_data_entry', 'parts_requests.edit',   'Correct a returned request'),
  ('maintenance_data_entry', 'assets.view',           'Assets register'),
  ('maintenance_data_entry', 'assets.manage',         'Add Asset / Edit Asset (only if the asset changes are released)'),
  ('maintenance_manager',    'parts_requests.approve','Approve a shortage, Return Request for Correction'),
  ('maintenance_manager',    'work_orders.close',     'Closure Review'),
  ('maintenance_manager',    'assets.manage',         'Assets')
)
SELECT n.slug AS role, n.permission, n.what,
       CASE WHEN EXISTS (SELECT 1 FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id
                         WHERE r.slug = n.slug AND p.key::text = n.permission) THEN 'OK' ELSE 'MISSING' END AS result
FROM need n ORDER BY 1, 2;

\echo '-- 2. accounts per role (Correct Inventory is for super_admin only)'
SELECT r.slug AS role, p.full_name, p.can_view_costs,
       p.is_active AND p.deleted_at IS NULL AND EXISTS (SELECT 1 FROM auth_users a WHERE a.profile_id = p.id AND a.is_active AND a.deleted_at IS NULL) AS can_sign_in
FROM profiles p JOIN roles r ON r.id = p.role_id
WHERE r.slug IN ('super_admin', 'maintenance_manager', 'maintenance_data_entry') AND p.deleted_at IS NULL
ORDER BY 1, 2;

\echo '-- 3. personal overrides of those accounts (0 rows is normal)'
SELECT r.slug AS role, p.full_name, o.permission_key, o.override_type, o.reason
FROM user_permission_overrides o JOIN profiles p ON p.id = o.profile_id JOIN roles r ON r.id = p.role_id
WHERE r.slug IN ('super_admin', 'maintenance_manager', 'maintenance_data_entry')
ORDER BY 1, 2, 3;

ROLLBACK;
