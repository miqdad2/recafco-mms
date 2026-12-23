-- Issue price kept on the issue: where an ISSUED movement's unit_cost came from.
--
-- From this release, every new ISSUED movement stores its unit price at the
-- moment of issue (offline_inventory_movements.unit_cost / total_cost, both
-- already in the table) so a later receipt price never re-prices it:
--   * 'manual'    — an authorized user (cost permission) typed the price;
--   * 'automatic' — the material's last known unit cost at that moment
--                   (receipts / opening stock only), used when no price was
--                   typed and one was known;
--   * NULL        — no price known at issue (unknown — never stored as 0), or
--                   any movement written before this release, or a non-issue
--                   movement.
-- A genuine zero-cost issue is unit_cost = 0 with a source; unknown is NULL.
--
-- Additive only: one nullable column and a check. No existing row is changed
-- or re-priced; issues made before this release keep NULL here and are
-- priced exactly as before (the material's last known unit cost).
--
-- Rollback (deploy the previous code first; it never reads this column):
--   ALTER TABLE offline_inventory_movements
--     DROP CONSTRAINT offline_inventory_movements_unit_cost_source_check,
--     DROP COLUMN unit_cost_source;
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261223000000_issue_unit_cost_source';

ALTER TABLE offline_inventory_movements
  ADD COLUMN unit_cost_source text NULL,
  ADD CONSTRAINT offline_inventory_movements_unit_cost_source_check
    CHECK (unit_cost_source IS NULL OR (unit_cost_source IN ('manual', 'automatic') AND unit_cost IS NOT NULL));
