-- LAST RESORT, NOT FOR ROUTINE RECOVERY. The recommended way back is a
-- fallback build, which changes no data:
-- scripts/release/combined-pricing/ROLLBACK.md.
--
-- For running a release that does not read inventory_unit_cost_corrections
-- (0618d53 or cf457ef, unpatched). With MMS stopped and after a backup:
--
--   1. List only, changes nothing:
--      psql -X -v ON_ERROR_STOP=1 -d <database> -f rollback-unit-cost-corrections.sql
--   2. Apply:
--      psql -X -v ON_ERROR_STOP=1 -v apply=yes -d <database> -f rollback-unit-cost-corrections.sql
--
-- It puts back the cost each corrected stock record had before its first
-- correction, and saves the price in use on the issues of closed Job Cards
-- whose total would otherwise change. Everything it changes is recorded in
-- inventory_unit_cost_rollback (runs), _receipts and _issues. One transaction:
-- if any closed total, or any unknown price, would change, nothing is changed.
--
-- IT CHANGES HISTORICAL REPORTS while the older release runs: Received Value of
-- the months of the corrected receipts, stock value, and Issued Value of the
-- months of the issues that get a price. The lists below show the amounts.
\pset pager off
\if :{?apply}
\else
  \set apply no
\endif
SELECT :'apply' = 'yes' AS applying \gset
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL client_min_messages = warning;
LOCK TABLE offline_inventory_movements, work_orders, approvals, work_order_required_parts, inventory_unit_cost_corrections IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE IF NOT EXISTS inventory_unit_cost_rollback (
  run_id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rolled_back_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  rolled_back_by    text NOT NULL DEFAULT session_user,
  rolled_forward_at timestamptz,
  rolled_forward_by text
);
CREATE UNIQUE INDEX IF NOT EXISTS inventory_unit_cost_rollback_one_open ON inventory_unit_cost_rollback ((true)) WHERE rolled_forward_at IS NULL;
CREATE TABLE IF NOT EXISTS inventory_unit_cost_rollback_receipts (
  run_id               uuid NOT NULL REFERENCES inventory_unit_cost_rollback(run_id),
  movement_id          uuid NOT NULL,
  corrected_unit_cost  numeric(14,6) NOT NULL,
  corrected_total_cost numeric(14,3) NOT NULL,
  original_unit_cost   numeric(14,6),
  original_total_cost  numeric(14,3),
  PRIMARY KEY (run_id, movement_id)
);
-- Issues that had no saved price and got one: at the rollback, or at the
-- roll-forward (cards closed while the older release was running).
CREATE TABLE IF NOT EXISTS inventory_unit_cost_rollback_issues (
  run_id           uuid NOT NULL REFERENCES inventory_unit_cost_rollback(run_id),
  movement_id      uuid NOT NULL,
  work_order_id    uuid NOT NULL,
  closed_at        timestamptz NOT NULL,
  saved_at_step    text NOT NULL CHECK (saved_at_step IN ('rollback', 'roll_forward')),
  saved_unit_cost  numeric(14,6) NOT NULL,
  saved_total_cost numeric(14,3) NOT NULL,
  issue_updated_at timestamptz NOT NULL,
  outcome          text,
  PRIMARY KEY (run_id, movement_id)
);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM inventory_unit_cost_rollback WHERE rolled_forward_at IS NULL) THEN
    RAISE EXCEPTION 'The corrected costs were already put aside. Run the roll-forward script first. Nothing was changed.';
  END IF;
  IF EXISTS (SELECT 1 FROM offline_inventory_movements m
             JOIN LATERAL (SELECT new_unit_cost, new_total_cost FROM inventory_unit_cost_corrections k WHERE k.movement_id = m.id ORDER BY corrected_at DESC LIMIT 1) l ON true
             WHERE m.unit_cost IS DISTINCT FROM l.new_unit_cost OR m.total_cost IS DISTINCT FROM l.new_total_cost) THEN
    RAISE EXCEPTION 'A corrected stock record no longer has its corrected cost. Nothing was changed; check it first.';
  END IF;
END $$;

\ir unit-cost-rollback-rules.sql
UPDATE ucr_stock s SET cost_after = f.previous_unit_cost, total_after = f.previous_total_cost
FROM (SELECT DISTINCT ON (movement_id) movement_id, previous_unit_cost, previous_total_cost FROM inventory_unit_cost_corrections ORDER BY movement_id, corrected_at) f
WHERE f.movement_id = s.id;

CREATE TEMP TABLE ucr_check ON COMMIT DROP AS
SELECT l.*, pg_temp.issue_price(saved_now, source_now, job_card_price, pg_temp.stock_price(key, cutoff, false, true)) AS price_now,
       pg_temp.issue_price(saved_after, source_after, job_card_price, pg_temp.stock_price(key, cutoff, true, false)) AS price_after
FROM ucr_lines l;

\echo
\echo '1. Closed Job Cards whose total would change without a saved price (price_to_save is saved on the issue):'
SELECT DISTINCT work_order_number AS job_card, material, issue_id, issued_on, quantity, price_now AS price_to_save, round(quantity * price_now, 3) AS amount,
       coalesce(round(quantity * price_after, 3)::text, 'unknown') AS older_release_would_show
