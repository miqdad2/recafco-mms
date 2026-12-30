-- READ ONLY. Lists the seven migrations this release adds and whether each is
-- already applied. Before the release every row must say "pending", with 71
-- applied, 0 failed and 0 unknown. After it: "applied", 78, 0 and 0.
-- Run: psql -X -v ON_ERROR_STOP=1 -f scripts/sql/release-pending-migrations.sql
-- The full check is scripts/release/combined-pricing/preflight-readonly.ps1.
BEGIN TRANSACTION READ ONLY;

SELECT current_database() AS database, inet_server_addr() AS server, inet_server_port() AS port;

WITH expected(name) AS (VALUES
  ('20261227000000_material_price_permissions'),
  ('20261228000000_material_price_issue_request_receipt'),
  ('20261229000000_request_price_verification_guard'),
  ('20261230000000_inventory_unit_cost_corrections'),
  ('20261231000000_data_entry_inventory_cost_default'),
  ('20270101000000_unit_cost_correction_reason_optional'),
  ('20270102000000_purchase_costs_and_estimates'))
SELECT e.name AS migration,
       CASE WHEN EXISTS (SELECT 1 FROM _prisma_migrations m WHERE m.migration_name = e.name
                          AND m.finished_at IS NOT NULL AND m.rolled_back_at IS NULL)
            THEN 'applied' ELSE 'pending' END AS state
FROM expected e ORDER BY e.name;

-- "unknown_newer": applied, but later than the last migration production should
-- have and not one of the seven. The preflight script compares the whole list.
SELECT count(DISTINCT migration_name) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied,
       count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) AS failed_or_unfinished,
       count(DISTINCT migration_name) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
         AND migration_name > '20261226000000_supervisor_involvement'
         AND migration_name NOT IN (
           '20261227000000_material_price_permissions',
           '20261228000000_material_price_issue_request_receipt',
           '20261229000000_request_price_verification_guard',
           '20261230000000_inventory_unit_cost_corrections',
           '20261231000000_data_entry_inventory_cost_default',
           '20270101000000_unit_cost_correction_reason_optional',
           '20270102000000_purchase_costs_and_estimates')) AS unknown_newer
FROM _prisma_migrations;

ROLLBACK;
