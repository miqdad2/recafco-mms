# RECAFCO MMS - duplicate material check (READ ONLY).
#
# Shows every record of one material, where its stock came from, everything
# linked to it, which receipt could be the mistaken one and what undoing each
# receipt would change (calculated only, never written), and whether the
# records could be combined safely.
#
# Run on the production server, in Windows PowerShell:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\check-duplicate-material-readonly.ps1 -AppPath "D:\path\to\live\mms"
#
# -AppPath is the folder the live application runs from (it holds .env).
# The database session is read-only: PostgreSQL itself refuses any change.
# Nothing is started, stopped or written, and no user name, password or
# connection string is printed.
param(
  [Parameter(Mandatory = $true)][string]$AppPath,
  [string]$Database = 'recafco_maintenance',
  [string]$Material = 'REFLECTING LIGHT (YELLOW COLOUR)',
  [string]$Request = 'REC/STORE/PR/0071',
  [string]$JobCard = 'REC/MD/AUTO/JOB/0007',
  # First characters of the movement IDs shown in Material Details.
  [string]$ReceiptA = '842d0486',
  [string]$ReceiptB = 'a44a8ddf'
)
$ErrorActionPreference = 'Stop'
function Stop-Check([string]$Why) { throw "STOPPED: $Why" }
$saved = @{}
foreach ($n in 'PGPASSWORD', 'PGOPTIONS', 'PGCLIENTENCODING', 'PGCONNECT_TIMEOUT') { $saved[$n] = [Environment]::GetEnvironmentVariable($n) }
$savedOutput = $OutputEncoding
$savedConsole = [Console]::OutputEncoding

$Sql = @'
\set ON_ERROR_STOP on
\pset pager off
\pset null '-'
\pset footer off
BEGIN TRANSACTION READ ONLY ISOLATION LEVEL REPEATABLE READ;
SET LOCAL statement_timeout = '30s';
SELECT to_regclass('public.inventory_unit_cost_corrections') IS NOT NULL AS has_corrections,
       to_regclass('public.inventory_cost_estimates') IS NOT NULL AS has_estimates,
       to_regclass('public.opening_stock_import_rows') IS NOT NULL AS has_import_rows,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
               AND table_name = 'inventory_material_settings' AND column_name = 'default_job_card_price') AS has_default_price,
       (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND
          ((table_name = 'offline_inventory_movements' AND column_name = 'unit_cost_source')
           OR (table_name = 'work_order_required_parts' AND column_name = 'estimated_unit_cost'))) = 2 AS has_job_prices \gset

