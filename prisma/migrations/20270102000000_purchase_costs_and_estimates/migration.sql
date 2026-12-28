-- Purchase figures on a Materials Request, and estimated costs of materials
-- that have no stock yet.
--
-- Additive. No existing cost, price, quantity, movement or request is changed.
--
-- Why a migration: the existing tables have no safe place for these values.
--   * An estimate written on a zero-quantity registration movement would be
--     read as the confirmed Last Unit Cost: by stock value, by issues and by
--     the price of a closed Job Card.
--   * Default Job Card Price has 3 decimals and another meaning.
--   * unit_price has 3 decimals, so 720.000 KWD for 624 LITER (1.153846)
--     cannot be kept through it.
--
-- inventory_cost_estimates - one row per estimate entered; the newest row of a
--   material is the current one. Only shown, and copied to a new Job Card
--   line while the material has no priced stock record. Never read by stock
--   value, closure or reports. Append-only: the trigger refuses DELETE, and
--   every UPDATE except the settings_id link becoming NULL when a never-used
--   material is deleted.
--
-- general_inventory_request_items
--   printed_total  - the amount printed on the purchase document.
--   amount_choice  - 'printed' (the order total is printed_total) or
--                    'calculated' (the order total is quantity x unit price;
--                    printed_total is kept for reference).
--   The price guard (20261229000000) is replaced by the same function that
--   also clears these two when price, unit, conversion or quantity changes
--   without new purchase figures.
--
-- general_inventory_requests.client_submission_id - one request per save, also
--   when the button is pressed twice or the answer is lost.
--
-- work_order_required_parts.estimated_unit_cost: numeric(12,3) becomes
--   numeric(14,6). No value changes. An estimate such as 1.153846 copied to a
--   Job Card line keeps its decimals. The table is rewritten once (short lock).
--
-- Rollback (roll back the code first; the earlier code also runs with all of
-- this in place, so normally nothing has to be removed):
--   Keep inventory_cost_estimates if any estimate was entered.
--   DROP TABLE inventory_cost_estimates;
--   DROP FUNCTION inventory_cost_estimates_append_only();
--   Run the CREATE FUNCTION part of 20261229000000 as CREATE OR REPLACE;
--   ALTER TABLE general_inventory_request_items DROP COLUMN printed_total, DROP COLUMN amount_choice;
--   ALTER TABLE general_inventory_requests DROP COLUMN client_submission_id;
--   DELETE FROM _prisma_migrations WHERE migration_name = '20270102000000_purchase_costs_and_estimates';

CREATE TABLE inventory_cost_estimates (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_submission_id uuid NOT NULL,
  settings_id          uuid REFERENCES inventory_material_settings(id) ON DELETE SET NULL,
  material_key         text NOT NULL,
  material_name        text NOT NULL,
  -- The stock unit unit_cost is for.
  unit                 text NOT NULL,
  -- As copied from the purchase document; all NULL when only the cost per
  -- stock unit was entered (Material Details).
  purchase_unit        text,
  conversion_quantity  numeric(12,4),
  ordered_quantity     numeric(12,2),
  unit_price           numeric(12,3),
  calculated_total     numeric(14,3),
  printed_total        numeric(14,3),
  amount_choice        text,
  previous_unit_cost   numeric(14,6),
  unit_cost            numeric(14,6) NOT NULL,
  source               text NOT NULL,
  entered_by           uuid NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  entered_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT inventory_cost_estimates_submission_unique UNIQUE (client_submission_id),
  CONSTRAINT inventory_cost_estimates_source_check CHECK (source IN ('add_material', 'material_details')),
  CONSTRAINT inventory_cost_estimates_choice_check CHECK (amount_choice IS NULL OR amount_choice IN ('printed', 'calculated')),
  -- Unknown is no row at all; an estimate is never zero.
  CONSTRAINT inventory_cost_estimates_cost_check CHECK (unit_cost > 0)
);
CREATE INDEX idx_ice_settings ON inventory_cost_estimates (settings_id, entered_at DESC);

CREATE FUNCTION inventory_cost_estimates_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.settings_id IS NULL
     AND to_jsonb(NEW) - 'settings_id' = to_jsonb(OLD) - 'settings_id' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'inventory_cost_estimates is append-only';
END;
$$;
CREATE TRIGGER inventory_cost_estimates_append_only
  BEFORE UPDATE OR DELETE ON inventory_cost_estimates
  FOR EACH ROW EXECUTE FUNCTION inventory_cost_estimates_append_only();

ALTER TABLE general_inventory_requests
  ADD COLUMN client_submission_id uuid;
CREATE UNIQUE INDEX general_inventory_requests_client_submission_id_key
  ON general_inventory_requests (client_submission_id);

ALTER TABLE general_inventory_request_items
  ADD COLUMN printed_total numeric(14,3),
  ADD COLUMN amount_choice text,
  ADD CONSTRAINT general_inventory_request_items_order_total_check
    CHECK ((printed_total IS NULL AND amount_choice IS NULL)
           OR (printed_total > 0 AND amount_choice IN ('printed', 'calculated')));

CREATE OR REPLACE FUNCTION general_inventory_request_items_price_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.unit_price, NEW.unit, NEW.inventory_unit, NEW.conversion_quantity)
       IS DISTINCT FROM (OLD.unit_price, OLD.unit, OLD.inventory_unit, OLD.conversion_quantity)
     AND NEW.price_authorized_at IS NOT DISTINCT FROM OLD.price_authorized_at
  THEN
    NEW.authorized_unit_price := NULL;
    NEW.price_authorized_by := NULL;
    NEW.price_authorized_at := NULL;
  END IF;
  IF (NEW.unit_price, NEW.unit, NEW.inventory_unit, NEW.conversion_quantity, NEW.quantity_requested)
       IS DISTINCT FROM (OLD.unit_price, OLD.unit, OLD.inventory_unit, OLD.conversion_quantity, OLD.quantity_requested)
     AND (NEW.printed_total, NEW.amount_choice) IS NOT DISTINCT FROM (OLD.printed_total, OLD.amount_choice)
  THEN
    NEW.printed_total := NULL;
    NEW.amount_choice := NULL;
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE work_order_required_parts
  ALTER COLUMN estimated_unit_cost TYPE numeric(14,6);
