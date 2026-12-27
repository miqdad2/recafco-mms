-- WRITES DATA. Run only when the application goes back to a release WITHOUT
-- Correct Unit Cost (0618d53 or cf457ef), with MMS stopped, after a backup:
--
--   psql -X -v ON_ERROR_STOP=1 -d <database> -f rollback-unit-cost-corrections.sql
--
-- Why: those releases do not read inventory_unit_cost_corrections. A closed Job
-- Card with no saved issue price would take the corrected cost and its total
-- would change. This puts back the cost each corrected stock record had before
-- its first correction, and keeps the corrected cost in
-- inventory_unit_cost_rollback so rollforward-unit-cost-corrections.sql can
-- return it. The correction history is not touched. No quantity, issue price,
-- Job Card price or default price is changed.
--
-- Meanwhile Inventory Control shows the old costs. The first list shows
-- the closed Job Cards this cannot keep: closed after a correction, with no
-- saved price.
\pset pager off
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE offline_inventory_movements IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE IF NOT EXISTS inventory_unit_cost_rollback (
  movement_id          uuid PRIMARY KEY REFERENCES offline_inventory_movements(id) ON DELETE RESTRICT,
  corrected_unit_cost  numeric(14,6) NOT NULL,
  corrected_total_cost numeric(14,3) NOT NULL,
  original_unit_cost   numeric(14,6),
  original_total_cost  numeric(14,3),
  saved_at             timestamptz NOT NULL DEFAULT now()
);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM inventory_unit_cost_rollback) THEN
    RAISE EXCEPTION 'The corrected costs were already put aside. Run the roll-forward script first.';
  END IF;
END $$;

\echo Closed after a correction with no saved issue price: check these totals, the older release may show the original cost:
SELECT DISTINCT w.work_order_number, i.manual_material_name AS material, i.unit
FROM offline_inventory_movements i
JOIN work_orders w ON w.id = i.related_work_order_id AND w.status = 'Closed' AND w.deleted_at IS NULL
JOIN LATERAL (SELECT max(decided_at) AS closed_at FROM approvals a WHERE a.work_order_id = w.id AND a.status = 'Closed') c ON true
JOIN offline_inventory_movements s ON s.movement_type <> 'ISSUED' AND lower(btrim(s.unit)) = lower(btrim(i.unit))
  AND (s.part_id = i.part_id OR (s.part_id IS NULL AND i.part_id IS NULL AND lower(btrim(s.manual_material_name)) = lower(btrim(i.manual_material_name))))
JOIN inventory_unit_cost_corrections k ON k.movement_id = s.id AND k.corrected_at <= c.closed_at
WHERE i.movement_type = 'ISSUED' AND i.deleted_at IS NULL AND i.unit_cost IS NULL
ORDER BY 1, 2;

INSERT INTO inventory_unit_cost_rollback (movement_id, corrected_unit_cost, corrected_total_cost, original_unit_cost, original_total_cost)
SELECT m.id, m.unit_cost, m.total_cost, f.previous_unit_cost, f.previous_total_cost
FROM offline_inventory_movements m
JOIN LATERAL (SELECT previous_unit_cost, previous_total_cost FROM inventory_unit_cost_corrections k WHERE k.movement_id = m.id ORDER BY corrected_at LIMIT 1) f ON true;

UPDATE offline_inventory_movements m
SET unit_cost = r.original_unit_cost, total_cost = r.original_total_cost
FROM inventory_unit_cost_rollback r WHERE r.movement_id = m.id;

\echo Stock records put back to their original cost:
SELECT count(*) AS records FROM inventory_unit_cost_rollback;
COMMIT;
