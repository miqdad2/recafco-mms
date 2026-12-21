-- Service Contracts & Warranty: dedicated write permission.
--
-- Adds service_contracts.manage (create and edit Service Contracts and
-- Warranties, add and remove their files) and grants it to the roles that
-- keep these records. Checked by canManageServiceContracts()
-- (lib/security/permissions.ts), which also requires assets.view.
--
-- Viewing is unchanged: every role holding assets.view (including CEO /
-- Management and Viewer / Auditor) keeps read-only access. Technician has
-- neither permission. No existing permission or grant is changed or removed.
--
-- Additive and idempotent (ON CONFLICT DO NOTHING); safe to re-run.
--
-- Rollback (removes only what this migration added):
--   DELETE FROM role_permissions
--    WHERE permission_id = (SELECT id FROM permissions WHERE key = 'service_contracts.manage');
--   DELETE FROM permissions WHERE key = 'service_contracts.manage';
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261221010000_service_contracts_manage_permission';
-- user_permission_overrides stores the key as text (no foreign key); remove
-- any override rows for 'service_contracts.manage' too, or they linger unused.
-- Roll back the code first: without this permission no one but Super Admin
-- can create or edit these records.

INSERT INTO permissions (key, description)
VALUES ('service_contracts.manage', 'Create and edit Service Contracts & Warranties and manage their files')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id, created_at)
SELECT r.id, p.id, NOW()
FROM roles r
CROSS JOIN permissions p
WHERE r.slug IN (
    'super_admin',
    'maintenance_manager',
    'maintenance_supervisor',
    'maintenance_data_entry',
    'purchase_manager'
  )
  AND p.key = 'service_contracts.manage'
ON CONFLICT DO NOTHING;
