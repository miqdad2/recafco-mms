import "server-only";

import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import type { prisma } from "@/lib/db/prisma";
import { buildBalanceKey, getLastUnitCostsForIdentities, getPricedStockHistoryForIdentities } from "@/lib/store/offline-inventory-data";
import { correctedAutomaticPrice } from "@/lib/work-orders/closed-card-stock-price";

type DbClient = typeof prisma | BackendTransaction;

// Issues of one OPEN Job Card whose cost comes from stock, not from a person:
// a price saved automatically at issue, or none saved at all. A line with a Job
// Card price, and an issue priced by hand or by the Manager, are left out —
// they do not depend on the stock cost.

async function loadStockPricedIssues(db: DbClient, workOrderId: string) {
  const issues = await db.offline_inventory_movements.findMany({
    where: { related_work_order_id: workOrderId, movement_type: "ISSUED", deleted_at: null, OR: [{ unit_cost: null }, { unit_cost_source: "automatic" }] },
    select: { id: true, part_id: true, manual_material_name: true, unit: true, unit_cost: true, created_at: true },
    orderBy: { id: "asc" },
  });
  if (issues.length === 0) return [];
  const lines = await db.workOrderRequiredPart.findMany({
    where: { work_order_id: workOrderId, entry_type: "inventory" },
    select: { part_id: true, description: true, unit_of_measure: true, estimated_unit_cost: true },
  });
  const usesStockCost = new Set(
    lines.filter((l) => l.estimated_unit_cost === null).map((l) => buildBalanceKey({ part_id: l.part_id, manual_material_name: l.part_id ? null : l.description, unit: l.unit_of_measure }))
  );
  return issues.map((i) => ({ ...i, key: buildBalanceKey(i) })).filter((i) => usesStockCost.has(i.key));
}

/**
 * Automatically saved issue prices whose source receipt was corrected since:
 * issue id → the corrected cost. The saved price itself is never changed here;
 * the Manager keeps it or uses the corrected cost in Closure Review.
 */
export async function getCorrectedAutomaticPrices(db: DbClient, workOrderId: string): Promise<Map<string, number>> {
  return correctedPricesOf(db, (await loadStockPricedIssues(db, workOrderId)).filter((i) => i.unit_cost !== null));
}

async function correctedPricesOf(db: DbClient, issues: Awaited<ReturnType<typeof loadStockPricedIssues>>): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (issues.length === 0) return result;
  // A price saved automatically at an earlier closure was taken then, not at issue.
  const saves = await db.job_card_material_cost_changes.groupBy({ by: ["movement_id"], where: { movement_id: { in: issues.map((i) => i.id) } }, _max: { changed_at: true } });
  const savedAt = new Map(saves.map((s) => [s.movement_id, s._max.changed_at]));
  const times = issues.map((i) => (savedAt.get(i.id) ?? i.created_at).getTime());
  const history = await getPricedStockHistoryForIdentities(issues, new Date(Math.min(...times)), new Date(Math.max(...times)), db);
  issues.forEach((i, n) => {
    const corrected = correctedAutomaticPrice(history, i.key, new Date(times[n]), Number(i.unit_cost));
    if (corrected !== null) result.set(i.id, corrected);
  });
  return result;
}

/** What Closure Review shows from stock for these issues (part of the review fingerprint). */
export async function getUnsavedStockPrices(db: DbClient, workOrderId: string): Promise<Array<{ movementId: string; price: number | null }>> {
  const issues = await loadStockPricedIssues(db, workOrderId);
  if (issues.length === 0) return [];
  const [latest, corrected] = await Promise.all([
    getLastUnitCostsForIdentities(issues.filter((i) => i.unit_cost === null), db),
    correctedPricesOf(db, issues.filter((i) => i.unit_cost !== null)),
  ]);
  return issues.flatMap((i) => (i.unit_cost === null ? [{ movementId: i.id, price: latest.get(i.key) ?? null }] : corrected.has(i.id) ? [{ movementId: i.id, price: corrected.get(i.id)! }] : []));
}
