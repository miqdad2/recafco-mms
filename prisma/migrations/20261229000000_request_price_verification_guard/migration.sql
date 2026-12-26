-- A verified request price stops being verified when what it was verified for
-- changes: the price, the purchase unit, the stock unit or the conversion.
--
-- Additive only: one trigger function and one trigger. No table, column or
-- existing row is changed. Requires 20261228000000.
--
-- general_inventory_request_items.authorized_* says who confirmed a standalone
-- request's price. An update that changes one of those values without a new
-- confirmation (a new price_authorized_at) clears authorized_*, so receiving
-- is blocked until the Maintenance Manager verifies the price again. This
-- holds for every writer, not only the application.
--
-- Rollback:
--   DROP TRIGGER general_inventory_request_items_price_guard ON general_inventory_request_items;
--   DROP FUNCTION general_inventory_request_items_price_guard();
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261229000000_request_price_verification_guard';

CREATE FUNCTION general_inventory_request_items_price_guard() RETURNS trigger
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
  RETURN NEW;
END $$;

CREATE TRIGGER general_inventory_request_items_price_guard
  BEFORE UPDATE ON general_inventory_request_items
  FOR EACH ROW EXECUTE FUNCTION general_inventory_request_items_price_guard();
