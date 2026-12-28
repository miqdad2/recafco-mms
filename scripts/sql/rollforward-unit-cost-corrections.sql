-- LAST RESORT, NOT FOR ROUTINE RECOVERY (scripts/release/combined-pricing/ROLLBACK.md).
-- Only after rollback-unit-cost-corrections.sql was applied. Run it before
-- starting a release WITH Correct Unit Cost again, with MMS stopped and after a
-- backup:
--
--   1. List only, changes nothing:
--      psql -X -v ON_ERROR_STOP=1 -d <database> -f rollforward-unit-cost-corrections.sql
--   2. Apply:
--      psql -X -v ON_ERROR_STOP=1 -v apply=yes -d <database> -f rollforward-unit-cost-corrections.sql
--
-- Returns the corrected costs and removes the prices the rollback saved, except
-- any price that was changed or confirmed since: those stay. A card closed while
-- the older release was running keeps the total it was closed with; where it has
-- no saved price, that price is saved on the issue and stays there. One
-- transaction: if any closed total, or any unknown price, would change, nothing
-- is changed. It never touches the correction history.
\pset pager off
\if :{?apply}
\else
  \set apply no
\endif
SELECT :'apply' = 'yes' AS applying \gset
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE offline_inventory_movements, work_orders, approvals, work_order_required_parts, inventory_unit_cost_corrections, job_card_material_cost_changes IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF to_regclass('public.inventory_unit_cost_rollback') IS NULL OR NOT EXISTS (SELECT 1 FROM inventory_unit_cost_rollback WHERE rolled_forward_at IS NULL) THEN
    RAISE EXCEPTION 'There is no rollback to return from. Nothing was changed.';
  END IF;
  IF EXISTS (SELECT 1 FROM inventory_unit_cost_rollback_receipts r JOIN inventory_unit_cost_rollback o ON o.run_id = r.run_id AND o.rolled_forward_at IS NULL
             LEFT JOIN offline_inventory_movements m ON m.id = r.movement_id
             WHERE m.id IS NULL OR m.unit_cost IS DISTINCT FROM r.original_unit_cost OR m.total_cost IS DISTINCT FROM r.original_total_cost) THEN
    RAISE EXCEPTION 'A stock record was changed since the rollback. Nothing was changed; check it first.';
  END IF;
END $$;
CREATE TEMP TABLE ucr_run ON COMMIT DROP AS SELECT run_id, rolled_back_at FROM inventory_unit_cost_rollback WHERE rolled_forward_at IS NULL;

\ir unit-cost-rollback-rules.sql
UPDATE ucr_stock s SET cost_after = r.corrected_unit_cost, total_after = r.corrected_total_cost
FROM inventory_unit_cost_rollback_receipts r JOIN ucr_run USING (run_id) WHERE r.movement_id = s.id;

-- Prices the rollback saved: removed only when nobody touched or confirmed them.
CREATE TEMP TABLE ucr_saved ON COMMIT DROP AS
SELECT i.movement_id, i.work_order_id, i.saved_unit_cost,
  CASE
    WHEN m.id IS NULL OR m.deleted_at IS NOT NULL THEN 'kept: the issue was removed'
    WHEN m.unit_cost IS DISTINCT FROM i.saved_unit_cost OR m.total_cost IS DISTINCT FROM i.saved_total_cost OR m.unit_cost_source IS DISTINCT FROM 'automatic'
      OR m.updated_at IS DISTINCT FROM i.issue_updated_at THEN 'kept: changed after the rollback'
    WHEN EXISTS (SELECT 1 FROM job_card_material_cost_changes c WHERE c.movement_id = m.id AND c.changed_at >= r.rolled_back_at) THEN 'kept: price changed or confirmed after the rollback'
    WHEN w.status IS DISTINCT FROM 'Closed' OR w.deleted_at IS NOT NULL OR EXISTS (SELECT 1 FROM approvals a WHERE a.work_order_id = w.id AND a.decided_at >= r.rolled_back_at) THEN 'kept: the Job Card was reviewed again after the rollback'
    ELSE 'removed' END AS outcome
