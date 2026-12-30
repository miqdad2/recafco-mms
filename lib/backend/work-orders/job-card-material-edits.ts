import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { saveDefaultsFromJobCard } from "@/lib/backend/material-prices/default-prices";
import { decideLinePrices, defaultRequests } from "@/lib/backend/material-prices/job-card-prices";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import type { MaterialListChange } from "@/lib/backend/parts-requests/correction";
import { getMaterialsLock } from "@/lib/backend/parts-requests/correction-state";
import { getActiveRequest } from "@/lib/backend/parts-requests/correction";
import { lockPartsRequestForUpdate } from "@/lib/backend/parts-requests/repository";
import { parseExpectedDefault } from "@/lib/store/default-price";
import { getMaterialUnitSetupByKey, getOfflineInventoryMaterialByKey, resolveMaterialMatchByKey } from "@/lib/store/offline-inventory-data";
import { RequiredPartRowError } from "@/lib/work-orders/job-card-form";
import {
  MAX_INVENTORY_EDIT_ROWS,
  listChanged,
  planInventoryLineEdits,
  type ExistingInventoryLine,
  type PostedInventoryLine,
} from "@/lib/work-orders/job-card-edit-materials";
import { getMaterialFulfillmentForWorkOrder } from "@/lib/work-orders/material-fulfillment";
import { INVENTORY_ENTRY_TYPE, MANUAL_ENTRY_TYPE } from "@/lib/work-orders/manual-requirements";
import { parseMaterialUnitCost } from "@/lib/work-orders/material-cost-rules";

// Edit Job Card — Inventory material lines, posted as inv_req_* by the
// Materials tab (components/work-orders/edit/job-card-materials-editor.tsx).
// Rules: lib/work-orders/job-card-edit-materials.ts. Lines are updated in
// place (ids kept, so price history stays linked), never deleted and
// re-created; nothing here creates, changes or removes a stock movement, and
// only the Job Card price (estimated_unit_cost) is written — never the
// Manager's confirmed costs or an issue's own price.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const value = (formData: FormData, name: string, index: number) => String(formData.get(`${name}_${index}`) ?? "").trim();

type NewMaterial = NonNullable<Awaited<ReturnType<typeof getOfflineInventoryMaterialByKey>>>;
export type ParsedInventoryEdits = {
  posted: boolean;
  pricePosted: boolean;
  rows: PostedInventoryLine[];
  newMaterials: Map<string, NewMaterial>;
  // Lines ticked "Use this price for future Job Cards", with the default the form was showing.
  defaultTicks: Array<{ id: string | null; key: string | null; name: string; expected: number | null }>;
};

export async function parsePostedInventoryLines(formData: FormData): Promise<ParsedInventoryEdits> {
  const empty: ParsedInventoryEdits = { posted: false, pricePosted: false, rows: [], newMaterials: new Map(), defaultTicks: [] };
  if (formData.get("inv_req_present") !== "1") return empty;
  const pricePosted = formData.get("inv_req_price_present") === "1";
  const rows: PostedInventoryLine[] = [];
  const newMaterials = new Map<string, NewMaterial>();
  const defaultTicks: ParsedInventoryEdits["defaultTicks"] = [];
  for (let index = 0; index < MAX_INVENTORY_EDIT_ROWS; index++) {
    const id = value(formData, "inv_req_id", index);
    const key = value(formData, "inv_req_key", index);
    if (!id && !key) continue;
    if (id && !UUID.test(id)) throw new RequiredPartRowError("This page is out of date. Reload it and try again.");
    let description = value(formData, "inv_req_description", index) || "this material";
    let unit = value(formData, "inv_req_unit", index);
    if (!id) {
      const material = await getOfflineInventoryMaterialByKey(key);
      if (!material) throw new RequiredPartRowError(`"${description}" is not in Inventory. Search and choose it from the list.`);
      description = material.display_name;
      unit = material.unit;
      newMaterials.set(key, material);
    }
    const qtyText = value(formData, "inv_req_qty", index);
    const quantity = Number(qtyText);
    if (!qtyText || !Number.isFinite(quantity)) throw new RequiredPartRowError(`Enter the quantity for "${description}".`);
    let price: number | null | undefined = undefined;
    if (pricePosted) {
      const parsed = parseMaterialUnitCost(value(formData, "inv_req_price", index));
      if (!parsed.ok) throw new RequiredPartRowError(`"${description}": ${parsed.error.replace(/^Unit cost/, "Unit price")}`);
      price = parsed.value;
    }
    rows.push({ id: id || null, materialKey: id ? null : key, description, unit, quantity, notes: value(formData, "inv_req_notes", index) || null, price });
    if (value(formData, "inv_req_use_default", index) === "1") {
      defaultTicks.push({ id: id || null, key: id ? null : key, name: description, expected: parseExpectedDefault(value(formData, "inv_req_default_seen", index)) });
    }
  }
  return { posted: true, pricePosted, rows, newMaterials, defaultTicks };
}

