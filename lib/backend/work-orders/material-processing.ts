import "server-only";

import type { Prisma } from "@prisma/client";

import type { CurrentUserContext } from "@/lib/auth/context";
import { AppError } from "@/lib/errors/app-error";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { syncPartsRequestStatusAfterFullIssueInTx } from "@/lib/backend/parts-requests/service";
import { assertJobCardRequestNotReturned } from "@/lib/backend/parts-requests/correction";
import { lockJobCardActivity } from "@/lib/backend/work-orders/repository";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";
import { getMaterialFulfillmentForWorkOrder } from "@/lib/work-orders/material-fulfillment";
import { buildBalanceKey, canManageOfflineInventory } from "@/lib/store/offline-inventory-data";
import { normalizeCategory } from "@/components/store/offline-inventory-types";
import { canReceiveIssueMaterials } from "@/lib/parts-requests/visibility";
import { canViewCosts } from "@/lib/security/permissions";
import { writeAuditLog } from "@/lib/audit/log";
import { assertMayTypeIssuePrice } from "@/lib/backend/material-prices/permissions";
import { resolveIssuePriceInTx } from "@/lib/backend/store/issue-pricing";

// Process Materials: issues what is in stock to the Job Card, one confirmation
// for every required line. It never receives: a missing quantity is requested,
// approved by the Manager and recorded when it is delivered (issueMaterials,
// lib/backend/parts-requests/service.ts). Until 2026-12-29 it recorded any
// shortage as RECEIVED without a request, an approval or a delivery.
//
// Every quantity that moves is one ISSUED offline_inventory_movements row, like
// every other issue in this app; stock is read again under the material's lock.

function assertCanProcessMaterials(context: CurrentUserContext) {
  // The two gates this action has always had; who may use it is unchanged.
  if (!canManageOfflineInventory(context)) {
    throw new AppError("You do not have permission to issue materials for this Job Card.", { code: "FORBIDDEN" });
  }
  if (!canReceiveIssueMaterials(context)) {
    throw new AppError("You do not have permission to receive materials for this Job Card.", { code: "FORBIDDEN" });
  }
}

export type ProcessJobCardMaterialsResult = {
  workOrderId: string;
  workOrderNumber: string | null;
  issuedCount: number;
  skippedCount: number;
  /** Lines that still need material that is not in stock. */
  shortCount: number;
  message: string;
};

const lines = (n: number) => `${n} material${n === 1 ? "" : "s"}`;

function buildResultMessage(issuedCount: number, shortCount: number): string {
  if (issuedCount === 0) return "No remaining materials to process.";
  const still = shortCount > 0 ? ` ${lines(shortCount)} still short. Use Request Materials for This Job for the missing quantity.` : "";
  return `Issued ${lines(issuedCount)} from stock.${still}`;
}

async function resolveCurrentBalanceAndIssuedInTx(
  tx: BackendTransaction,
  line: { part_id: string | null; description: string; unit: string },
  workOrderId: string
): Promise<{ available: number; issuedToThisJobCard: number }> {
  const where: Prisma.offline_inventory_movementsWhereInput = line.part_id
    ? { part_id: line.part_id, deleted_at: null }
    : {
        part_id: null,
        manual_material_name: { equals: line.description, mode: "insensitive" },
        unit: { equals: line.unit, mode: "insensitive" },
        deleted_at: null,
      };
  const movements = await tx.offline_inventory_movements.findMany({
    where,
    select: { movement_type: true, quantity: true, related_work_order_id: true },
  });
  let available = 0;
  let issuedToThisJobCard = 0;
  for (const m of movements) {
    const q = Number(m.quantity);
    if (m.movement_type === "RECEIVED" || m.movement_type === "OPENING_STOCK") available += q;
    else if (m.movement_type === "ISSUED") {
      available -= q;
      if (m.related_work_order_id === workOrderId) issuedToThisJobCard += q;
    }
  }
  return { available, issuedToThisJobCard };
}