\echo
\echo == 0. Database
SELECT current_database() AS database, current_setting('transaction_read_only') AS read_only,
       to_char(now() AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI') AS kuwait_time,
       (SELECT max(migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS latest_migration;

-- Names are compared without case, spaces or punctuation, so look-alikes show too.
\echo
\echo == 1. Records of this material
WITH movs AS (
  SELECT m.*, coalesce(p.part_name, m.manual_material_name) AS material,
         CASE WHEN m.part_id IS NOT NULL THEN 'part:' || m.part_id
              ELSE 'manual:' || lower(btrim(m.manual_material_name)) || '|' || lower(btrim(m.unit)) END AS material_key
  FROM offline_inventory_movements m LEFT JOIN parts p ON p.id = m.part_id
  WHERE m.deleted_at IS NULL
    AND regexp_replace(upper(coalesce(p.part_name, m.manual_material_name)), '[^A-Z0-9]', '', 'g')
      = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g')
), totals AS (
  SELECT material_key, min(material) AS material, min(unit) AS stock_unit,
         sum(quantity) FILTER (WHERE movement_type = 'OPENING_STOCK') AS opening,
         sum(quantity) FILTER (WHERE movement_type = 'RECEIVED') AS received,
         sum(quantity) FILTER (WHERE movement_type = 'ISSUED') AS issued,
         sum(CASE WHEN movement_type = 'ISSUED' THEN -quantity WHEN movement_type IN ('RECEIVED', 'OPENING_STOCK') THEN quantity ELSE 0 END) AS balance,
         (array_agg(unit_cost ORDER BY movement_date DESC, created_at DESC) FILTER (WHERE unit_cost IS NOT NULL AND movement_type <> 'ISSUED'))[1] AS last_cost,
         min(created_at) AS first_recorded
  FROM movs GROUP BY material_key
)
SELECT t.material, s.item_code, t.stock_unit, s.purchase_unit,
       CASE WHEN s.conversion_quantity IS NOT NULL THEN '1 ' || s.purchase_unit || ' = ' || trim_scale(s.conversion_quantity) || ' ' || t.stock_unit END AS conversion,
       coalesce(t.opening, 0) AS opening, coalesce(t.received, 0) AS received, coalesce(t.issued, 0) AS issued, t.balance,
       round(t.last_cost, 6) AS last_unit_cost, CASE WHEN t.balance > 0 THEN round(t.balance * t.last_cost, 3) ELSE 0 END AS stock_value,
       s.archived_at IS NOT NULL AS archived, to_char(t.first_recorded AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI') AS first_recorded,
       to_char(s.updated_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI') AS setup_last_changed
FROM totals t
LEFT JOIN inventory_material_settings s
  ON (CASE WHEN s.part_id IS NOT NULL THEN 'part:' || s.part_id
           ELSE 'manual:' || lower(btrim(s.manual_material_name)) || '|' || lower(btrim(s.unit)) END) = t.material_key
ORDER BY t.first_recorded;

\echo
\echo == 2. Every movement, with its source (deleted ones are marked)
SELECT m.id, m.movement_type AS type, m.movement_date AS date, trim_scale(m.quantity) AS qty, m.unit,
       round(m.unit_cost, 6) AS unit_cost, m.total_cost, m.reference_number, m.counterparty, m.purpose, m.remarks,
       pr.parts_request_number AS linked_request, wo.work_order_number AS linked_job_card, wo.status AS job_card_status,
       CASE WHEN m.movement_type <> 'RECEIVED' THEN '-'
            WHEN pr.id IS NOT NULL THEN 'Job Card Materials Request ' || coalesce(pr.parts_request_number, pr.id::text)
            WHEN gr.id IS NOT NULL THEN 'Standalone request ' || gr.request_number
            WHEN m.purpose LIKE 'Process Materials%' THEN 'Process Materials on the Job Card'
            WHEN wo.id IS NOT NULL THEN 'Receive form, Job Card chosen by hand'
            ELSE 'Receive form, no link' END AS receipt_source,
       CASE WHEN m.movement_type <> 'RECEIVED' OR pr.id IS NULL THEN '-'
            WHEN EXISTS (SELECT 1 FROM audit_logs a WHERE a.action = 'parts_request.receive' AND a.entity_id = pr.id AND abs(extract(epoch FROM a.created_at - m.created_at)) < 20)
              THEN 'Store Keeper typed form on the request page (stock goes up, the request does not count it)'
            WHEN EXISTS (SELECT 1 FROM audit_logs a WHERE a.action = 'parts_request.issue' AND a.entity_id = pr.id AND abs(extract(epoch FROM a.created_at - m.created_at)) < 20)
              THEN 'Receive Materials button, list or request page (stock goes up and the request counts it)'
            ELSE 'No matching audit record' END AS entered_through,
       u.full_name AS entered_by, to_char(m.created_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI:SS') AS entered_at,
       to_char(m.updated_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI:SS') AS last_changed_at,
       m.deleted_at IS NOT NULL AS deleted
FROM offline_inventory_movements m
LEFT JOIN parts p ON p.id = m.part_id
LEFT JOIN parts_requests pr ON pr.id = m.parts_request_id
LEFT JOIN work_orders wo ON wo.id = m.related_work_order_id
LEFT JOIN profiles u ON u.id = m.created_by
LEFT JOIN general_inventory_requests gr ON gr.request_number = substring(m.reference_number from '^REC/MAT/GEN/[0-9]+')
WHERE regexp_replace(upper(coalesce(p.part_name, m.manual_material_name)), '[^A-Z0-9]', '', 'g')
    = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g')
ORDER BY m.created_at, m.id \gx

\echo
\echo == 3. The Materials Request asked about, and its lines
SELECT pr.parts_request_number AS request, pr.id AS request_id, i.id AS request_line_id, pr.status,
       to_char(pr.created_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI') AS requested_at, wo.work_order_number AS job_card, wo.status AS job_card_status, i.description,
       trim_scale(i.quantity_requested::numeric) AS requested, i.issued_quantity AS received, i.unit AS unit_on_request,
       i.purchase_unit, trim_scale(i.conversion_quantity) AS conversion, i.unit_price, i.remarks AS line_remarks, i.inventory_material_key AS inventory_link
FROM parts_requests pr LEFT JOIN parts_request_items i ON i.parts_request_id = pr.id LEFT JOIN work_orders wo ON wo.id = pr.work_order_id
WHERE pr.parts_request_number = :'request' ORDER BY i.created_at \gx

\echo
\echo == 4. The Job Card asked about: its material lines and stock movements
SELECT wo.work_order_number AS job_card, wo.status, wo.deleted_at IS NOT NULL AS deleted,
       (SELECT max(a.decided_at) FROM approvals a WHERE a.work_order_id = wo.id AND a.status = 'Closed') AS closure_approved_at,
       r.description AS material_line, trim_scale(r.quantity_required::numeric) AS required, r.unit_of_measure AS unit, r.inventory_material_key AS inventory_link
FROM work_orders wo LEFT JOIN work_order_required_parts r ON r.work_order_id = wo.id
WHERE wo.work_order_number = :'jobcard';
SELECT m.id, m.movement_type AS type, coalesce(p.part_name, m.manual_material_name) AS material, trim_scale(m.quantity) AS qty, m.unit, round(m.unit_cost, 6) AS unit_cost, m.deleted_at IS NOT NULL AS deleted
FROM offline_inventory_movements m JOIN work_orders wo ON wo.id = m.related_work_order_id LEFT JOIN parts p ON p.id = m.part_id
WHERE wo.work_order_number = :'jobcard' ORDER BY m.created_at;

\echo
\echo == 5. Other lines that use this material
SELECT 'Job Card' AS kind, wo.work_order_number AS number, wo.status, r.unit_of_measure AS unit, trim_scale(r.quantity_required::numeric) AS qty, r.inventory_material_key AS inventory_link
FROM work_order_required_parts r JOIN work_orders wo ON wo.id = r.work_order_id
WHERE regexp_replace(upper(r.description), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g')
UNION ALL
SELECT 'Job Card request', pr.parts_request_number, pr.status, i.unit, trim_scale(i.quantity_requested::numeric), i.inventory_material_key
FROM parts_request_items i JOIN parts_requests pr ON pr.id = i.parts_request_id
WHERE regexp_replace(upper(i.description), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g')
UNION ALL
SELECT 'Standalone request', gr.request_number, gr.status, i.unit || coalesce(' (1 = ' || trim_scale(i.conversion_quantity) || ' ' || i.inventory_unit || ')', ''), trim_scale(i.quantity_requested), i.inventory_material_key
FROM general_inventory_request_items i JOIN general_inventory_requests gr ON gr.id = i.request_id
WHERE regexp_replace(upper(i.material_name), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g')
ORDER BY 1, 2;

\echo
\echo == 6. Cost corrections
\if :has_corrections
SELECT c.movement_id, c.unit, trim_scale(c.quantity) AS qty, c.previous_unit_cost, c.new_unit_cost, c.new_total_cost, u.full_name AS corrected_by,
       to_char(c.corrected_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI') AS corrected_at
FROM inventory_unit_cost_corrections c LEFT JOIN profiles u ON u.id = c.corrected_by
WHERE regexp_replace(upper(c.material_name), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g') ORDER BY c.corrected_at;
\else
\echo This database has no cost correction table.
\endif
\echo
\echo == 7. Estimated costs
\if :has_estimates
SELECT e.material_key, e.previous_unit_cost, e.unit_cost AS estimated_unit_cost, u.full_name AS entered_by, to_char(e.entered_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI') AS entered_at
FROM inventory_cost_estimates e LEFT JOIN profiles u ON u.id = e.entered_by
WHERE regexp_replace(upper(e.material_name), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g') ORDER BY e.entered_at;
\else
\echo This database has no estimated cost table.
\endif
\if :has_default_price
SELECT manual_material_name AS material, unit, default_job_card_price FROM inventory_material_settings
WHERE regexp_replace(upper(manual_material_name), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g');
\endif
\echo
\echo == 8. Opening stock import rows
\if :has_import_rows
SELECT r.row_number, r.source_quantity, r.source_unit, r.outcome, r.material_key, r.movement_id, r.reversed_at IS NOT NULL AS reversed
FROM opening_stock_import_rows r
WHERE regexp_replace(upper(r.source_material_name), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g') OR regexp_replace(upper(r.material_name), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g');
\endif

\echo
\echo == 9. Answers
WITH movs AS (
  SELECT m.*, lower(btrim(m.unit)) AS u FROM offline_inventory_movements m LEFT JOIN parts p ON p.id = m.part_id
  WHERE m.deleted_at IS NULL
    AND regexp_replace(upper(coalesce(p.part_name, m.manual_material_name)), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g')
), rec AS (
  SELECT coalesce(part_id::text, lower(btrim(manual_material_name)) || '|' || u) AS k, u,
         sum(CASE WHEN movement_type = 'ISSUED' THEN -quantity WHEN movement_type IN ('RECEIVED', 'OPENING_STOCK') THEN quantity ELSE 0 END) AS balance,
         count(*) FILTER (WHERE quantity <> 0) AS stock_movements
  FROM movs GROUP BY 1, 2
), facts AS (
  SELECT (SELECT count(*) FROM rec) AS records,
         (SELECT count(*) FROM rec WHERE stock_movements = 0) AS empty_records,
         (SELECT count(*) FROM rec WHERE stock_movements > 0) AS stocked_records,
         (SELECT bool_and(u IN ('pcs', 'nos')) FROM rec) AS counting_units_only,
         (SELECT count(*) FROM movs WHERE movement_type = 'ISSUED') AS issues,
         (SELECT count(*) FROM movs m JOIN parts_requests pr ON pr.id = m.parts_request_id WHERE m.movement_type = 'RECEIVED' AND pr.parts_request_number = :'request') AS from_request,
         (SELECT count(*) FROM movs m JOIN work_orders wo ON wo.id = m.related_work_order_id WHERE m.movement_type = 'RECEIVED' AND wo.work_order_number = :'jobcard') AS for_job_card,
         (SELECT count(*) FROM movs m WHERE m.movement_type = 'RECEIVED' AND m.parts_request_id IS NULL AND m.related_work_order_id IS NULL) AS unlinked_receipts
)
SELECT q.question, q.answer FROM facts f, LATERAL (VALUES
  (1, 'Records with this name', f.records::text),
  (2, 'Is a receipt linked to ' || :'request' || '?', CASE WHEN f.from_request > 0 THEN 'YES - ' || f.from_request || ' receipt(s)' ELSE 'NO' END),
  (3, 'Is a receipt linked to ' || :'jobcard' || '?', CASE WHEN f.for_job_card > 0 THEN 'YES - ' || f.for_job_card || ' receipt(s)' ELSE 'NO' END),
  (4, 'Receipts with no request or Job Card link', f.unlinked_receipts::text),
  (5, 'Issues recorded', f.issues::text),
  (6, 'Records that never had stock', f.empty_records::text),
  (7, 'Only Nos / PCS units?', CASE WHEN f.counting_units_only THEN 'YES' ELSE 'NO' END),
  (8, 'Simple combine possible (one stocked record, the others empty, Nos / PCS only)?',
      CASE WHEN f.records > 1 AND f.stocked_records = 1 AND f.counting_units_only THEN 'YES - after a person confirms it is the same item' ELSE 'NO' END)
) AS q(n, question, answer) ORDER BY q.n;

\echo
\echo == 10. How common this is (all materials)
WITH rec AS (
  SELECT lower(btrim(m.manual_material_name)) AS name, lower(btrim(m.unit)) AS unit, count(*) FILTER (WHERE m.quantity <> 0) AS stock_movements,
         sum(CASE WHEN movement_type = 'ISSUED' THEN -quantity WHEN movement_type IN ('RECEIVED', 'OPENING_STOCK') THEN quantity ELSE 0 END) AS balance
  FROM offline_inventory_movements m WHERE m.deleted_at IS NULL AND m.part_id IS NULL GROUP BY 1, 2
), live AS (
  SELECT r.* FROM rec r WHERE r.balance <> 0 OR NOT EXISTS (
    SELECT 1 FROM inventory_material_settings s WHERE s.part_id IS NULL AND s.archived_at IS NOT NULL
      AND lower(btrim(s.manual_material_name)) = r.name AND lower(btrim(s.unit)) = r.unit)
), names AS (
  SELECT name, count(*) FILTER (WHERE stock_movements > 0) AS stocked, bool_and(unit IN ('pcs', 'nos')) AS counting FROM live GROUP BY name HAVING count(*) > 1
)
SELECT count(*) AS names_with_two_units,
       count(*) FILTER (WHERE stocked = 1 AND counting) AS simple_combine_candidates,
       count(*) FILTER (WHERE stocked > 1) AS stock_on_both_sides,
       count(*) FILTER (WHERE NOT counting) AS really_different_units,
       (SELECT count(*) FROM offline_inventory_movements m JOIN parts_request_items i ON i.parts_request_id = m.parts_request_id AND lower(i.description) = lower(m.manual_material_name)
         WHERE m.deleted_at IS NULL AND m.movement_type = 'RECEIVED' AND i.unit IS NOT NULL AND lower(btrim(i.unit)) <> lower(btrim(m.unit))) AS receipts_in_another_unit_than_requested
FROM names;
-- Everything recorded about the request, in order: who approved, who received
-- and with which button. Two receive entries a few seconds or minutes apart by
-- the same person point to a double entry; two deliveries usually do not.
\echo
\echo == 11. What was recorded on the request, in order
SELECT to_char(a.created_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI:SS') AS at, a.action, u.full_name AS by, a.summary,
       a.metadata ->> 'quantity' AS qty, a.metadata ->> 'unit' AS unit, a.metadata ->> 'receivedFrom' AS received_from, a.metadata ->> 'referenceNumber' AS reference
FROM audit_logs a JOIN parts_requests pr ON pr.id = a.entity_id LEFT JOIN profiles u ON u.id = a.actor_id
WHERE pr.parts_request_number = :'request' AND a.action NOT LIKE '%.record_%' AND a.action NOT LIKE '%.print' ORDER BY a.created_at;
SELECT 'Attached to the request' AS files, f.attachment_type, f.file_name, u.full_name AS uploaded_by, to_char(f.created_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI:SS') AS uploaded_at
FROM parts_request_attachments f JOIN parts_requests pr ON pr.id = f.parts_request_id LEFT JOIN profiles u ON u.id = f.uploaded_by
WHERE pr.parts_request_number = :'request' ORDER BY f.created_at;

\echo
\echo == 12. The two receipts shown in Material Details
WITH asked(prefix) AS (VALUES (:'receipta'), (:'receiptb'))
SELECT a.prefix, coalesce(m.id::text, 'NOT FOUND') AS full_movement_id, m.movement_type AS type, trim_scale(m.quantity) AS qty, m.unit, round(m.unit_cost, 6) AS unit_cost,
       m.deleted_at IS NOT NULL AS deleted, pr.parts_request_number AS request, wo.work_order_number AS job_card, u.full_name AS entered_by,
       to_char(m.created_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI:SS') AS entered_at,
       (SELECT CASE WHEN count(*) = 0 THEN 'none' ELSE string_agg(to_char(i.created_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI:SS'), ', ' ORDER BY i.created_at) END
          FROM offline_inventory_movements i WHERE i.movement_type = 'ISSUED' AND i.deleted_at IS NULL AND i.created_at > m.created_at
           AND i.part_id IS NOT DISTINCT FROM m.part_id AND lower(btrim(i.manual_material_name)) IS NOT DISTINCT FROM lower(btrim(m.manual_material_name)) AND lower(btrim(i.unit)) = lower(btrim(m.unit))) AS issues_recorded_after_it
FROM asked a LEFT JOIN offline_inventory_movements m ON m.id::text LIKE a.prefix || '%' LEFT JOIN parts_requests pr ON pr.id = m.parts_request_id
LEFT JOIN work_orders wo ON wo.id = m.related_work_order_id LEFT JOIN profiles u ON u.id = m.created_by ORDER BY m.created_at \gx

-- Calculated only. Stock price = newest priced receipt or opening stock, the
-- same rule the application uses.
\echo
\echo == 13. If one receipt were undone (calculated only, nothing is changed)
WITH movs AS (
  SELECT m.*, coalesce(m.part_id::text, lower(btrim(m.manual_material_name)) || '|' || lower(btrim(m.unit))) AS k
  FROM offline_inventory_movements m LEFT JOIN parts p ON p.id = m.part_id
  WHERE m.deleted_at IS NULL
    AND regexp_replace(upper(coalesce(p.part_name, m.manual_material_name)), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g')
), r AS (SELECT * FROM movs WHERE movement_type = 'RECEIVED')
SELECT r.id AS undo_receipt, trim_scale(r.quantity) || ' ' || r.unit AS receipt, trim_scale(t.received - r.quantity) AS received_left, trim_scale(t.issued) AS issued,
       trim_scale(t.balance - r.quantity) AS balance_left, t.balance - r.quantity >= 0 AS still_covers_every_issue,
       round(c.unit_cost, 6) AS stock_price_left, CASE WHEN t.balance - r.quantity > 0 THEN round((t.balance - r.quantity) * c.unit_cost, 3) ELSE 0 END AS stock_value_left,
       coalesce((SELECT string_agg(i.id || ' on ' || i.movement_date, ', ') FROM movs i WHERE i.k = r.k AND i.movement_type = 'ISSUED'
          AND i.movement_date < (SELECT min(o.movement_date) FROM movs o WHERE o.k = r.k AND o.movement_type <> 'ISSUED' AND o.quantity > 0 AND o.id <> r.id)), 'none') AS issues_dated_before_the_receipt_left
FROM r
CROSS JOIN LATERAL (SELECT sum(quantity) FILTER (WHERE movement_type = 'RECEIVED') AS received, coalesce(sum(quantity) FILTER (WHERE movement_type = 'ISSUED'), 0) AS issued,
    sum(CASE WHEN movement_type = 'ISSUED' THEN -quantity WHEN movement_type IN ('RECEIVED', 'OPENING_STOCK') THEN quantity ELSE 0 END) AS balance FROM movs WHERE k = r.k) t
LEFT JOIN LATERAL (SELECT o.unit_cost FROM movs o WHERE o.k = r.k AND o.id <> r.id AND o.movement_type <> 'ISSUED' AND o.unit_cost IS NOT NULL ORDER BY o.movement_date DESC, o.created_at DESC LIMIT 1) c ON true
ORDER BY r.created_at \gx

\echo
\echo == 14. The price of each issue on its Job Card, now and after each undo
\if :has_job_prices
WITH movs AS (
  SELECT m.*, coalesce(m.part_id::text, lower(btrim(m.manual_material_name)) || '|' || lower(btrim(m.unit))) AS k
  FROM offline_inventory_movements m LEFT JOIN parts p ON p.id = m.part_id
  WHERE m.deleted_at IS NULL
    AND regexp_replace(upper(coalesce(p.part_name, m.manual_material_name)), '[^A-Z0-9]', '', 'g') = regexp_replace(upper(:'material'), '[^A-Z0-9]', '', 'g')
), issue AS (
  SELECT i.*, wo.work_order_number, wo.status AS wo_status, l.id AS line_id, l.unit_of_measure AS line_unit, l.quantity_required, l.estimated_unit_cost,
         (SELECT max(a.decided_at) FROM approvals a WHERE a.work_order_id = wo.id AND a.status = 'Closed') AS closed_at
  FROM movs i JOIN work_orders wo ON wo.id = i.related_work_order_id
  LEFT JOIN LATERAL (SELECT * FROM work_order_required_parts x WHERE x.work_order_id = wo.id AND x.entry_type = 'inventory'
      AND (x.part_id = i.part_id OR (x.part_id IS NULL AND lower(x.description) = lower(i.manual_material_name)))
      ORDER BY lower(x.unit_of_measure) = lower(i.unit) DESC LIMIT 1) l ON true
  WHERE i.movement_type = 'ISSUED'
), undo AS (SELECT NULL::uuid AS id, 'as it is now' AS label UNION ALL SELECT id, 'after undoing ' || left(id::text, 8) FROM movs WHERE movement_type = 'RECEIVED')
SELECT i.work_order_number AS job_card, i.wo_status AS status, to_char(i.closed_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD HH24:MI:SS') AS closed_at, i.id AS issue_id,
       trim_scale(i.quantity) || ' ' || i.unit AS issued, trim_scale(i.quantity_required) || ' ' || i.line_unit AS job_card_line,
       round(i.unit_cost, 6) AS price_saved_on_issue, i.unit_cost_source AS saved_how, i.estimated_unit_cost AS job_card_price, u.label AS situation,
       CASE WHEN i.wo_status = 'Closed' AND i.unit_cost IS NULL AND i.estimated_unit_cost IS NULL THEN 'fixed at closure, see the Job Card print' ELSE coalesce(
         round(i.quantity * coalesce(CASE WHEN i.unit_cost_source IS DISTINCT FROM 'automatic' THEN i.unit_cost END, i.estimated_unit_cost, i.unit_cost,
           (SELECT o.unit_cost FROM movs o WHERE o.k = i.k AND o.id IS DISTINCT FROM u.id AND o.movement_type <> 'ISSUED' AND o.unit_cost IS NOT NULL ORDER BY o.movement_date DESC, o.created_at DESC LIMIT 1)), 3)::text,
         'UNKNOWN - no price left') END AS material_cost_kwd,
       CASE WHEN i.line_id IS NULL THEN 'NO - the issue is not on a Job Card line' WHEN lower(i.line_unit) <> lower(i.unit) THEN 'NO - the Job Card line is in ' || i.line_unit ELSE 'YES' END AS counted_on_job_card
FROM issue i CROSS JOIN undo u ORDER BY i.created_at, i.id, u.id NULLS FIRST \gx
\else
\echo This database has no saved Job Card prices.
\endif

\echo
\echo == 15. Reading the result
\echo The database cannot prove which delivery really happened. Section 11 shows how each receipt was entered.
\echo A receipt is safe to undo only when: section 13 says it still covers every issue, section 14 keeps the
\echo Job Card cost, AND staff confirm from the delivery note or invoice that this entry had no delivery of its own.
ROLLBACK;
'@
$Sql = ($Sql -split "`r?`n") -join "`n"

try {
  foreach ($v in $ReceiptA, $ReceiptB) { if ($v -notmatch '^[0-9a-fA-F-]{8,36}$') { Stop-Check 'a receipt is given by the first 8 or more characters of its movement ID.' } }
  foreach ($v in $Material, $Request, $JobCard) { if ($v -match '["\r\n]') { Stop-Check 'names may not contain a double quote or a line break.' } }
  $envFile = Join-Path $AppPath '.env'
  if (-not (Test-Path -LiteralPath $envFile)) { Stop-Check "no .env in $AppPath. Give the folder the live application runs from." }
  foreach ($f in '.env.production.local', '.env.local', '.env.production') {
    $other = Join-Path $AppPath $f
    if ((Test-Path -LiteralPath $other) -and (Select-String -LiteralPath $other -Pattern '^\s*(export\s+)?DATABASE_URL\s*=' -Quiet)) { Stop-Check "$f also sets DATABASE_URL and overrides .env. Check which database is live first." }
  }
  $line = @(Get-Content -LiteralPath $envFile | Where-Object { $_ -match '^\s*DATABASE_URL\s*=' })
  if ($line.Count -ne 1) { Stop-Check "expected one DATABASE_URL line in .env, found $($line.Count)." }
  $uri = $null
  if (-not [uri]::TryCreate(($line[0] -replace '^\s*DATABASE_URL\s*=\s*', '').Trim().Trim('"', "'"), 'Absolute', [ref]$uri)) { Stop-Check 'DATABASE_URL could not be read.' }
  $db = $uri.AbsolutePath.Trim('/')
  if ($db -cne $Database) { Stop-Check "this .env points to database '$db', not '$Database'." }
  $psql = Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\psql.exe' -ErrorAction SilentlyContinue |
    Sort-Object { [int]($_.Directory.Parent.Name -replace '\D.*$', '') } | Select-Object -Last 1 -ExpandProperty FullName
  if (-not $psql) { Stop-Check 'psql.exe not found under C:\Program Files\PostgreSQL.' }

  $user, $secret = $uri.UserInfo.Split(':', 2) | ForEach-Object { [uri]::UnescapeDataString($_) }
  $env:PGPASSWORD = $secret
  $env:PGOPTIONS = '-c default_transaction_read_only=on'
  $env:PGCLIENTENCODING = 'UTF8'
  $env:PGCONNECT_TIMEOUT = '15'
  $OutputEncoding = New-Object Text.UTF8Encoding($false)
  [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
  $port = if ($uri.Port -gt 0) { $uri.Port } else { 5432 }
  Write-Host "Computer $env:COMPUTERNAME, database $db on $($uri.DnsSafeHost) port $port (read-only session)" -ForegroundColor Cyan
  Write-Host "Material: $Material"
  $Sql | & $psql -X -q -w -h $uri.DnsSafeHost -p $port -U $user -d $db -v "material=$Material" -v "request=$Request" -v "jobcard=$JobCard" -v "receipta=$($ReceiptA.ToLower())" -v "receiptb=$($ReceiptB.ToLower())" -f -
  if ($LASTEXITCODE -ne 0) { Stop-Check 'a database query failed. Nothing was changed.' }
  Write-Host "`nFinished. Nothing was changed." -ForegroundColor Green
}
finally {
  $secret = $null
  foreach ($n in $saved.Keys) { [Environment]::SetEnvironmentVariable($n, $saved[$n]) }
  $OutputEncoding = $savedOutput
  [Console]::OutputEncoding = $savedConsole
}
