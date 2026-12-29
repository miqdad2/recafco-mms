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

// Unified Material Processing Flow Unit 10G.23.
//
// Replaces Daily Activity's "Issue Available -> Receive Materials -> Issue
// Available again" two-step dance with one action: for every required-
// materials line that isn't fully issued yet, receive whatever shortage
// exists (skipped entirely when nothing is short), then issue the full
// remaining requirement. Writes directly against work_order_required_parts
// + offline_inventory_movements — the same tables/conventions
// getMaterialFulfillmentForWorkOrder and issueOfflineMaterialAction already
// use — deliberately bypassing the parts_request_items table for the writes
// themselves (unlike the old per-item Receive Materials modal) so the real
// required unit (work_order_required_parts.unit_of_measure) is always used
// directly, not the hardcoded-"PCS" fallback Unit 10G.14 had to work around
// on that older path. No second inventory system, no new movement_type, no
// bypassed history: every quantity that moves is still one real RECEIVED or
// ISSUED offline_inventory_movements row, exactly like every other
// Receive/Issue surface in this app already writes.

function assertCanProcessMaterials(context: CurrentUserContext) {
  // Both existing gates, not a new permission — Task 12 explicitly forbids
  // adding a new broad permission. Process Materials does both a receive and
  // an issue, so it requires whichever of the two existing checks a given
  // role's grant is missing to fail loudly rather than silently skip a step.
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
  receivedCount: number;
  issuedCount: number;
  skippedCount: number;
  message: string;
};

function buildResultMessage(receivedCount: number, issuedCount: number): string {
  if (receivedCount === 0 && issuedCount === 0) return "No remaining materials to process.";
  const parts: string[] = [];
  if (receivedCount > 0) parts.push(`received ${receivedCount} item${receivedCount === 1 ? "" : "s"}`);
  if (issuedCount > 0) parts.push(`issued ${issuedCount} item${issuedCount === 1 ? "" : "s"}`);
  // Task 4's own example: "Materials processed successfully. Received 1 item
  // and issued 2 items." — capitalize only the first clause.
  const body = parts.join(" and ");
  return `Materials processed successfully. ${body.charAt(0).toUpperCase()}${body.slice(1)}.`;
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
      return { workOrderNumber: wo.work_order_number, receivedCount: 0, issuedCount: 0, skippedCount: fulfillment.length };
    }

    const counterparty = `Job Card ${wo.work_order_number ?? workOrderId}`;
    let receivedCount = 0;
    let issuedCount = 0;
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

      let availableNow = available;
      const shortageNow = Math.max(remainingNow - availableNow, 0);

      if (shortageNow > 1e-9) {
        // Unit 10G.14 note carried forward: unit comes directly from this
        // required-parts row (line.unit), never a parts_request_items
        // fallback — the exact bug that unit fixed for the older receive
        // path never applies here because this path never reads
        // parts_request_items' own (nonexistent) unit column at all.
        await tx.offline_inventory_movements.create({
          data: {
            movement_type: "RECEIVED",
            movement_date: new Date(),
            part_id: line.part_id,
            manual_material_name: line.part_id ? null : line.description,
            manual_part_number: line.part_id ? null : line.part_number,
            category: normalizeCategory(null),
            quantity: shortageNow,
            unit: line.unit,
            counterparty,
            purpose: `Process Materials — required for ${wo.work_order_number ?? workOrderId}`,
            related_work_order_id: workOrderId,
            created_by: context.userId,
          },
        });
        availableNow += shortageNow;
        receivedCount += 1;
      }

      // Task 8 — after any needed receive, availableNow >= remainingNow
      // always holds, so issueQty is just remainingNow; min() kept anyway as
      // a defensive floor rather than trusting that invariant blindly.
      const issueQty = Math.min(remainingNow, availableNow);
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
    if (receivedCount > 0 || issuedCount > 0) {
      await syncPartsRequestStatusAfterFullIssueInTx(tx, context, workOrderId);
    }

    return {
      workOrderNumber: wo.work_order_number,
      receivedCount,
      issuedCount,
      skippedCount: alreadyDone + raceSkipped,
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
    receivedCount: inner.receivedCount,
    issuedCount: inner.issuedCount,
    skippedCount: inner.skippedCount,
    message: buildResultMessage(inner.receivedCount, inner.issuedCount),
  };
}
