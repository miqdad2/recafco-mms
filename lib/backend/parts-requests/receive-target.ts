import "server-only";

import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { AppError } from "@/lib/errors/app-error";
import { normalizeMaterialKey } from "@/lib/materials/normalize-material";
import { OTHER_CATEGORY } from "@/components/store/offline-inventory-types";
import { buildBalanceKey, getOfflineInventoryMaterialByKey, literalText } from "@/lib/store/offline-inventory-data";

// Which Inventory item a Job Card request line is received into.
//
// A line linked to an Inventory item (inventory_material_key, or part_id for a
// catalog part) is received into exactly that item, in its stock unit, whether
// or not the item is on the Job Card's own material list. The link is never
// replaced by a name match or a default unit: when the link, the unit or the
// purchase conversion saved on the line do not agree with Inventory, nothing
// is received. quantity_requested and the received quantity are always in the
// stock unit (parseItems, app/actions/phase4.ts), so no conversion is applied
// here; it is only checked.
//
// A line without a link follows the saved link of the Job Card line it was made
// from. When there is none either (a material new to Inventory), it keeps its
// own unit or that Job Card line's unit. Without a unit, nothing is received.

export const RECEIVE_ITEM_SELECT = {
  id: true,
  part_id: true,
  description: true,
  part_number: true,
  ss_rec_code: true,
  quantity_requested: true,
  issued_quantity: true,
  unit: true,
  inventory_material_key: true,
  purchase_unit: true,
  conversion_quantity: true,
} as const;

export type ReceiveItem = {
  id: string;
  part_id: string | null;
  description: string;
  part_number: string | null;
  ss_rec_code: string | null;
  unit: string | null;
  inventory_material_key: string | null;
  purchase_unit: string | null;
  conversion_quantity: unknown;
};

/** The identity and details of the RECEIVED movement. */
export type ReceiveTarget = {
  part_id: string | null;
  manual_material_name: string | null;
  manual_part_number: string | null;
  ss_rec_code: string | null;
  category: string;
  unit: string;
};

const NEXT_STEP = "Nothing was received. Ask the Maintenance Manager to return the request for correction or check the material in Inventory Control.";

function stop(item: ReceiveItem, problem: string): never {
  throw new AppError(`"${item.description}": ${problem} ${NEXT_STEP}`, { code: "CONFLICT" });
}

const sameUnit = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export const isLinkedRequestLine = (item: { part_id: string | null; inventory_material_key: string | null }) =>
  Boolean(item.part_id || item.inventory_material_key?.trim());

/**
 * Whether any line of a request names an Inventory item, itself or through its
 * Job Card. Such a request is received line by line (issueMaterials); material
 * names and units typed by hand are not accepted for it.
 */
export async function requestNamesInventoryItems(
  db: Pick<BackendTransaction, "workOrderRequiredPart">,
  workOrderId: string | null,
  items: Array<{ part_id: string | null; inventory_material_key: string | null }>
): Promise<boolean> {
  if (items.some(isLinkedRequestLine)) return true;
  if (!workOrderId) return false;
  const lines = await db.workOrderRequiredPart.findMany({ where: { work_order_id: workOrderId, entry_type: "inventory" }, select: { part_id: true, inventory_material_key: true } });
  return lines.some(isLinkedRequestLine);
}

async function settingsOf(tx: BackendTransaction, material: { part_id: string | null; manual_material_name: string | null; unit: string }) {
  const rows = await tx.inventory_material_settings.findMany({
    where: material.part_id
      ? { part_id: material.part_id }
      : { part_id: null, manual_material_name: { equals: literalText(material.manual_material_name ?? ""), mode: "insensitive" } },
    select: { part_id: true, manual_material_name: true, unit: true, archived_at: true, purchase_unit: true, conversion_quantity: true },
  });
  const key = buildBalanceKey(material);
  return rows.find((r) => buildBalanceKey(r) === key) ?? null;
}

function checkConversion(item: ReceiveItem, stockUnit: string, setup: { purchase_unit: string | null; conversion_quantity: unknown } | null) {
  const purchaseUnit = item.purchase_unit?.trim() || null;
  const conversion = item.conversion_quantity === null || item.conversion_quantity === undefined ? null : Number(item.conversion_quantity);
  if (purchaseUnit === null && conversion === null) return;
  if (purchaseUnit === null || conversion === null || !(conversion > 0)) stop(item, "the purchase unit conversion on the request is incomplete.");
  if (sameUnit(purchaseUnit, stockUnit) && conversion !== 1) stop(item, `the request says 1 ${purchaseUnit} = ${conversion} ${stockUnit}, which cannot be right.`);
  const now = setup?.conversion_quantity == null ? null : Number(setup.conversion_quantity);
  if (setup?.purchase_unit && now !== null && sameUnit(setup.purchase_unit, purchaseUnit) && Math.abs(now - conversion) > 1e-9) {
    stop(item, `the request says 1 ${purchaseUnit} = ${conversion} ${stockUnit}, but Inventory now says 1 ${setup.purchase_unit} = ${now} ${stockUnit}.`);
  }
}

