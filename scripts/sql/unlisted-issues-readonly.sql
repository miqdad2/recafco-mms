-- READ ONLY. Stock issued to a Job Card for a material that is not on its list,
-- so its charge is missing from the Job Card total. After the 2026-12-30 fix:
--  - open Job Cards: the material is added when closure is requested;
--  - Closure Requested: return it for correction, then request closure again;
--  - Closed: never changed. This list shows what is missing from each total.
BEGIN TRANSACTION READ ONLY;

SELECT w.work_order_number AS job_card, w.status, coalesce(p.part_name, m.manual_material_name) AS material,
       sum(m.quantity) AS issued, m.unit, sum(m.total_cost) AS saved_charge_kwd, count(*) FILTER (WHERE m.unit_cost IS NULL) AS issues_without_price
FROM offline_inventory_movements m
JOIN work_orders w ON w.id = m.related_work_order_id AND w.deleted_at IS NULL
LEFT JOIN parts p ON p.id = m.part_id
WHERE m.movement_type = 'ISSUED' AND m.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM work_order_required_parts r
    WHERE r.work_order_id = w.id AND r.entry_type = 'inventory'
      AND CASE WHEN m.part_id IS NOT NULL THEN r.part_id = m.part_id
               ELSE r.part_id IS NULL AND lower(btrim(r.description)) = lower(btrim(m.manual_material_name)) AND lower(btrim(r.unit_of_measure)) = lower(btrim(m.unit)) END)
GROUP BY 1, 2, 3, m.unit
ORDER BY (w.status = 'Closed'), 1, 3;

ROLLBACK;
