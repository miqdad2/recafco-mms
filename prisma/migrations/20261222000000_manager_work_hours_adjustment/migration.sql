-- Manager Working Hours: the Maintenance Manager (and Super Admin) sets a
-- worker's effective hours directly, without inventing start/stop times.
--
-- Additive only. No existing row is rewritten:
--   * work_order_work_sessions.duration_source — where the effective
--     duration_minutes came from: 'recorded' (timer, or a manual entry as
--     entered/changed by Data Entry — every existing row) or
--     'manager_adjustment' (set by a Manager; started_at / stopped_at stay as
--     recorded, the first values stay in original_*).
--   * work_session_time_corrections.entry_kind gains 'manager_adjustment':
--     one append-only history row per change (previous and new minutes;
--     original_* NULL only when the Manager added the period itself). Its
--     corrected_started_at / corrected_ended_at are the period's recorded
--     times, unchanged — which may be equal (a 0-minute timer period), so the
--     corrected_order check allows equal times for this kind only.
--
-- Rollback (code that writes 'manager_adjustment' must be removed first, and
-- any such rows deleted or re-labelled):
--   ALTER TABLE work_session_time_corrections
--     DROP CONSTRAINT work_session_time_corrections_corrected_order,
--     ADD CONSTRAINT work_session_time_corrections_corrected_order CHECK (corrected_ended_at > corrected_started_at),
--     DROP CONSTRAINT work_session_time_corrections_shape_check,
--     ADD CONSTRAINT work_session_time_corrections_shape_check CHECK (<previous definition, migration 20261027030000>),
--     DROP CONSTRAINT work_session_time_corrections_kind_check,
--     ADD CONSTRAINT work_session_time_corrections_kind_check CHECK (entry_kind IN ('correction', 'manual_entry'));
--   ALTER TABLE work_order_work_sessions
--     DROP CONSTRAINT work_order_work_sessions_duration_source_check,
--     DROP COLUMN duration_source;
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261222000000_manager_work_hours_adjustment';

ALTER TABLE work_order_work_sessions
  ADD COLUMN duration_source text NOT NULL DEFAULT 'recorded',
  ADD CONSTRAINT work_order_work_sessions_duration_source_check
    CHECK (duration_source IN ('recorded', 'manager_adjustment'));

ALTER TABLE work_session_time_corrections
  DROP CONSTRAINT work_session_time_corrections_corrected_order,
  ADD CONSTRAINT work_session_time_corrections_corrected_order
    CHECK (corrected_ended_at > corrected_started_at
      OR (entry_kind = 'manager_adjustment' AND corrected_ended_at = corrected_started_at)),
  DROP CONSTRAINT work_session_time_corrections_kind_check,
  ADD CONSTRAINT work_session_time_corrections_kind_check
    CHECK (entry_kind IN ('correction', 'manual_entry', 'manager_adjustment')),
  DROP CONSTRAINT work_session_time_corrections_shape_check,
  ADD CONSTRAINT work_session_time_corrections_shape_check
    CHECK (
      (entry_kind = 'correction'
        AND work_session_id IS NOT NULL
        AND original_started_at IS NOT NULL
        AND original_ended_at IS NOT NULL
        AND original_duration_minutes IS NOT NULL)
      OR
      (entry_kind = 'manual_entry'
        AND worker_assignment_id IS NOT NULL
        AND original_started_at IS NULL
        AND original_ended_at IS NULL
        AND original_duration_minutes IS NULL
        AND (status NOT IN ('Approved', 'Recorded') OR work_session_id IS NOT NULL))
      OR
      (entry_kind = 'manager_adjustment'
        AND work_session_id IS NOT NULL
        AND worker_assignment_id IS NOT NULL
        AND status = 'Recorded'
        AND ((original_started_at IS NULL AND original_ended_at IS NULL AND original_duration_minutes IS NULL)
          OR (original_started_at IS NOT NULL AND original_ended_at IS NOT NULL AND original_duration_minutes IS NOT NULL)))
    );