async function linkedTarget(tx: BackendTransaction, item: ReceiveItem): Promise<ReceiveTarget> {
  const savedKey = item.inventory_material_key?.trim() || null;
  if (savedKey && item.part_id && savedKey.toLowerCase() !== `part:${item.part_id}`.toLowerCase()) {
    stop(item, "the request line is linked to two different Inventory items.");
  }
  const key = savedKey ?? `part:${item.part_id}`;
  let material = await getOfflineInventoryMaterialByKey(key, tx);
  if (material) {
    // The same lock Issue, Edit and Archive take, then the item as it is now.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${material.key}, 0))`;
    material = await getOfflineInventoryMaterialByKey(key, tx);
  }

  if (!material) {
    // A catalog part with no stock history yet is still an exact item.
    const part = item.part_id
      ? await tx.parts.findUnique({ where: { id: item.part_id }, select: { id: true, unit_of_measure: true } })
      : null;
    if (!part?.unit_of_measure?.trim()) stop(item, "the Inventory item linked to this request line was not found.");
    if (item.unit && !sameUnit(item.unit, part.unit_of_measure)) stop(item, `the request is in ${item.unit}, but the linked Inventory item is kept in ${part.unit_of_measure}.`);
    checkConversion(item, part.unit_of_measure, null);
    return { part_id: part.id, manual_material_name: null, manual_part_number: null, ss_rec_code: item.ss_rec_code, category: OTHER_CATEGORY, unit: part.unit_of_measure };
  }

  // A manual item's name is its identity, so a different name on the line
  // means the line was changed after it was linked. A catalog part is its id.
  if (!material.part_id && normalizeMaterialKey(item.description) !== normalizeMaterialKey(material.display_name)) {
    stop(item, `the request line is linked to a different Inventory item (${material.display_name}).`);
  }
  if (item.unit && !sameUnit(item.unit, material.unit)) {
    stop(item, `the request is in ${item.unit}, but the linked Inventory item is kept in ${material.unit}.`);
  }
  const settings = await settingsOf(tx, material);
  if (settings?.archived_at) stop(item, "the linked Inventory item is archived.");
  checkConversion(item, material.unit, settings);
  return {
    part_id: material.part_id,
    manual_material_name: material.part_id ? null : material.manual_material_name,
    manual_part_number: material.manual_part_number,
    ss_rec_code: material.ss_rec_code,
    category: material.category,
    unit: material.unit,
  };
}

type JobCardLine = { part_id: string | null; inventory_material_key: string | null; description: string; unit_of_measure: string };

const distinct = (values: string[]) => values.filter((v, i) => values.findIndex((x) => sameUnit(x, v)) === i);

// A line without its own link: the unit it is kept in and, when the one Job
// Card line it was made from is linked, that link (a request made together
// with its Job Card is saved without one).
function fromJobCard(item: ReceiveItem, jobCardLines: JobCardLine[]): ReceiveItem {
  const own = item.unit?.trim() || null;
  const named = jobCardLines.filter((l) => l.description.toLowerCase() === item.description.toLowerCase());
  const units = distinct(named.map((l) => l.unit_of_measure));
  if (own && units.length > 0 && !units.some((u) => sameUnit(u, own))) {
    stop(item, `the request is in ${own}, but the Job Card lists this material in ${units.join(" and ")}.`);
  }
  const unit = own ?? (units.length === 1 ? units[0] : null);
  if (!unit) stop(item, "the request line has no Inventory item and no unit.");
  const linked = named.filter((l) => sameUnit(l.unit_of_measure, unit) && isLinkedRequestLine(l));
  if (linked.length === 0) return { ...item, unit };
  if (distinct(linked.map(linkOf)).length > 1) stop(item, "the Job Card links this material to more than one Inventory item.");
  return { ...item, unit, part_id: linked[0].part_id, inventory_material_key: linked[0].inventory_material_key };
}

const linkOf = (i: { part_id: string | null; inventory_material_key: string | null }) => (i.inventory_material_key?.trim() || `part:${i.part_id}`).toLowerCase();

/**
 * The receive target of every given line, by line id. Throws, so that nothing
 * is received, when one of them is inconsistent. The caller holds the Job Card
 * lock and the request row lock; material locks are taken here in key order.
 */
export async function resolveReceiveTargets(tx: BackendTransaction, workOrderId: string | null, items: ReceiveItem[]): Promise<Map<string, ReceiveTarget>> {
  // Inventory lines only: a manual material / outside service line is never
  // received into Inventory.
  const jobCardLines =
    workOrderId && !items.every(isLinkedRequestLine)
      ? await tx.workOrderRequiredPart.findMany({
          where: { work_order_id: workOrderId, entry_type: "inventory" },
          select: { part_id: true, inventory_material_key: true, description: true, unit_of_measure: true },
        })
      : [];
  const lines = items.map((i) => (isLinkedRequestLine(i) ? i : fromJobCard(i, jobCardLines)));

  const targets = new Map<string, ReceiveTarget>();
  const linked = lines.filter(isLinkedRequestLine).sort((a, b) => (linkOf(a) < linkOf(b) ? -1 : linkOf(a) > linkOf(b) ? 1 : 0));
  for (const line of linked) targets.set(line.id, await linkedTarget(tx, line));
  for (const line of lines.filter((l) => !isLinkedRequestLine(l))) {
    targets.set(line.id, {
      part_id: null,
      manual_material_name: line.description,
      manual_part_number: line.part_number,
      ss_rec_code: line.ss_rec_code,
      category: OTHER_CATEGORY,
      unit: line.unit!,
    });
  }
  return targets;
}