FROM inventory_unit_cost_rollback_issues i JOIN ucr_run r USING (run_id)
LEFT JOIN offline_inventory_movements m ON m.id = i.movement_id LEFT JOIN work_orders w ON w.id = i.work_order_id;
UPDATE ucr_lines l SET saved_after = NULL, source_after = NULL FROM ucr_saved s WHERE s.movement_id = l.issue_id AND s.outcome = 'removed';

CREATE TEMP TABLE ucr_check ON COMMIT DROP AS
SELECT l.*, pg_temp.issue_price(saved_now, source_now, job_card_price, pg_temp.stock_price(key, cutoff, false, false)) AS price_now,
       pg_temp.issue_price(saved_after, source_after, job_card_price, pg_temp.stock_price(key, cutoff, true, true)) AS price_after
FROM ucr_lines l;
-- Removing it would change the total: keep it.
UPDATE ucr_saved s SET outcome = 'kept: the total would change' WHERE outcome = 'removed'
  AND EXISTS (SELECT 1 FROM ucr_check c WHERE c.issue_id = s.movement_id AND c.price_after IS DISTINCT FROM c.price_now);
UPDATE ucr_check c SET saved_after = saved_now, source_after = source_now, price_after = price_now
FROM ucr_saved s WHERE s.movement_id = c.issue_id AND s.outcome = 'kept: the total would change';

\echo
\echo '1. Prices the rollback saved on issues:'
SELECT w.work_order_number AS job_card, s.movement_id AS issue_id, s.saved_unit_cost, m.unit_cost AS price_now, s.outcome
FROM ucr_saved s LEFT JOIN work_orders w ON w.id = s.work_order_id LEFT JOIN offline_inventory_movements m ON m.id = s.movement_id ORDER BY 1, 2;
\echo '2. Closed while the older release was running, no saved price: the price they were closed with is saved and stays:'
SELECT DISTINCT work_order_number AS job_card, material, issue_id, issued_on, quantity, price_now AS price_to_save, round(quantity * price_now, 3) AS amount
FROM ucr_check WHERE issue_id IS NOT NULL AND saved_now IS NULL AND price_now IS NOT NULL AND price_after IS DISTINCT FROM price_now ORDER BY 1, 2;
\echo '3. New issues that saved an uncorrected cost while the older release was running (NOT changed by this script; check them):'
SELECT DISTINCT i.id AS issue_id, w.work_order_number AS job_card, w.status, coalesce(i.manual_material_name, i.part_id::text) AS material, i.movement_date AS issued_on, i.quantity, i.unit_cost AS saved_cost, s.cost_after AS corrected_cost
FROM offline_inventory_movements i JOIN ucr_run r ON i.created_at >= r.rolled_back_at
JOIN LATERAL (SELECT x.* FROM ucr_stock x WHERE x.key = pg_temp.material_key(i.part_id, i.manual_material_name, i.unit) AND x.deleted_at IS NULL AND x.cost_after IS NOT NULL ORDER BY x.movement_date DESC, x.created_at DESC LIMIT 1) s ON true
LEFT JOIN work_orders w ON w.id = i.related_work_order_id
WHERE i.movement_type = 'ISSUED' AND i.deleted_at IS NULL AND i.unit_cost_source = 'automatic' AND s.cost_after IS DISTINCT FROM s.cost_now AND i.unit_cost IS DISTINCT FROM s.cost_after ORDER BY 2;
\echo '4. REPORTING PERIODS THAT WILL SHOW DIFFERENT AMOUNTS after this script (KWD):'
SELECT to_char(period, 'YYYY-MM') AS month, report, sum(change) AS change FROM (
  SELECT movement_date AS period, CASE movement_type WHEN 'RECEIVED' THEN 'Received Value' ELSE 'Opening stock cost' END AS report,
         coalesce(total_after, round(quantity * cost_after, 3), 0) - coalesce(total_now, round(quantity * cost_now, 3), 0) AS change
  FROM ucr_stock WHERE deleted_at IS NULL AND cost_now IS DISTINCT FROM cost_after
  UNION ALL SELECT m.movement_date, 'Issued Value', -m.total_cost FROM ucr_saved s JOIN offline_inventory_movements m ON m.id = s.movement_id WHERE s.outcome = 'removed'
  UNION ALL SELECT issued_on, 'Issued Value', amount FROM (
    SELECT DISTINCT issue_id, issued_on, round(quantity * price_now, 3) AS amount FROM ucr_check
    WHERE issue_id IS NOT NULL AND saved_now IS NULL AND price_now IS NOT NULL AND price_after IS DISTINCT FROM price_now) i
) p GROUP BY 1, 2 ORDER BY 1, 2;

