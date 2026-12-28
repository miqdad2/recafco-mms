import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { writeAuditLog } from "@/lib/audit/log";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { getWorkTimeFingerprint } from "@/lib/backend/work-orders/manager-work-hours";
import { lockJobCardActivity } from "@/lib/backend/work-orders/repository";
import { AppError } from "@/lib/errors/app-error";
import { hasPriceRightNow, lockPricePermissions, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import { lockMaterial } from "@/lib/backend/store/material-master";
import { canEditJobCardMaterialCosts, canViewCosts, isManagerRole } from "@/lib/security/permissions";
import { buildBalanceKey, getLastUnitCostsForIdentities } from "@/lib/store/offline-inventory-data";
import { issueTotalCost, MAX_ISSUE_UNIT_PRICE } from "@/lib/store/issue-price";
import { priceJobCardMaterials, type IssuedMovementPrice, type ManualRequirementCost } from "@/lib/work-orders/job-card-cost-summary";
import { getMaterialFulfillmentForWorkOrder } from "@/lib/work-orders/material-fulfillment";
import {
  isPriceReplacement,
  MAX_PRICE_EDITS,
  MAX_PRICE_REASON_LENGTH,
  PRICE_REASON_REQUIRED_MESSAGE,
  PRICES_CHANGED_MESSAGE,
  type MaterialPriceEdit,
} from "@/lib/work-orders/material-cost-rules";
import { MANUAL_ENTRY_TYPE } from "@/lib/work-orders/manual-requirements";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";

// Job Card material prices set by the Manager — in Closure Review ("Save
// Prices", optional) and at closure approval (always, in the approval's own
// transaction).
//
// - An Inventory material's price lives on each ISSUED stock movement
//   (unit_cost / total_cost / unit_cost_source). Each issue is its own edit
//   (one movement id), so a line issued several times at different prices is
//   corrected issue by issue — never all at once. Only the price fields
//   change: quantity, material, date and every stock balance stay as they are.
// - A manual material / outside service has no stock movement; its price is
//   confirmed_unit_cost on the Required Materials line. No stock movement is
//   created for it.
// - At closure approval (confirmShown) every issue / manual line without a
//   saved price gets the price the review showed (material-cost-rules.ts
//   order: Job Card price, else inventory price), so a closed Job Card keeps
//   its prices whatever stock prices do later. An issue whose automatic stock
//   price was overridden by the Job Card price is saved at the Job Card price.
// - Every change (previous → new, quantity, reason, who, when) is written to
//   job_card_material_cost_changes in the same transaction.
// - Callers hold lockJobCardActivity and have checked the review fingerprint.

export type MaterialPriceChange = { kind: "issue" | "manual"; id: string; description: string; previous: number | null; next: number; quantity: number; atClosure: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONFIRMED_AT_CLOSURE = "Price confirmed at closure approval";

export function assertValidPriceEdits(edits: MaterialPriceEdit[], allowEmpty = false) {
  if (!Array.isArray(edits)) throw new AppError("The material prices could not be read.", { code: "VALIDATION_ERROR" });
  if (edits.length === 0 && !allowEmpty) throw new AppError("There are no price changes to save.", { code: "VALIDATION_ERROR" });
  if (edits.length > MAX_PRICE_EDITS) throw new AppError("Too many price changes at once.", { code: "VALIDATION_ERROR" });
  const seen = new Set<string>();
  for (const e of edits) {
    const id = e?.kind === "issue" ? e.movementId : e?.kind === "manual" ? e.requiredPartId : "";
    if (!UUID.test(id ?? "")) throw new AppError("A price change refers to an unknown material.", { code: "VALIDATION_ERROR" });
    const key = `${e.kind}:${id}`;
    if (seen.has(key)) throw new AppError("The same material price was sent twice.", { code: "VALIDATION_ERROR" });
    seen.add(key);
    if (typeof e.unitCost !== "number" || !Number.isFinite(e.unitCost) || e.unitCost < 0 || e.unitCost > MAX_ISSUE_UNIT_PRICE) {
      throw new AppError("Unit cost must be a number from 0 to 999,999.999 KWD.", { code: "VALIDATION_ERROR" });
    }
    if (Math.round(e.unitCost * 1000) / 1000 !== e.unitCost) {
      throw new AppError("Unit cost can have at most 3 decimals.", { code: "VALIDATION_ERROR" });
    }
  }
}

/**
 * Holds the stock costs this Job Card still reads (issues with no price saved on
 * purpose) until the transaction ends, so a receipt or a cost correction can not
 * land between the fingerprint check and the prices saved at closure. Call after
 * the Job Card lock and before the fingerprint. Order: Job Card, price
 * permissions, materials.
 */
export async function lockJobCardStockPrices(tx: BackendTransaction, workOrderId: string): Promise<void> {
  const issues = await tx.offline_inventory_movements.findMany({
    where: { related_work_order_id: workOrderId, movement_type: "ISSUED", deleted_at: null, OR: [{ unit_cost: null }, { unit_cost_source: "automatic" }] },
    select: { part_id: true, manual_material_name: true, unit: true },
  });
  if (issues.length === 0) return;
  await lockPricePermissions(tx);
  for (const key of [...new Set(issues.map(buildBalanceKey))].sort()) await lockMaterial(tx, key);
}

/** Applies the Manager's price edits (and, at closure, saves every shown price) inside the caller's transaction. */
export async function applyMaterialPricesInTx(
  tx: BackendTransaction,
  context: CurrentUserContext,
  workOrderId: string,
  input: { edits: MaterialPriceEdit[]; reason: string | null; confirmShown: boolean }
): Promise<MaterialPriceChange[]> {
  const reason = (input.reason ?? "").trim().slice(0, MAX_PRICE_REASON_LENGTH) || null;
  const issueIds = input.edits.flatMap((e) => (e.kind === "issue" ? [e.movementId] : []));
  const manualIds = input.edits.flatMap((e) => (e.kind === "manual" ? [e.requiredPartId] : []));
  const [movements, manualLines, inventoryLines] = await Promise.all([
    tx.offline_inventory_movements.findMany({
      where: { related_work_order_id: workOrderId, movement_type: "ISSUED", deleted_at: null },
      select: { id: true, part_id: true, manual_material_name: true, unit: true, quantity: true, unit_cost: true, unit_cost_source: true, movement_date: true, parts: { select: { part_name: true } } },
      orderBy: [{ movement_date: "asc" }, { created_at: "asc" }, { id: "asc" }],
    }),
    tx.workOrderRequiredPart.findMany({
      where: { work_order_id: workOrderId, entry_type: MANUAL_ENTRY_TYPE },
      select: { id: true, description: true, quantity_required: true, unit_of_measure: true, confirmed_unit_cost: true, estimated_unit_cost: true },
    }),
    tx.workOrderRequiredPart.findMany({
      where: { work_order_id: workOrderId, entry_type: { not: MANUAL_ENTRY_TYPE } },
      select: { id: true, part_id: true, description: true, unit_of_measure: true, estimated_unit_cost: true },
    }),
  ]);
  const movementById = new Map(movements.map((m) => [m.id, m]));
  const manualById = new Map(manualLines.map((m) => [m.id, m]));
  if (issueIds.some((id) => !movementById.has(id)) || manualIds.some((id) => !manualById.has(id))) {
    throw new AppError(PRICES_CHANGED_MESSAGE, { code: "CONFLICT" });
  }

  // Replacing a SAVED price with a different one needs a reason; filling a
  // missing price, or changing a Job Card / stock price that was never saved
  // on the issue, does not.
  const replaces = input.edits.some((e) => {
    const previous = e.kind === "issue" ? movementById.get(e.movementId)!.unit_cost : manualById.get(e.requiredPartId)!.confirmed_unit_cost;
    return isPriceReplacement(previous !== null ? Number(previous) : null, e.unitCost);
  });
  if (replaces && (!reason || reason.length < 3)) throw new AppError(PRICE_REASON_REQUIRED_MESSAGE, { code: "VALIDATION_ERROR" });

  const lineOf = (m: (typeof movements)[number]) =>
    inventoryLines.find((l) =>
      m.part_id
        ? l.part_id === m.part_id
        : l.part_id === null && l.description.toLowerCase() === (m.manual_material_name ?? "").toLowerCase() && l.unit_of_measure.toLowerCase() === m.unit.toLowerCase()
    );

  const now = new Date();
  const changes: MaterialPriceChange[] = [];
  async function setIssuePrice(m: (typeof movements)[number], unitCost: number, source: "manual" | "automatic", why: string | null, atClosure: boolean) {
    const quantity = Number(m.quantity);
    const description = m.parts?.part_name ?? m.manual_material_name ?? "Material";
    const updated = await tx.offline_inventory_movements.updateMany({
      where: { id: m.id, movement_type: "ISSUED", related_work_order_id: workOrderId, deleted_at: null },
      data: { unit_cost: unitCost, total_cost: issueTotalCost(quantity, unitCost), unit_cost_source: source, updated_at: now },
    });
    if (updated.count !== 1) throw new AppError(PRICES_CHANGED_MESSAGE, { code: "CONFLICT" });
    await tx.job_card_material_cost_changes.create({
      data: {
        work_order_id: workOrderId,
        required_part_id: lineOf(m)?.id ?? null,
        movement_id: m.id,
        change_kind: "issue",
        material_description: description,
        quantity,
        unit: m.unit,
        previous_unit_cost: m.unit_cost,
        previous_source: m.unit_cost_source,
        new_unit_cost: unitCost,
        reason: why,
        changed_by: context.userId,
        changed_at: now,
      },
    });
    changes.push({ kind: "issue", id: m.id, description, previous: m.unit_cost !== null ? Number(m.unit_cost) : null, next: unitCost, quantity, atClosure });
    // Later steps see the saved price.
    m.unit_cost = unitCost as unknown as typeof m.unit_cost;
    m.unit_cost_source = source;
  }
  async function setManualPrice(r: (typeof manualLines)[number], unitCost: number, why: string | null, atClosure: boolean) {
    const quantity = Number(r.quantity_required);
    const updated = await tx.workOrderRequiredPart.updateMany({
      where: { id: r.id, work_order_id: workOrderId, entry_type: MANUAL_ENTRY_TYPE },
      data: { confirmed_unit_cost: unitCost, cost_confirmed_by: context.userId, cost_confirmed_at: now, updated_at: now },
    });
    if (updated.count !== 1) throw new AppError(PRICES_CHANGED_MESSAGE, { code: "CONFLICT" });
    await tx.job_card_material_cost_changes.create({
      data: {
        work_order_id: workOrderId,
        required_part_id: r.id,
        movement_id: null,
        change_kind: "manual",
        material_description: r.description,
        quantity,
        unit: r.unit_of_measure,
        previous_unit_cost: r.confirmed_unit_cost,
        previous_source: r.confirmed_unit_cost !== null ? "confirmed" : r.estimated_unit_cost !== null ? "job_card_price" : null,
        new_unit_cost: unitCost,
        reason: why,
        changed_by: context.userId,
        changed_at: now,
      },
    });
    changes.push({ kind: "manual", id: r.id, description: r.description, previous: r.confirmed_unit_cost !== null ? Number(r.confirmed_unit_cost) : null, next: unitCost, quantity, atClosure });
    r.confirmed_unit_cost = unitCost as unknown as typeof r.confirmed_unit_cost;
  }

  // 1. The Manager's edits.
  for (const e of input.edits) {
    if (e.kind === "issue") {
      const m = movementById.get(e.movementId)!;
      const previous = m.unit_cost !== null ? Number(m.unit_cost) : null;
      // An unchanged price already saved on purpose is not a change.
      if (previous !== null && !isPriceReplacement(previous, e.unitCost) && m.unit_cost_source !== "automatic") continue;
      await setIssuePrice(m, e.unitCost, "manual", reason, input.confirmShown);
    } else {
      const r = manualById.get(e.requiredPartId)!;
      const previous = r.confirmed_unit_cost !== null ? Number(r.confirmed_unit_cost) : null;
      if (previous !== null && !isPriceReplacement(previous, e.unitCost)) continue;
      await setManualPrice(r, e.unitCost, reason, input.confirmShown);
    }
  }

  // 2. Closure approval: save the price shown on everything not saved yet.
  if (input.confirmShown) {
    const fulfillment = await getMaterialFulfillmentForWorkOrder(tx, workOrderId);
    const unitCostByKey =
      fulfillment.length > 0
        ? await getLastUnitCostsForIdentities(fulfillment.map((f) => ({ part_id: f.part_id, manual_material_name: f.part_id ? null : f.description, unit: f.unit })), tx)
        : new Map<string, number | null>();
    const issued: IssuedMovementPrice[] = movements.map((m) => ({
      id: m.id,
      part_id: m.part_id,
      manual_material_name: m.manual_material_name,
      unit: m.unit,
      quantity: Number(m.quantity),
      storedUnitCost: m.unit_cost !== null ? Number(m.unit_cost) : null,
      storedSource: m.unit_cost_source,
      movementDate: m.movement_date.toISOString().slice(0, 10),
    }));
    const manual: ManualRequirementCost[] = manualLines.map((r) => ({
      id: r.id,
      description: r.description,
      quantity: Number(r.quantity_required),
      unit: r.unit_of_measure,
      estimatedUnitCost: r.estimated_unit_cost !== null ? Number(r.estimated_unit_cost) : null,
      confirmedUnitCost: r.confirmed_unit_cost !== null ? Number(r.confirmed_unit_cost) : null,
    }));
    const jobCardPrices = new Map(inventoryLines.map((l) => [l.id, l.estimated_unit_cost !== null ? Number(l.estimated_unit_cost) : null]));
    const priced = priceJobCardMaterials(fulfillment, unitCostByKey, issued, manual, jobCardPrices);
    const done = new Set<string>();
    for (const line of priced.materialLineById.values()) {
      for (const issue of line.issues) {
        if (done.has(issue.movementId) || issue.unitCost === null) continue;
        done.add(issue.movementId);
        const m = movementById.get(issue.movementId)!;
        const stored = m.unit_cost !== null ? Number(m.unit_cost) : null;
        if (stored !== null && !isPriceReplacement(stored, issue.unitCost)) continue; // already saved at this price
        // Job Card price → saved as entered; a stock price stays "automatic".
        const source = issue.priceStatus === "stock_price" || issue.priceStatus === "last_stock_price" ? "automatic" : "manual";
        await setIssuePrice(m, issue.unitCost, source, CONFIRMED_AT_CLOSURE, true);
      }
    }
    for (const line of priced.manualLines) {
      const r = manualById.get(line.id)!;
      if (r.confirmed_unit_cost !== null || line.unitCost === null) continue;
      await setManualPrice(r, line.unitCost, CONFIRMED_AT_CLOSURE, true);
    }
  }
  return changes;
}

export async function writeMaterialPriceAudit(context: CurrentUserContext, workOrderId: string, workOrderNumber: string | null, reason: string | null, changes: MaterialPriceChange[]) {
  if (changes.length === 0) return;
  await writeAuditLog({
    actorId: context.userId,
    action: "work_order.material_costs_updated",
    entityType: "work_order",
    entityId: workOrderId,
    summary: `Material costs ${changes.every((c) => c.atClosure) ? "confirmed at closure" : "updated"} on ${workOrderNumber ?? "a Job Card"} (${changes.length} line${changes.length === 1 ? "" : "s"})`.slice(0, 500),
    metadata: { reason, changes },
  });
}

export type SaveMaterialPricesResult = { changed: number; fingerprint: string; workOrderNumber: string | null };

// Closure Review "Save Prices" (optional; approval saves too).
export async function saveJobCardMaterialPrices(
  context: CurrentUserContext,
  workOrderId: string,
  input: { edits: MaterialPriceEdit[]; reason: string | null; expectedFingerprint: string | null }
): Promise<SaveMaterialPricesResult> {
  if (!canEditJobCardMaterialCosts(context)) {
    // A Manager whose right was switched off (possibly after opening the
    // page) is told so; anyone else never had it.
    if (isManagerRole(context) && canViewCosts(context)) throw new PricePermissionChangedError();
    throw new AppError("Only the Maintenance Manager can change material costs.", { code: "FORBIDDEN" });
  }
  assertValidPriceEdits(input.edits);
  const visibilityFilter = getWorkOrderVisibilityFilter(context);

  const outcome = await withBackendTransaction(context.userId, async (tx) => {
    // Same lock as closure approval, Process Materials and every other Job
    // Card write: a price save and an approval are decided one at a time.
    await lockJobCardActivity(tx, workOrderId);
    const wo = await tx.work_orders.findFirst({
      where: { id: workOrderId, deleted_at: null, AND: [visibilityFilter] },
      select: { id: true, work_order_number: true, status: true },
    });
    if (!wo) throw new AppError("Job Card was not found.", { code: "NOT_FOUND" });
    if (wo.status === "Closed") {
      throw new AppError("This Job Card is closed. Its material costs can no longer be changed.", { code: "WORKFLOW_ERROR" });
    }
    await lockJobCardStockPrices(tx, workOrderId);
    if (!input.expectedFingerprint || input.expectedFingerprint !== (await getWorkTimeFingerprint(tx, workOrderId))) {
      throw new AppError(PRICES_CHANGED_MESSAGE, { code: "CONFLICT" });
    }
    if (!(await hasPriceRightNow(tx, context, "closure"))) throw new PricePermissionChangedError();
    const changes = await applyMaterialPricesInTx(tx, context, workOrderId, { edits: input.edits, reason: input.reason, confirmShown: false });
    return { workOrderNumber: wo.work_order_number, changes, fingerprint: await getWorkTimeFingerprint(tx, workOrderId) };
  });

  await writeMaterialPriceAudit(context, workOrderId, outcome.workOrderNumber, input.reason, outcome.changes);
  return { changed: outcome.changes.length, fingerprint: outcome.fingerprint, workOrderNumber: outcome.workOrderNumber };
}