async function availabilityFor(key: string | null, stockQty: number): Promise<string> {
  const resolution = await resolveMaterialMatchByKey(key);
  if (!resolution.matched) return "unchecked";
  if (resolution.balance <= 0) return "unavailable";
  return stockQty <= resolution.balance ? "available" : "partial";
}

export type AppliedInventoryEdits =
  /** list: what the open request has to follow, null when no line was added, removed or changed in quantity. */
  | { ok: true; changed: boolean; list: MaterialListChange | null; audit: { added: string[]; updated: Array<{ id: string; description: string; quantity?: [number, number]; price?: [number | null, number | null]; notes?: boolean }>; removed: string[] } }
  | { ok: false; problem: string; stale?: boolean };

/** Applies posted Inventory line edits inside the caller's transaction (Job Card already locked). */
export async function applyInventoryLineEdits(
  tx: BackendTransaction,
  context: CurrentUserContext,
  workOrderId: string,
  parsed: ParsedInventoryEdits
): Promise<AppliedInventoryEdits> {
  const none = { ok: true as const, changed: false, list: null, audit: { added: [], updated: [], removed: [] } };
  if (!parsed.posted) return none;

  // The request row is locked before the Job Card row is written (receiving
  // takes them in the same order).
  const openRequest = await getActiveRequest(tx, workOrderId);
  if (openRequest) await lockPartsRequestForUpdate(tx, openRequest.id);
  // Decided here, under the locks: a request approved or received since the page was opened locks the list.
  const requestLock = await getMaterialsLock(tx, workOrderId);
  const [lines, fulfillment] = await Promise.all([
    tx.workOrderRequiredPart.findMany({
      where: { work_order_id: workOrderId, entry_type: { not: MANUAL_ENTRY_TYPE } },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
      select: { id: true, description: true, unit_of_measure: true, quantity_required: true, notes: true, estimated_unit_cost: true, inventory_material_key: true, part_id: true },
    }),
    getMaterialFulfillmentForWorkOrder(tx, workOrderId),
  ]);
  const issuedById = new Map(fulfillment.map((f) => [f.id, f.issued_qty]));
  const existing: ExistingInventoryLine[] = lines.map((l) => ({
    id: l.id,
    description: l.description,
    unit: l.unit_of_measure,
    quantity: Number(l.quantity_required),
    notes: l.notes,
    estimatedUnitCost: l.estimated_unit_cost !== null ? Number(l.estimated_unit_cost) : null,
    issued: issuedById.get(l.id) ?? 0,
    materialKey: l.inventory_material_key,
  }));
  // The server decides every line's price: posted (when allowed), the saved
  // one, or the known cost of a newly added material. A line the plan refuses as
  // unknown is passed through unchanged.
  const savedLine = new Map(existing.map((e) => [e.id, e]));
  const prices = await decideLinePrices(
    tx,
    context,
    parsed.rows.map((r) => ({ materialKey: r.id ? savedLine.get(r.id)?.materialKey ?? null : r.materialKey, saved: r.id ? savedLine.get(r.id)?.estimatedUnitCost ?? null : undefined, posted: r.price }))
  );
  const rows = parsed.rows.map((r, i) => ({ ...r, price: r.id && r.price === undefined ? undefined : prices[i] }));
  const result = planInventoryLineEdits(existing, rows, requestLock);
  if (!result.ok) return result;
  const { plan } = result;
  const materialKeyOf = new Map(existing.map((e) => [e.id, e.materialKey]));
  await saveDefaultsFromJobCard(
    tx,
    context,
    workOrderId,
    defaultRequests(
      parsed.defaultTicks.map((t) => {
        const index = parsed.rows.findIndex((r) => (t.id ? r.id === t.id : r.id === null && r.materialKey === t.key));
        return { key: t.id ? materialKeyOf.get(t.id) : t.key, name: t.name, price: prices[index] ?? null, useAsDefault: true, expected: t.expected };
      })
    )
  );
  if (!plan.changed) return none;

  const now = new Date();
  if (plan.remove.length) {
    await tx.workOrderRequiredPart.deleteMany({ where: { id: { in: plan.remove.map((r) => r.id) }, work_order_id: workOrderId, entry_type: { not: MANUAL_ENTRY_TYPE } } });
  }
  for (const u of plan.update) {
    await tx.workOrderRequiredPart.updateMany({
      where: { id: u.id, work_order_id: workOrderId, entry_type: { not: MANUAL_ENTRY_TYPE } },
      data: {
        ...(u.quantityChanged
          ? {
              quantity_required: u.quantity,
              // Now entered in the Stock Unit.
              entered_quantity: u.quantity,
              entered_unit: u.before.unit,
              availability_status: await availabilityFor(u.before.materialKey, u.quantity),
            }
          : {}),
        notes: u.notes,
        ...(u.price !== undefined ? { estimated_unit_cost: u.price } : {}),
        updated_at: now,
      },
    });
  }
  let order = 0;
  const addedIds: string[] = [];
  for (const a of plan.add) {
    const material = parsed.newMaterials.get(a.materialKey!)!;
    const setup = await getMaterialUnitSetupByKey(material.key);
    const created = await tx.workOrderRequiredPart.create({
      select: { id: true },
      data: {
        // After the existing lines, in the order entered.
        created_at: new Date(now.getTime() + order++),
        work_order_id: workOrderId,
        entry_type: INVENTORY_ENTRY_TYPE,
        description: material.display_name,
        part_number: material.manual_part_number ?? null,
        part_id: material.part_id,
        inventory_material_key: material.key,
        ss_rec_code: material.ss_rec_code,
        quantity_required: a.quantity,
        unit_of_measure: material.unit,
        entered_quantity: a.quantity,
        entered_unit: material.unit,
        purchase_unit: setup.purchase_unit,
        conversion_quantity: setup.conversion_quantity,
        notes: a.notes,
        availability_status: await availabilityFor(material.key, a.quantity),
        estimated_unit_cost: a.price ?? null,
        created_by: context.userId,
      },
    });
    addedIds.push(created.id);
  }
  const partIdOf = new Map(lines.map((l) => [l.id, l.part_id]));
  return {
    ok: true,
    changed: true,
    list: listChanged(plan)
      ? {
          touchedLineIds: [...plan.update.filter((u) => u.quantityChanged).map((u) => u.id), ...addedIds],
          removed: plan.remove.map((r) => ({ description: r.description, unit: r.unit, part_id: partIdOf.get(r.id) ?? null, materialKey: r.materialKey })),
        }
      : null,
    audit: {
      added: plan.add.map((a) => `${a.description} × ${a.quantity}`),
      updated: plan.update.map((u) => ({
        id: u.id,
        description: u.before.description,
        ...(u.quantityChanged ? { quantity: [u.before.quantity, u.quantity] as [number, number] } : {}),
        ...(u.price !== undefined ? { price: [u.before.estimatedUnitCost, u.price] as [number | null, number | null] } : {}),
        ...((u.before.notes ?? null) !== (u.notes ?? null) ? { notes: true } : {}),
      })),
      removed: plan.remove.map((r) => r.description),
    },
  };
}
