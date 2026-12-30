import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { sameRequestMaterial } from "@/lib/backend/parts-requests/correction";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import type { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors/app-error";
import { savedStockLineTotal } from "@/lib/materials/request-pricing";
import { asksForMoreThanMissing, checkQuantityFirst, outstandingOf, quantityReviewProblem, REQUEST_QUANTITY_REVIEWED_ACTION, type ReviewLine } from "@/lib/parts-requests/quantity-review";
import { getMaterialFulfillmentForWorkOrder } from "@/lib/work-orders/material-fulfillment";

// Rules: lib/parts-requests/quantity-review.ts. Never touches stock.

type DbClient = typeof prisma | BackendTransaction;

const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
const round2 = (n: number) => Math.round(n * 100) / 100;
const numberOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function getReviewLines(db: DbClient, requestId: string, workOrderId: string | null): Promise<ReviewLine[]> {
  const [items, card, cardLines] = await Promise.all([
    db.parts_request_items.findMany({ where: { parts_request_id: requestId }, orderBy: [{ created_at: "asc" }, { id: "asc" }] }),
    workOrderId ? getMaterialFulfillmentForWorkOrder(db, workOrderId) : Promise.resolve([]),
    workOrderId ? db.workOrderRequiredPart.findMany({ where: { work_order_id: workOrderId, entry_type: "inventory" }, select: { id: true, inventory_material_key: true } }) : Promise.resolve([]),
  ]);
  const keyOf = new Map(cardLines.map((l) => [l.id, l.inventory_material_key]));
  return items.map((i) => {
    const line = card.find((f) => sameRequestMaterial(i, { ...f, inventory_material_key: keyOf.get(f.id) ?? null }) && (!i.unit || norm(i.unit) === norm(f.unit)));
    const conversion = numberOrNull(i.conversion_quantity);
    return {
      itemId: i.id,
      description: i.description,
      unit: i.unit ?? line?.unit ?? "",
      requested: Number(i.quantity_requested),
      received: Number(i.issued_quantity),
      onJobCard: Boolean(line),
      needed: round2(line?.remaining_qty ?? 0),
      inStock: round2(line?.available_now ?? 0),
      purchaseUnit: i.purchase_unit,
      conversion: i.purchase_unit && conversion && conversion > 0 ? conversion : null,
    };
  });
}

/**
 * A request that asks for more than is missing is approved only where its
 * quantities are shown: an older request for the full quantity, or goods that
 * came into stock another way after the request was made.
 */
export async function assertQuantitiesReviewed(db: DbClient, request: { id: string; parts_request_number: string | null; work_order_id: string | null }) {
  const over = asksForMoreThanMissing(await getReviewLines(db, request.id, request.work_order_id));
  if (over.length > 0) throw new AppError(checkQuantityFirst(request.parts_request_number, over), { code: "CONFLICT" });
}

/**
 * Saves what the Manager typed as still to receive. Call under the Job Card and
 * request row locks, after the version check. Returns false when nothing changed.
 * The quantities before and after stay in the audit row.
 */
export async function applyReviewedQuantities(
  tx: BackendTransaction,
  context: CurrentUserContext,
  request: { id: string; parts_request_number: string | null; work_order_id: string | null },
  quantities: ReadonlyArray<{ itemId: string; outstanding: number }>,
  reason: string,
  returned: boolean
): Promise<boolean> {
  const lines = await getReviewLines(tx, request.id, request.work_order_id);
  const next = new Map(quantities.map((q) => [q.itemId, q.outstanding]));
  const problem = quantityReviewProblem(lines, next, reason, returned);
  if (problem) throw new AppError(problem, { code: "VALIDATION_ERROR" });
  const changed = lines.filter((l) => Math.abs(next.get(l.itemId)! - outstandingOf(l)) > 1e-9);
  if (changed.length === 0) return false;

  for (const l of changed) {
    const quantity = round2(l.received + next.get(l.itemId)!);
    // Nothing received and nothing to come: the item leaves the request (kept in the audit row).
    if (quantity <= 1e-9) await tx.parts_request_items.delete({ where: { id: l.itemId } });
    else await tx.parts_request_items.update({ where: { id: l.itemId }, data: { quantity_requested: quantity } });
  }
  const items = await tx.parts_request_items.findMany({ where: { parts_request_id: request.id } });
  const total = items.reduce(
    (sum, i) => sum + savedStockLineTotal({ quantity_requested: Number(i.quantity_requested), unit_price: numberOrNull(i.unit_price), conversion_quantity: numberOrNull(i.conversion_quantity), entered_unit_price: numberOrNull(i.entered_unit_price), price_basis: i.price_basis }),
    0
  );
  await tx.parts_requests.update({ where: { id: request.id }, data: { total_price: Math.round(total * 1000) / 1000, updated_by: context.userId } });
  const show = (l: ReviewLine, quantity: number) => ({ description: l.description, quantity, unit: l.unit, received: l.received });
  await tx.audit_logs.create({
    data: {
      actor_id: context.userId,
      action: REQUEST_QUANTITY_REVIEWED_ACTION,
      entity_type: "parts_request",
      entity_id: request.id,
      summary: `Changed the quantity of ${request.parts_request_number ?? "Materials Request"}`,
      metadata: {
        reason: reason.trim(),
        work_order_id: request.work_order_id,
        before: lines.map((l) => show(l, l.requested)),
        after: lines.map((l) => show(l, round2(l.received + next.get(l.itemId)!))).filter((l) => l.quantity > 0),
      },
    },
  });
  return true;
}