DO $$ DECLARE bad text; BEGIN
  SELECT string_agg(DISTINCT work_order_number, ', ') INTO bad FROM ucr_check
  WHERE (price_now IS NULL AND price_after IS NOT NULL) OR (issue_id IS NULL AND (price_now IS NULL) <> (price_after IS NULL))
     OR (issue_id IS NOT NULL AND saved_now IS NOT NULL AND price_after IS DISTINCT FROM price_now);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A closed total or an unknown price would change and cannot be kept: %. Nothing was changed.', bad; END IF;
END $$;

\if :applying
INSERT INTO inventory_unit_cost_rollback_issues (run_id, movement_id, work_order_id, closed_at, saved_at_step, saved_unit_cost, saved_total_cost, issue_updated_at, outcome)
SELECT DISTINCT r.run_id, c.issue_id, c.work_order_id, c.cutoff, 'roll_forward', c.price_now, round(c.quantity * c.price_now, 3), m.updated_at, 'stays: closed while the older release was running'
FROM ucr_check c JOIN offline_inventory_movements m ON m.id = c.issue_id, ucr_run r
WHERE c.saved_now IS NULL AND c.price_now IS NOT NULL AND c.price_after IS DISTINCT FROM c.price_now;
UPDATE offline_inventory_movements m SET unit_cost = i.saved_unit_cost, total_cost = i.saved_total_cost, unit_cost_source = 'automatic'
FROM inventory_unit_cost_rollback_issues i JOIN ucr_run USING (run_id) WHERE i.movement_id = m.id AND i.saved_at_step = 'roll_forward' AND m.unit_cost IS NULL;
UPDATE offline_inventory_movements m SET unit_cost = NULL, total_cost = NULL, unit_cost_source = NULL FROM ucr_saved s WHERE s.movement_id = m.id AND s.outcome = 'removed';
UPDATE offline_inventory_movements m SET unit_cost = r.corrected_unit_cost, total_cost = r.corrected_total_cost
FROM inventory_unit_cost_rollback_receipts r JOIN ucr_run USING (run_id) WHERE r.movement_id = m.id;
UPDATE inventory_unit_cost_rollback_issues i SET outcome = s.outcome FROM ucr_saved s, ucr_run r WHERE i.run_id = r.run_id AND i.movement_id = s.movement_id;

-- Read everything back as the new release will, and compare every closed card.
DO $$ DECLARE bad text; BEGIN
  UPDATE ucr_stock s SET cost_now = m.unit_cost FROM offline_inventory_movements m WHERE m.id = s.id;
  SELECT string_agg(DISTINCT c.work_order_number, ', ') INTO bad
  FROM ucr_check c LEFT JOIN offline_inventory_movements m ON m.id = c.issue_id
  WHERE (c.issue_id IS NOT NULL OR (c.price_now IS NULL) <> (coalesce(c.job_card_price, pg_temp.stock_price(c.key, c.cutoff, false, true)) IS NULL))
    AND pg_temp.issue_price(m.unit_cost, m.unit_cost_source, c.job_card_price, pg_temp.stock_price(c.key, c.cutoff, false, true)) IS DISTINCT FROM c.price_now;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'After the change these closed Job Cards would be different: %. Nothing was changed.', bad; END IF;
END $$;
UPDATE inventory_unit_cost_rollback SET rolled_forward_at = clock_timestamp(), rolled_forward_by = session_user WHERE run_id = (SELECT run_id FROM ucr_run);
\echo 'APPLIED. Closed Job Card prices checked: no difference.'
SELECT (SELECT count(*) FROM inventory_unit_cost_rollback_receipts JOIN ucr_run USING (run_id)) AS stock_records_returned,
       (SELECT count(*) FROM ucr_saved WHERE outcome = 'removed') AS saved_prices_removed, (SELECT count(*) FROM ucr_saved WHERE outcome <> 'removed') AS saved_prices_kept;
COMMIT;
\else
ROLLBACK;
\echo 'LIST ONLY. Nothing was changed. Add -v apply=yes to apply.'
\endif
