-- Priced Materials Requests still awaiting receipt (READ-ONLY).
-- Lists only; changes nothing. Works before and after migration
-- 20261228000000_material_price_issue_request_receipt.
-- psql -h <host> -U <user> -d <db> -f scripts/sql/priced-requests-awaiting-receipt.sql
--
-- Query 1 matters for the release: after the migration a request in this list
-- marked "NOT VERIFIED" cannot be received until the Maintenance Manager uses
-- Verify Price on it.
-- Query 2 is information only: receiving a Job Card request stores no price.
-- Query 3: MMS completes a standalone request on its first receipt, even when
-- less than requested arrived. The rest cannot be received on that request, so
-- these never appear in query 1.

BEGIN TRANSACTION READ ONLY;

\echo '-- 1. standalone Materials Requests: priced lines not fully received'
SELECT r.request_number, r.created_at::date AS requested_on, r.requested_by_name AS requested_by, r.status,
       CASE WHEN i.received_quantity > 0 THEN 'Partially received' ELSE 'Not received' END AS receipt,
       i.material_name, i.quantity_requested AS requested_qty, i.received_quantity AS received_qty,
       i.quantity_requested - i.received_quantity AS remaining_qty, i.unit,
       i.unit_price AS unit_price_kwd, i.supplier,
       CASE WHEN (to_jsonb(i) ->> 'authorized_unit_price')::numeric = i.unit_price
            THEN 'Verified' ELSE 'NOT VERIFIED' END AS price_state
FROM general_inventory_requests r
JOIN general_inventory_request_items i ON i.request_id = r.id
WHERE r.status NOT IN ('Completed', 'Cancelled', 'Rejected')
  AND i.unit_price IS NOT NULL
  AND i.received_quantity < i.quantity_requested
ORDER BY r.created_at, r.request_number, i.material_name;

\echo '-- 2. Job Card Materials Requests: priced lines on requests not fully received / issued (information only)'
SELECT pr.parts_request_number AS request_number, pr.request_date AS requested_on, wo.work_order_number AS job_card,
       wo.status AS job_card_status, pr.status,
       CASE WHEN coalesce(m.received_qty, 0) > 0 OR i.issued_quantity > 0 THEN 'Partially received' ELSE 'Not received' END AS receipt,
       i.description AS material_name, i.quantity_requested AS requested_qty, i.issued_quantity AS issued_qty,
       coalesce(m.received_qty, 0) AS received_qty_whole_request, i.unit, i.unit_price AS unit_price_kwd
FROM parts_requests pr
JOIN parts_request_items i ON i.parts_request_id = pr.id
JOIN work_orders wo ON wo.id = pr.work_order_id AND wo.deleted_at IS NULL
LEFT JOIN LATERAL (
  SELECT sum(o.quantity) AS received_qty FROM offline_inventory_movements o
  WHERE o.parts_request_id = pr.id AND o.movement_type = 'RECEIVED' AND o.deleted_at IS NULL
) m ON true
WHERE pr.status NOT IN ('Issued', 'Completed', 'Closed', 'Cancelled', 'Rejected')
  AND i.unit_price > 0
ORDER BY pr.created_at, pr.parts_request_number, i.description;

\echo '-- 3. standalone Materials Requests completed with less than requested (priced and unpriced)'
SELECT r.request_number, r.created_at::date AS requested_on, r.completed_at::date AS completed_on,
       r.requested_by_name AS requested_by, i.material_name,
       i.quantity_requested AS requested_qty, i.received_quantity AS received_qty,
       i.quantity_requested - i.received_quantity AS missing_qty, i.unit,
       i.unit_price AS request_price_kwd, i.received_unit_price AS received_price_kwd
FROM general_inventory_requests r
JOIN general_inventory_request_items i ON i.request_id = r.id
WHERE r.status = 'Completed' AND i.received_quantity < i.quantity_requested
ORDER BY r.completed_at, r.request_number, i.material_name;

ROLLBACK;
