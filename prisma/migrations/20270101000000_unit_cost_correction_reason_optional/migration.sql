-- Correct Unit Cost / Add Missing Cost no longer ask for a reason.
--
-- New corrections are stored with reason NULL (never placeholder text). Reasons
-- already recorded stay, and the existing check still applies to them: a reason,
-- when there is one, has 3 to 500 characters. The table stays append-only. No
-- row, cost, permission or other column changes.
--
-- Apply BEFORE starting the code that needs it. The previous code can still save
-- (it always sends a reason), but it can not show a correction without one.
--
-- Rollback: only while no correction without a reason exists:
--   ALTER TABLE inventory_unit_cost_corrections ALTER COLUMN reason SET NOT NULL;

ALTER TABLE inventory_unit_cost_corrections ALTER COLUMN reason DROP NOT NULL;
