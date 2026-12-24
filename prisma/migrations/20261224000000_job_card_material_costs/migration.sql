-- Job Card material pricing: estimated cost at creation, Manager-confirmed
-- cost for manual materials / outside services, and a history of every
-- material price change made in Closure Review.
--
-- Additive only. No existing column, row, stock movement or price is changed.
--
-- work_order_required_parts.estimated_unit_cost — the planning price typed on
--   the New Job Card (KWD per unit_of_measure). NULL = not entered (unknown);
--   0 = a deliberate zero. Never used as an actual cost.
-- work_order_required_parts.confirmed_unit_cost / cost_confirmed_by /
--   cost_confirmed_at — the actual cost a Manager confirmed for a MANUAL line
--   (outside service / material not issued from stock). Inventory lines get
--   their actual cost from their ISSUED offline_inventory_movements rows, so
--   these stay NULL for them (check constraint).
-- job_card_material_cost_changes — one row per price change: the issue
--   movement or manual line, previous and new unit cost, quantity, reason,
--   who and when. Rows are never updated or deleted by the application.

ALTER TABLE work_order_required_parts
  ADD COLUMN estimated_unit_cost numeric(12,3),
  ADD COLUMN confirmed_unit_cost numeric(12,3),
  ADD COLUMN cost_confirmed_by   uuid REFERENCES profiles(id) ON DELETE RESTRICT,
  ADD COLUMN cost_confirmed_at   timestamptz;

ALTER TABLE work_order_required_parts
  ADD CONSTRAINT work_order_required_parts_estimated_unit_cost_check
    CHECK (estimated_unit_cost IS NULL OR estimated_unit_cost >= 0),
  ADD CONSTRAINT work_order_required_parts_confirmed_cost_check
    CHECK (
      (confirmed_unit_cost IS NULL AND cost_confirmed_by IS NULL AND cost_confirmed_at IS NULL)
      OR (confirmed_unit_cost >= 0 AND cost_confirmed_by IS NOT NULL AND cost_confirmed_at IS NOT NULL AND entry_type = 'manual')
    );

CREATE TABLE job_card_material_cost_changes (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_order_id        uuid NOT NULL REFERENCES work_orders(id) ON DELETE RESTRICT,
  -- The Required Materials line (kept as SET NULL: Edit Job Card may replace
  -- lines; the description below keeps the history readable).
  required_part_id     uuid REFERENCES work_order_required_parts(id) ON DELETE SET NULL,
  -- The ISSUED stock movement whose price changed (NULL for a manual line).
  movement_id          uuid REFERENCES offline_inventory_movements(id) ON DELETE RESTRICT,
  change_kind          text NOT NULL,
  material_description text NOT NULL,
  quantity             numeric(12,3) NOT NULL,
  unit                 text NOT NULL,
  previous_unit_cost   numeric(14,6),
  previous_source      text,
  new_unit_cost        numeric(12,3) NOT NULL,
  reason               text,
  changed_by           uuid NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  changed_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT job_card_material_cost_changes_kind_check
    CHECK (
      (change_kind = 'issue' AND movement_id IS NOT NULL)
      OR (change_kind = 'manual' AND movement_id IS NULL)
    ),
  CONSTRAINT job_card_material_cost_changes_new_cost_check CHECK (new_unit_cost >= 0)
);

CREATE INDEX idx_jcmcc_work_order ON job_card_material_cost_changes (work_order_id, changed_at DESC);
CREATE INDEX idx_jcmcc_movement ON job_card_material_cost_changes (movement_id) WHERE movement_id IS NOT NULL;
