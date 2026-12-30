import "server-only";

import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { AppError } from "@/lib/errors/app-error";
import { buildBalanceKey } from "@/lib/store/offline-inventory-data";
import { sameRequestMaterial } from "@/lib/backend/parts-requests/correction";
import { ACTIVE_MATERIALS_REQUEST_STATUSES } from "@/lib/backend/parts-requests/repository";
import type { CurrentUserContext } from "@/lib/auth/context";
import { awaitsApproval } from "@/lib/parts-requests/approval-rule";
import { shortRequestNumber } from "@/lib/parts-requests/request-correction";
import { getMaterialFulfillmentForWorkOrder, getMaterialFulfillmentForWorkOrders } from "@/lib/work-orders/material-fulfillment";

// Inventory Control's own Issue and Receive forms can name a Job Card. These
// checks keep them in step with that Job Card's material list. Call both under
// the Job Card lock. A material that is not on the list is added to it by Add &
// Issue (job-card-added-material.ts).

type Identity = { part_id: string | null; manual_material_name: string | null; unit: string };

async function jobCardLine(tx: BackendTransaction, workOrderId: string, material: Identity) {
  const key = buildBalanceKey(material);
  const lines = await getMaterialFulfillmentForWorkOrder(tx, workOrderId);
  return lines.find((l) => buildBalanceKey({ part_id: l.part_id, manual_material_name: l.part_id ? null : l.description, unit: l.unit }) === key) ?? null;
}

/** Never issue more to a Job Card than its line still needs. False: the material is not on its list. */
export async function assertNotOverIssuing(tx: BackendTransaction, workOrderId: string, material: Identity, quantity: number): Promise<boolean> {
  const line = await jobCardLine(tx, workOrderId, material);
  if (!line) return false;
  if (quantity <= line.remaining_qty + 1e-9) return true;
  throw new AppError(
    line.remaining_qty <= 1e-9
      ? `"${line.description}" is already fully issued to this Job Card. To use more, first raise its quantity on Edit Job Card.`
      : `This Job Card needs only ${line.remaining_qty} ${line.unit} more of "${line.description}". To use more, first raise its quantity on Edit Job Card.`,
    { code: "VALIDATION_ERROR" }
  );
}

/** A delivery for a Job Card's missing material is recorded on its approved Materials Request, so it is counted once. */
export async function assertReceivedOnRequest(tx: BackendTransaction, workOrderId: string, material: Identity) {
  const line = await jobCardLine(tx, workOrderId, material);
  if (!line || line.remaining_qty <= 1e-9) return;
  throw new AppError(
    `"${line.description}" is still needed on this Job Card. Record the delivery on the Job Card's Materials Request (Receive Materials) after the Manager approves it.`,
    { code: "WORKFLOW_ERROR" }
  );
}

const NO_OPEN_NEED = ["Created", "Closed", "Cancelled", "Rejected"];

/**
 * A delivery recorded without naming a Job Card (Inventory Control's Receive form,
 * a general inventory request) must not go around the Manager's approval: while an
 * open Job Card is short of the material and no approved request covers it, only
 * someone who approves requests may record it. Material that no open Job Card is
 * short of, or that an approved request already covers, is received as before.
 */
export async function assertNoReceiptAroundApproval(tx: BackendTransaction, context: CurrentUserContext, material: Identity) {
  if (context.role?.slug === "super_admin" || context.permissions.includes("parts_requests.approve")) return;
  const lines = await tx.workOrderRequiredPart.findMany({
    where: {
      entry_type: "inventory",
      work_orders: { deleted_at: null, status: { notIn: NO_OPEN_NEED } },
      ...(material.part_id
        ? { part_id: material.part_id }
        : { part_id: null, description: { equals: material.manual_material_name ?? "", mode: "insensitive" as const }, unit_of_measure: { equals: material.unit, mode: "insensitive" as const } }),
    },
    select: { id: true, work_order_id: true, inventory_material_key: true },
  });
  if (lines.length === 0) return;
  const ids = [...new Set(lines.map((l) => l.work_order_id))];
  const keyOf = new Map(lines.map((l) => [l.id, l.inventory_material_key]));
  const [cards, requests] = await Promise.all([
    getMaterialFulfillmentForWorkOrders(tx, ids),
    tx.parts_requests.findMany({
      where: { work_order_id: { in: ids }, status: { in: [...ACTIVE_MATERIALS_REQUEST_STATUSES] } },
      select: {
        work_order_id: true, parts_request_number: true, status: true, approved_by: true,
        parts_request_items: { select: { part_id: true, description: true, unit: true, inventory_material_key: true } },
        work_orders: { select: { work_order_number: true } },
      },
    }),
  ]);
  for (const id of ids) {
    const short = (cards.get(id) ?? []).find((f) => keyOf.has(f.id) && f.shortage_qty > 1e-9);
    if (!short) continue;
    const request = requests.find((r) => r.work_order_id === id && r.parts_request_items.some((i) => sameRequestMaterial(i, { ...short, inventory_material_key: keyOf.get(short.id) ?? null })));
    if (request && !awaitsApproval(request)) continue;
    const card = await tx.work_orders.findUnique({ where: { id }, select: { work_order_number: true } });
    throw new AppError(
      `Nothing was received. Job Card ${card?.work_order_number ?? ""} is short of "${short.description}" and ${request ? `its Request ${shortRequestNumber(request.parts_request_number)} is not approved yet` : "has no approved request for it"}. If this delivery is for that Job Card, ${request ? "receive it on that request after the Manager approves it" : "request the missing quantity there first; the Manager approves it"}. If it is for general stock, ask the Maintenance Manager to record it.`,
      { code: "WORKFLOW_ERROR" }
    );
  }
}