export async function processJobCardMaterials(
  context: CurrentUserContext,
  workOrderId: string,
  // Optional typed unit price per Required Materials line id (KWD, already
  // parsed by parseIssueUnitPrice). Needs cost permission and the rights to
  // edit issue prices AND Job Card prices, checked in the transaction; a line
  // without one takes the automatic price (see lib/store/issue-price.ts).
  options: { unitPriceByLineId?: Record<string, number> } = {}
): Promise<ProcessJobCardMaterialsResult> {
  assertCanProcessMaterials(context);
  const unitPriceByLineId = options.unitPriceByLineId ?? {};
  if (Object.keys(unitPriceByLineId).length > 0 && !canViewCosts(context)) {
    throw new AppError("You do not have permission to set a material price.", { code: "FORBIDDEN" });
  }
  const typedPrices: Array<{ lineId: string; movementId: string; unitCost: number; quantity: number }> = [];
  const visibilityFilter = getWorkOrderVisibilityFilter(context);

  const inner = await withBackendTransaction(context.userId, async (tx) => {
    // One action per Job Card at a time: a second click waits, then finds
    // nothing left to issue; a return / closure / edit never crosses it.
    await lockJobCardActivity(tx, workOrderId);
    const wo = await tx.work_orders.findFirst({
      where: { id: workOrderId, deleted_at: null, AND: [visibilityFilter] },
      select: { id: true, work_order_number: true, status: true },
    });
    if (!wo) throw new AppError("Job Card not found.", { code: "NOT_FOUND" });
    if (wo.status === "Closed") {
      throw new AppError("This Job Card is closed. Materials can no longer be processed.", { code: "WORKFLOW_ERROR" });
    }

    await assertJobCardRequestNotReturned(tx, workOrderId);

    if (Object.keys(unitPriceByLineId).length > 0) await assertMayTypeIssuePrice(tx, context, true);

    // Task 1/2/3 — a first, un-locked read decides which lines even need a
    // trip through the lock below; Task 6 re-derives the real remaining/
    // available numbers for each such line INSIDE its own advisory lock
    // right before writing, so a concurrent click/tab/direct Offline
    // Inventory action can never be double-counted.
    const fulfillment = await getMaterialFulfillmentForWorkOrder(tx, workOrderId);
    const alreadyDone = fulfillment.length - fulfillment.filter((f) => f.remaining_qty > 1e-9).length;
    const candidates = fulfillment.filter((f) => f.remaining_qty > 1e-9);

    if (candidates.length === 0) {
      return { workOrderNumber: wo.work_order_number, issuedCount: 0, skippedCount: fulfillment.length, shortCount: 0 };
    }

    const counterparty = `Job Card ${wo.work_order_number ?? workOrderId}`;
    let issuedCount = 0;
    let shortCount = 0;
    let raceSkipped = 0;

    // Sequential (not Promise.all) — required materials rows rarely exceed a
    // handful per Job Card (the wizard caps at 8), and processing one
    // identity's lock at a time keeps this trivially easy to reason about
    // and matches issueOfflineMaterialAction's own one-movement-at-a-time
    // locking convention.
    for (const line of candidates) {
      const lockKey = buildBalanceKey({ part_id: line.part_id, manual_material_name: line.part_id ? null : line.description, unit: line.unit });
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

      const { available, issuedToThisJobCard } = await resolveCurrentBalanceAndIssuedInTx(tx, line, workOrderId);
      const remainingNow = Math.max(line.required_qty - issuedToThisJobCard, 0);
      if (remainingNow <= 1e-9) {
        // Task 6 — already fully issued since the outer snapshot (another
        // click/tab/action beat this one to it) — skip, don't double-issue.
        raceSkipped += 1;
        continue;
      }

      // Only what is really in stock is issued. The rest stays on the Job Card
      // as remaining until a delivery is received.
      const issueQty = Math.min(remainingNow, Math.max(available, 0));
      if (remainingNow - issueQty > 1e-9) shortCount += 1;
      if (issueQty > 1e-9) {
        // The price this issue keeps: typed for this line, else the last
        // known cost, else unknown.
        const typed = Object.prototype.hasOwnProperty.call(unitPriceByLineId, line.id) ? unitPriceByLineId[line.id] : null;
        const price = await resolveIssuePriceInTx(
          tx,
          { part_id: line.part_id, manual_material_name: line.part_id ? null : line.description, unit: line.unit },
          issueQty,
          typed
        );
        const issued = await tx.offline_inventory_movements.create({
          data: {
            unit_cost: price.unit_cost,
            total_cost: price.total_cost,
            unit_cost_source: price.unit_cost_source,
            movement_type: "ISSUED",
            movement_date: new Date(),
            part_id: line.part_id,
            manual_material_name: line.part_id ? null : line.description,
            manual_part_number: line.part_id ? null : line.part_number,
            category: normalizeCategory(null),
            quantity: issueQty,
            unit: line.unit,
            counterparty,
            purpose: `Required material for ${wo.work_order_number ?? workOrderId}`,
            related_work_order_id: workOrderId,
            created_by: context.userId,
          },
        });
        if (typed !== null) typedPrices.push({ lineId: line.id, movementId: issued.id, unitCost: typed, quantity: issueQty });
        issuedCount += 1;
      }
    }

    // Keeps the linked Materials Request's own status (and the Job Card's
    // legacy status field) honest — the exact same helper
    // issueOfflineMaterialAction already calls after a direct Offline
    // Inventory issue, reused verbatim rather than reimplemented. A no-op
    // when there's nothing linked or materials aren't fully done yet.
    if (issuedCount === 0 && shortCount > 0) {
      throw new AppError("Nothing was issued: the remaining materials are not in stock. Use Request Materials for This Job. They can be issued after the delivery is received.", { code: "CONFLICT" });
    }
    if (issuedCount > 0) {
      await syncPartsRequestStatusAfterFullIssueInTx(tx, context, workOrderId);
    }

    return {
      workOrderNumber: wo.work_order_number,
      issuedCount,
      skippedCount: alreadyDone + raceSkipped,
      shortCount,
    };
  });

  // Who typed an issue price, and when (each movement also keeps created_by /
  // created_at and unit_cost_source = "manual").
  for (const p of typedPrices) {
    await writeAuditLog({
      actorId: context.userId,
      action: "offline_inventory.issue_price_entered",
      entityType: "offline_inventory_movement",
      entityId: p.movementId,
      summary: `Unit price ${p.unitCost.toFixed(3)} KWD entered on a stock issue for ${inner.workOrderNumber ?? "a Job Card"}`,
      metadata: { unit_cost: p.unitCost, quantity: p.quantity, required_material_line_id: p.lineId, related_work_order_id: workOrderId },
    });
  }

  return {
    workOrderId,
    workOrderNumber: inner.workOrderNumber,
    issuedCount: inner.issuedCount,
    skippedCount: inner.skippedCount,
    shortCount: inner.shortCount,
    message: buildResultMessage(inner.issuedCount, inner.shortCount),
  };
}
