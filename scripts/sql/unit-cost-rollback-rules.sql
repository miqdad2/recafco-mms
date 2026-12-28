-- Shared by rollback-unit-cost-corrections.sql and
-- rollforward-unit-cost-corrections.sql (they include it). Creates temporary
-- objects only; run alone it does nothing useful.
--
-- The Job Card pricing rule, as the application applies it to a CLOSED card
-- (lib/work-orders/material-cost-rules.ts, closed-card-stock-price.ts):
--   price saved on purpose on the issue; else the Job Card price of the line;
--   else the price saved automatically at issue; else the stock price known at
--   the latest closure approval. No closure approval on record = unknown.
-- Releases differ in the last step only: with Correct Unit Cost the cost in
-- force at the closure is used; an older release uses the cost recorded now.

CREATE FUNCTION pg_temp.material_key(part uuid, material text, unit text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN part IS NOT NULL THEN 'part:' || part
              ELSE 'manual:' || lower(btrim(coalesce(material, ''), E' \t\r\n\u00a0')) || '|' || lower(btrim(unit, E' \t\r\n\u00a0')) END
$$;

-- Receipts and opening stock: the cost recorded now, and after this script.
CREATE TEMP TABLE ucr_stock ON COMMIT DROP AS
SELECT m.id, pg_temp.material_key(m.part_id, m.manual_material_name, m.unit) AS key, m.movement_type, m.movement_date, m.quantity,
       date_trunc('milliseconds', m.created_at) AS created_at, date_trunc('milliseconds', m.deleted_at) AS deleted_at,
       m.unit_cost AS cost_now, m.unit_cost AS cost_after, m.total_cost AS total_now, m.total_cost AS total_after
FROM offline_inventory_movements m WHERE m.movement_type <> 'ISSUED';
CREATE INDEX ON ucr_stock (key);

-- The stock price of a material at `cutoff`. use_history = the release reads the corrections.
CREATE FUNCTION pg_temp.stock_price(wanted text, cutoff timestamptz, after_change boolean, use_history boolean) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT p.cost FROM pg_temp.ucr_stock s
  LEFT JOIN LATERAL (
    SELECT k.previous_unit_cost, true AS found FROM inventory_unit_cost_corrections k
    WHERE use_history AND k.movement_id = s.id AND date_trunc('milliseconds', k.corrected_at) > cutoff
    ORDER BY k.corrected_at LIMIT 1) f ON true
  CROSS JOIN LATERAL (SELECT CASE WHEN f.found THEN f.previous_unit_cost WHEN after_change THEN s.cost_after ELSE s.cost_now END AS cost) p
  WHERE s.key = wanted AND s.created_at <= cutoff AND (s.deleted_at IS NULL OR s.deleted_at > cutoff) AND p.cost IS NOT NULL
  ORDER BY s.movement_date DESC, s.created_at DESC LIMIT 1
$$;

-- One row per material line of every closed Job Card and issue of it (issue_id
-- NULL = nothing issued on that line), with the price saved on the issue now
-- and after this script.
CREATE TEMP TABLE ucr_lines ON COMMIT DROP AS
SELECT w.id AS work_order_id, w.work_order_number, l.id AS line_id, l.description AS material, l.unit_of_measure AS unit,
       pg_temp.material_key(l.part_id, l.description, l.unit_of_measure) AS key, l.estimated_unit_cost AS job_card_price,
       date_trunc('milliseconds', c.closed_at) AS cutoff, i.id AS issue_id, i.movement_date AS issued_on, i.quantity,
       i.unit_cost AS saved_now, i.unit_cost_source AS source_now, i.unit_cost AS saved_after, i.unit_cost_source AS source_after
FROM work_orders w
JOIN work_order_required_parts l ON l.work_order_id = w.id AND l.entry_type = 'inventory'
CROSS JOIN LATERAL (SELECT max(a.decided_at) AS closed_at FROM approvals a WHERE a.work_order_id = w.id AND a.status = 'Closed') c
LEFT JOIN offline_inventory_movements i ON i.related_work_order_id = w.id AND i.movement_type = 'ISSUED' AND i.deleted_at IS NULL
  AND pg_temp.material_key(i.part_id, i.manual_material_name, i.unit) = pg_temp.material_key(l.part_id, l.description, l.unit_of_measure)
WHERE w.status = 'Closed' AND w.deleted_at IS NULL;

CREATE FUNCTION pg_temp.issue_price(saved numeric, source text, job_card_price numeric, stock numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN saved IS NOT NULL AND source IS DISTINCT FROM 'automatic' THEN saved ELSE coalesce(job_card_price, saved, stock) END
$$;
