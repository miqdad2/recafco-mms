-- READ-ONLY report: Job Card stored estimate vs the sum of on-team worker estimates.
-- Writes nothing (READ ONLY transaction, rolled back). Safe on any database.
--
-- Background: work_orders.estimated_labor_hours is set to the sum of the
-- per-worker estimates when a Job Card is created from the wizard, can be typed
-- by hand in Edit Job Card, and is NOT refreshed when the Internal Team roster
-- is saved later (workers added/removed, estimates changed). Every screen and
-- the print show the stored value first (resolveEstimatedTotalHours), while the
-- worker rows show each worker's own estimate — so the two can disagree.
--
-- Usage: psql "$DATABASE_URL" -f scripts/sql/job-card-estimate-drift-report.sql

BEGIN READ ONLY;

-- 1. Job Cards whose stored total differs from the sum of on-team worker estimates.
SELECT wo.work_order_number,
       wo.status,
       wo.deleted_at IS NOT NULL                       AS deleted,
       wo.estimated_labor_hours                        AS stored_total,
       t.worker_sum,
       t.on_team,
       t.with_estimate,
       wo.estimated_labor_hours - t.worker_sum         AS difference
FROM work_orders wo
JOIN LATERAL (
  SELECT round(sum(a.estimated_hours), 2)                        AS worker_sum,
         count(*)                                                AS on_team,
         count(*) FILTER (WHERE a.estimated_hours IS NOT NULL)   AS with_estimate
  FROM work_order_worker_assignments a
  WHERE a.work_order_id = wo.id AND a.status IN ('active', 'finished')
) t ON true
WHERE wo.estimated_labor_hours IS NOT NULL
  AND t.worker_sum IS NOT NULL
  AND abs(wo.estimated_labor_hours - t.worker_sum) > 0.005
ORDER BY wo.created_at;

-- 2. Summary by category.
SELECT count(*) FILTER (WHERE s IS NOT NULL AND w IS NOT NULL AND abs(s - w) <= 0.005) AS stored_equals_sum,
       count(*) FILTER (WHERE s IS NOT NULL AND w IS NOT NULL AND abs(s - w) > 0.005)  AS stored_differs,
       count(*) FILTER (WHERE s IS NOT NULL AND w IS NULL)                              AS stored_only,
       count(*) FILTER (WHERE s IS NULL AND w IS NOT NULL)                              AS worker_estimates_only,
       count(*) FILTER (WHERE status = 'Closed' AND s IS NOT NULL AND w IS NOT NULL AND abs(s - w) > 0.005) AS closed_and_differs
FROM (
  SELECT wo.status, wo.estimated_labor_hours AS s,
         (SELECT round(sum(a.estimated_hours), 2) FROM work_order_worker_assignments a
           WHERE a.work_order_id = wo.id AND a.status IN ('active', 'finished')) AS w
  FROM work_orders wo
  WHERE wo.deleted_at IS NULL
) x;

-- 3. Must be empty: the same worker on the team twice (would double count).
SELECT wo.work_order_number, a.worker_id, count(*)
FROM work_order_worker_assignments a JOIN work_orders wo ON wo.id = a.work_order_id
WHERE a.status IN ('active', 'finished')
GROUP BY 1, 2 HAVING count(*) > 1;

-- 4. Must be empty: a work period whose stored amount is not minutes / 60 x its rate.
SELECT wo.work_order_number, s.id, s.duration_minutes, s.hourly_rate_snapshot, s.calculated_amount,
       round(s.duration_minutes / 60.0 * s.hourly_rate_snapshot, 3) AS expected
FROM work_order_work_sessions s JOIN work_orders wo ON wo.id = s.work_order_id
WHERE s.status <> 'Cancelled'
  AND abs(s.calculated_amount - round(s.duration_minutes / 60.0 * s.hourly_rate_snapshot, 3)) > 0.0005;

-- 5. Workers whose hourly rate is 0 (their hours count, their labor cost is 0.000 KWD).
SELECT name, worker_type, hourly_rate, is_active FROM worker_profiles
WHERE hourly_rate IS NULL OR hourly_rate = 0
ORDER BY worker_type, name;

ROLLBACK;
