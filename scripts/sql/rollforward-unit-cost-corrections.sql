-- WRITES DATA. Run before starting a release WITH Correct Unit Cost again, only
-- when rollback-unit-cost-corrections.sql was used. MMS stopped, after a backup:
--
--   psql -X -v ON_ERROR_STOP=1 -d <database> -f rollforward-unit-cost-corrections.sql
--
-- Returns the corrected costs put aside by the rollback. It stops without
-- changing anything if one of those stock records was changed in between.
\pset pager off
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE offline_inventory_movements IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM inventory_unit_cost_rollback r JOIN offline_inventory_movements m ON m.id = r.movement_id
    WHERE m.unit_cost IS DISTINCT FROM r.original_unit_cost OR m.total_cost IS DISTINCT FROM r.original_total_cost
  ) THEN
    RAISE EXCEPTION 'A stock record was changed since the rollback. Nothing was changed; check it first.';
  END IF;
END $$;
UPDATE offline_inventory_movements m
SET unit_cost = r.corrected_unit_cost, total_cost = r.corrected_total_cost
FROM inventory_unit_cost_rollback r WHERE r.movement_id = m.id;
\echo Corrected costs returned:
SELECT count(*) AS records FROM inventory_unit_cost_rollback;
DROP TABLE inventory_unit_cost_rollback;
COMMIT;