FROM ucr_check WHERE issue_id IS NOT NULL AND price_now IS NOT NULL AND price_after IS DISTINCT FROM price_now ORDER BY 1, 2;
\echo '2. Stock records put back to their original cost:'
SELECT id AS movement_id, key AS material, movement_type, movement_date, cost_now AS corrected, coalesce(cost_after::text, 'not recorded') AS original
FROM ucr_stock WHERE cost_now IS DISTINCT FROM cost_after ORDER BY 2, 4;
\echo '3. REPORTING PERIODS THAT WILL SHOW DIFFERENT AMOUNTS while the older release runs (KWD):'
SELECT to_char(period, 'YYYY-MM') AS month, report, sum(change) AS change FROM (
  SELECT movement_date AS period, CASE movement_type WHEN 'RECEIVED' THEN 'Received Value' ELSE 'Opening stock cost' END AS report,
         coalesce(total_after, round(quantity * cost_after, 3), 0) - coalesce(total_now, round(quantity * cost_now, 3), 0) AS change
  FROM ucr_stock WHERE deleted_at IS NULL AND cost_now IS DISTINCT FROM cost_after
  UNION ALL
  SELECT issued_on, 'Issued Value', amount FROM (
    SELECT DISTINCT issue_id, issued_on, round(quantity * price_now, 3) AS amount FROM ucr_check
    WHERE issue_id IS NOT NULL AND price_now IS NOT NULL AND price_after IS DISTINCT FROM price_now) i
) p GROUP BY 1, 2 ORDER BY 1, 2;

DO $$ DECLARE bad text; BEGIN
  SELECT string_agg(DISTINCT work_order_number, ', ') INTO bad FROM ucr_check
  WHERE (price_now IS NULL AND price_after IS NOT NULL) OR (issue_id IS NULL AND (price_now IS NULL) <> (price_after IS NULL))
     OR (issue_id IS NOT NULL AND saved_now IS NOT NULL AND price_after IS DISTINCT FROM price_now);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'A closed total or an unknown price would change and cannot be kept: %. Nothing was changed.', bad; END IF;
END $$;

\if :applying
INSERT INTO inventory_unit_cost_rollback DEFAULT VALUES;
CREATE TEMP TABLE ucr_run ON COMMIT DROP AS SELECT run_id FROM inventory_unit_cost_rollback WHERE rolled_forward_at IS NULL;
INSERT INTO inventory_unit_cost_rollback_receipts
SELECT r.run_id, s.id, s.cost_now, s.total_now, s.cost_after, s.total_after FROM ucr_stock s, ucr_run r WHERE s.id IN (SELECT movement_id FROM inventory_unit_cost_corrections);
INSERT INTO inventory_unit_cost_rollback_issues (run_id, movement_id, work_order_id, closed_at, saved_at_step, saved_unit_cost, saved_total_cost, issue_updated_at)
SELECT DISTINCT r.run_id, c.issue_id, c.work_order_id, c.cutoff, 'rollback', c.price_now, round(c.quantity * c.price_now, 3), m.updated_at
FROM ucr_check c JOIN offline_inventory_movements m ON m.id = c.issue_id, ucr_run r
WHERE c.price_now IS NOT NULL AND c.price_after IS DISTINCT FROM c.price_now;

UPDATE offline_inventory_movements m SET unit_cost = r.original_unit_cost, total_cost = r.original_total_cost
FROM inventory_unit_cost_rollback_receipts r JOIN ucr_run USING (run_id) WHERE r.movement_id = m.id;
UPDATE offline_inventory_movements m SET unit_cost = i.saved_unit_cost, total_cost = i.saved_total_cost, unit_cost_source = 'automatic'
FROM inventory_unit_cost_rollback_issues i JOIN ucr_run USING (run_id) WHERE i.movement_id = m.id AND m.unit_cost IS NULL;

-- Read everything back as the older release will, and compare every closed card.
DO $$ DECLARE bad text; BEGIN
  UPDATE ucr_stock s SET cost_now = m.unit_cost FROM offline_inventory_movements m WHERE m.id = s.id;
  SELECT string_agg(DISTINCT c.work_order_number, ', ') INTO bad
  FROM ucr_check c LEFT JOIN offline_inventory_movements m ON m.id = c.issue_id
  WHERE (c.issue_id IS NOT NULL OR (c.price_now IS NULL) <> (coalesce(c.job_card_price, pg_temp.stock_price(c.key, c.cutoff, false, false)) IS NULL))
    AND pg_temp.issue_price(m.unit_cost, m.unit_cost_source, c.job_card_price, pg_temp.stock_price(c.key, c.cutoff, false, false)) IS DISTINCT FROM c.price_now;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'After the change these closed Job Cards would be different: %. Nothing was changed.', bad; END IF;
END $$;
\echo 'APPLIED. Closed Job Card prices checked: no difference.'
SELECT (SELECT count(*) FROM inventory_unit_cost_rollback_receipts JOIN ucr_run USING (run_id)) AS stock_records, (SELECT count(*) FROM inventory_unit_cost_rollback_issues JOIN ucr_run USING (run_id)) AS issues_given_a_price;
COMMIT;
\else
ROLLBACK;
\echo 'LIST ONLY. Nothing was changed. Add -v apply=yes to apply.'
\endif
