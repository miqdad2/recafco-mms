import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { AppError } from "@/lib/errors/app-error";
import { buildBalanceKey, getLastUnitCostsForIdentities } from "@/lib/store/offline-inventory-data";
import { INVENTORY_ENTRY_TYPE } from "@/lib/work-orders/manual-requirements";

// Stock issued to a Job Card for a material that is not on its list.
//
// The Job Card's cost is built from its material lines, so such an issue needs
// its own line or its charge is lost. Add & Issue writes the line in the same
// transaction as the stock issue. Issues recorded before that rule get their
// line when closure is requested. A Job Card that is already closed is never
// changed. Call everything here under the Job Card lock.

export const MATERIAL_ADDED_ACTION = "work_order.material_added_on_issue";

type Identity = { part_id: string | null; manual_material_name: string | null; unit: string };
type IssuedMaterial = Identity & { name: string; part_number: string | null; ss_rec_code: string | null; quantity: number };

/** The list keeps 2 decimals. Rounded down, so the line is never short of what was issued. */
const lineQuantity = (n: number) => Math.floor(n * 100 + 1e-6) / 100;

export async function addIssuedMaterialLine(tx: BackendTransaction, context: CurrentUserContext, workOrderId: string, material: IssuedMaterial, cause: "add_and_issue" | "closure_request"): Promise<string> {
  const quantity = lineQuantity(material.quantity);
  if (quantity <= 0) throw new AppError(`Add "${material.name}" to the Job Card on Edit Job Card first.`, { code: "VALIDATION_ERROR" });
  const line = await tx.workOrderRequiredPart.create({
    select: { id: true },
    data: {
      work_order_id: workOrderId,
      entry_type: INVENTORY_ENTRY_TYPE,
      part_id: material.part_id,
      description: material.name,
      part_number: material.part_number,
      ss_rec_code: material.ss_rec_code,
      inventory_material_key: buildBalanceKey(material),
      quantity_required: quantity,
      unit_of_measure: material.unit,
      entered_quantity: quantity,
      entered_unit: material.unit,
      availability_status: "available",
      created_by: context.userId,
    },
  });
  await tx.audit_logs.create({
    data: {
      actor_id: context.userId,
      action: MATERIAL_ADDED_ACTION,
      entity_type: "work_order",
      entity_id: workOrderId,
      summary: `Added ${material.name} (${quantity} ${material.unit}) to the Job Card ${cause === "add_and_issue" ? "when it was issued" : "at the closure request: it was issued before without being on the list"}`.slice(0, 500),
      metadata: { line_id: line.id, material: material.name, quantity, unit: material.unit, cause },
    },
  });
  return line.id;
}

/** Issued materials with no line on this Job Card, one entry per material. */
async function unlistedIssues(tx: BackendTransaction, workOrderId: string): Promise<IssuedMaterial[]> {
  const [issues, lines] = await Promise.all([
    tx.offline_inventory_movements.findMany({
      where: { related_work_order_id: workOrderId, movement_type: "ISSUED", deleted_at: null },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
      select: { part_id: true, manual_material_name: true, manual_part_number: true, ss_rec_code: true, unit: true, quantity: true, parts: { select: { part_name: true, part_number: true } } },
    }),
    tx.workOrderRequiredPart.findMany({
      where: { work_order_id: workOrderId, entry_type: INVENTORY_ENTRY_TYPE },
      select: { part_id: true, description: true, unit_of_measure: true },
    }),
  ]);
  const listed = new Set(lines.map((l) => buildBalanceKey({ part_id: l.part_id, manual_material_name: l.description, unit: l.unit_of_measure })));
  const missing = new Map<string, IssuedMaterial>();
  for (const i of issues) {
    const key = buildBalanceKey(i);
    if (listed.has(key)) continue;
    const found = missing.get(key);
    if (found) found.quantity += Number(i.quantity);
    else {
      missing.set(key, {
        part_id: i.part_id,
        manual_material_name: i.manual_material_name,
        unit: i.unit,
        name: i.parts?.part_name ?? i.manual_material_name ?? "Material",
        part_number: i.manual_part_number ?? i.parts?.part_number ?? null,
        ss_rec_code: i.ss_rec_code,
        quantity: Number(i.quantity),
      });
    }
  }
  return [...missing.values()];
}

/** Closure request: earlier unlisted issues join the list, so the Manager reviews the full cost. */
export async function addUnlistedIssuesToJobCard(tx: BackendTransaction, context: CurrentUserContext, workOrderId: string) {
  for (const material of await unlistedIssues(tx, workOrderId)) await addIssuedMaterialLine(tx, context, workOrderId, material, "closure_request");
}

/** Closing: refused while an issue is outside the total. */
export async function assertIssuedMaterialsListed(tx: BackendTransaction, workOrderId: string) {
  const missing = await unlistedIssues(tx, workOrderId);
  if (missing.length === 0) return;
  throw new AppError(
    `Not closed: ${missing.map((m) => `"${m.name}"`).join(", ")} was issued to this Job Card but is not in its cost. Send the Job Card for closure again (return it for correction first if it is waiting). The material is then added with its full cost.`,
    { code: "WORKFLOW_ERROR" }
  );
}

/** Closing: a material added when it was issued must have a price (0 is a price). */
export async function assertAddedMaterialsPriced(tx: BackendTransaction, workOrderId: string) {
  const added = await tx.audit_logs.findMany({ where: { entity_id: workOrderId, action: MATERIAL_ADDED_ACTION }, select: { metadata: true } });
  const lineIds = added.flatMap((a) => {
    const id = (a.metadata as { line_id?: unknown } | null)?.line_id;
    return typeof id === "string" ? [id] : [];
  });
  if (lineIds.length === 0) return;
  const lines = await tx.workOrderRequiredPart.findMany({
    where: { id: { in: lineIds }, work_order_id: workOrderId, estimated_unit_cost: null },
    select: { part_id: true, description: true, unit_of_measure: true },
  });
  if (lines.length === 0) return;
  const nameByKey = new Map(lines.map((l) => [buildBalanceKey({ part_id: l.part_id, manual_material_name: l.description, unit: l.unit_of_measure }), l.description]));
  const unpriced = (
    await tx.offline_inventory_movements.findMany({
      where: { related_work_order_id: workOrderId, movement_type: "ISSUED", deleted_at: null, unit_cost: null },
      select: { part_id: true, manual_material_name: true, unit: true },
    })
  ).filter((m) => nameByKey.has(buildBalanceKey(m)));
  if (unpriced.length === 0) return;
  const known = await getLastUnitCostsForIdentities(unpriced, tx);
  const missing = [...new Set(unpriced.map(buildBalanceKey).filter((k) => (known.get(k) ?? null) === null))];
  if (missing.length === 0) return;
  throw new AppError(
    `Not closed: the price of ${missing.map((k) => `"${nameByKey.get(k)}"`).join(", ")} is missing, so the total is incomplete. Enter its unit cost in Closure Review (0 if it was free), then approve.`,
    { code: "WORKFLOW_ERROR" }
  );
}
