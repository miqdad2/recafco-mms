import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { canViewCosts } from "@/lib/security/permissions";
import { buildBalanceKey, getLastUnitCostsForIdentities } from "@/lib/store/offline-inventory-data";
import { getJobCardIndirectCostSetting } from "@/lib/work-orders/job-card-indirect-cost";
import { getMaterialFulfillmentForWorkOrders, type MaterialFulfillment } from "@/lib/work-orders/material-fulfillment";
import { combineJobCardCostColumns, type JobCardCostColumns } from "@/lib/reports/job-card-cost-columns";
import { getWorkOrderLaborSummariesBulk } from "@/lib/work-orders/work-session-totals";

// Job Card Print Cost Summary Unit.
//
// The Job Card print page's cost figures, built from the exact same sources
// and the exact same arithmetic as getClosureReviewDetailAction
// (app/actions/closure-requests.ts, Units 10G.72/10G.72B) so the two can
// never disagree: labor from getWorkOrderLaborSummariesBulk (stored
// calculated_amount per session), material unit cost from
// each issue's own stored price (since 20261223; earlier issues: the
// material's last known unit cost — see priceJobCardMaterials),
// Total Cost = Σ issued qty × price rounded to 3 decimals, Indirect Cost
// from the ONE Job-Card-wide app_settings value (never worker-level), and
// Grand Total = Direct Labor + Material + Indirect. That action itself is
// deliberately left untouched (it is Manager-role-gated and also builds
// attachments/signed URLs the print page has no use for).
//
// Returns null — running none of the cost queries — for a viewer without
// cost permission, so a cost figure can never reach the print page's JSX
// for them at all.

export type JobCardCostWorker = {
  workerAssignmentId: string;
  name: string;
  role: string;
  estimatedHours: number | null;
  actualHours: number;
  // Stored minutes behind actualHours (for an "h min" display; never recalculated).
  actualMinutes: number;
  hourlyRate: number;
  directLaborCost: number;
  assignmentStatus: string;
  sessionStatus: string;
};

export type JobCardCostMaterialLine = {
  unitCost: number | null;
  totalCost: number | null;
  isUnpriced: boolean;
  status: "Fully Issued" | "Partially Issued" | "Not Issued";
};

export type JobCardCostSummary = {
  workers: JobCardCostWorker[];
  totalActualHours: number;
  totalActualMinutes: number;
  directLaborCostTotal: number;
  // Keyed by MaterialFulfillment.id (the work_order_required_parts row).
  materialLineById: Map<string, JobCardCostMaterialLine>;
  materialCostTotal: number;
  hasUnpricedMaterial: boolean;
  jobCardIndirectCost: number;
  grandTotalJobCost: number;
};

const round3 = (v: number) => Math.round(v * 1000) / 1000;

const materialKeyOf = (f: MaterialFulfillment) => ({ part_id: f.part_id, manual_material_name: f.part_id ? null : f.description, unit: f.unit });

// One non-deleted ISSUED movement linked to a Job Card, with the price it was
// issued at (unit_cost stored on the movement since 20261223 — typed or
// automatic; null = unknown at issue, or an issue from before that release).
export type IssuedMovementPrice = {
  part_id: string | null;
  manual_material_name: string | null;
  unit: string;
  quantity: number;
  storedUnitCost: number | null;
};

// Every non-deleted ISSUED movement for these Job Cards — one query.
export async function getIssuedMovementsForWorkOrders(workOrderIds: string[]): Promise<Map<string, IssuedMovementPrice[]>> {
  const result = new Map<string, IssuedMovementPrice[]>();
  if (workOrderIds.length === 0) return result;
  const rows = await prisma.offline_inventory_movements.findMany({
    where: { movement_type: "ISSUED", related_work_order_id: { in: workOrderIds }, deleted_at: null },
    select: { related_work_order_id: true, part_id: true, manual_material_name: true, unit: true, quantity: true, unit_cost: true },
  });
  for (const r of rows) {
    const list = result.get(r.related_work_order_id!) ?? [];
    list.push({
      part_id: r.part_id,
      manual_material_name: r.manual_material_name,
      unit: r.unit,
      quantity: Number(r.quantity),
      storedUnitCost: r.unit_cost !== null ? Number(r.unit_cost) : null,
    });
    result.set(r.related_work_order_id!, list);
  }
  return result;
}

// Same identity match as the material fulfillment's issued quantity
// (material-fulfillment.ts identityFilterFor): part_id, or for a manual
// material the case-insensitive name + unit.
function movementMatchesLine(m: IssuedMovementPrice, f: MaterialFulfillment): boolean {
  if (f.part_id) return m.part_id === f.part_id;
  return m.part_id === null && (m.manual_material_name ?? "").toLowerCase() === f.description.toLowerCase() && m.unit.toLowerCase() === f.unit.toLowerCase();
}

// The one material pricing rule (print, Closure Review, and every report
// through getJobCardCostTotalsBulk). Each issue is priced at the price it was
// issued at — stored on the movement (typed or automatic) — so a later
// receipt price never changes it. An issue from before that price was stored
// (storedUnitCost null) keeps the previous rule: the material's last known
// unit cost. Line total = Σ quantity × price, 3 decimals. Quantity with no
// price at all is left out of the total and flags the line (never 0).
export function priceJobCardMaterials(
  fulfillment: MaterialFulfillment[],
  unitCostByKey: Map<string, number | null>,
  issuedMovements: IssuedMovementPrice[]
) {
  const materialLineById = new Map<string, JobCardCostMaterialLine>();
  let materialCostSum = 0;
  let hasUnpricedMaterial = false;
  let issuedLines = 0;
  let unpricedIssuedLines = 0;
  for (const f of fulfillment) {
    const lastCost = unitCostByKey.get(buildBalanceKey(materialKeyOf(f))) ?? null;
    let unitCost: number | null;
    let totalCost: number | null;
    let isUnpriced: boolean;
    if (f.issued_qty > 1e-9) {
      issuedLines += 1;
      let pricedQty = 0;
      let pricedValue = 0;
      let unpricedQty = 0;
      const prices = new Set<number>();
      for (const m of issuedMovements) {
        if (!movementMatchesLine(m, f)) continue;
        const price = m.storedUnitCost ?? lastCost;
        if (price === null) {
          unpricedQty += m.quantity;
          continue;
        }
        pricedQty += m.quantity;
        pricedValue += m.quantity * price;
        prices.add(price);
      }
      totalCost = pricedQty > 1e-9 ? round3(pricedValue) : null;
      // One price → that price; several (issued at different prices) → the
      // quantity-weighted average, so qty × unit cost still reads correctly.
      unitCost = pricedQty > 1e-9 ? (prices.size === 1 ? [...prices][0] : round3(pricedValue / pricedQty)) : null;
      isUnpriced = unpricedQty > 1e-9 || pricedQty <= 1e-9;
      if (isUnpriced) unpricedIssuedLines += 1;
    } else {
      // Nothing issued yet: shows the material's last known cost, total 0.
      unitCost = lastCost;
      totalCost = lastCost !== null ? 0 : null;
      isUnpriced = lastCost === null;
    }
    if (totalCost !== null) materialCostSum += totalCost;
    if (isUnpriced) hasUnpricedMaterial = true;
    materialLineById.set(f.id, {
      unitCost,
      totalCost,
      isUnpriced,
      status: f.remaining_qty <= 1e-9 ? "Fully Issued" : f.issued_qty > 1e-9 ? "Partially Issued" : "Not Issued",
    });
  }
  return { materialLineById, materialCostTotal: round3(materialCostSum), hasUnpricedMaterial, issuedLines, unpricedIssuedLines };
}

// Report / list cost totals for many Job Cards at once — the same sources and
// arithmetic as getJobCardCostSummary (print) and Closure Review, in a fixed
// number of queries whatever the number of Job Cards (no per-row queries):
// one bulk labor summary, one bulk material fulfillment, one last-unit-cost
// read for every issued material, one indirect cost setting. Combined by
// combineJobCardCostColumns (old labor / material lines kept apart). The
// caller is responsible for cost permission (canViewCosts) before showing it.
export async function getJobCardCostTotalsBulk(
  rows: Array<{ id: string; total_labor_cost: unknown; total_material_cost: unknown }>
): Promise<Map<string, JobCardCostColumns>> {
  const result = new Map<string, JobCardCostColumns>();
  if (rows.length === 0) return result;
  const ids = rows.map((r) => r.id);
  const [laborMap, fulfillmentMap, indirectCostSetting, issuedByWorkOrder] = await Promise.all([
    getWorkOrderLaborSummariesBulk(prisma, ids),
    getMaterialFulfillmentForWorkOrders(prisma, ids),
    getJobCardIndirectCostSetting(),
    getIssuedMovementsForWorkOrders(ids),
  ]);
  const identities = new Map<string, { part_id: string | null; manual_material_name: string | null; unit: string }>();
  for (const lines of fulfillmentMap.values()) for (const f of lines) identities.set(buildBalanceKey(materialKeyOf(f)), materialKeyOf(f));
  const unitCostByKey = identities.size > 0 ? await getLastUnitCostsForIdentities([...identities.values()]) : new Map<string, number | null>();

  for (const r of rows) {
    const labor = laborMap.get(r.id);
    const priced = priceJobCardMaterials(fulfillmentMap.get(r.id) ?? [], unitCostByKey, issuedByWorkOrder.get(r.id) ?? []);
    result.set(
      r.id,
      combineJobCardCostColumns({
        workerLaborHours: labor?.total_hours ?? 0,
        workerLaborCost: labor?.total_amount ?? 0,
        legacyLaborLinesCost: Number(r.total_labor_cost ?? 0),
        inventoryMaterialCost: priced.materialCostTotal,
        issuedMaterialLines: priced.issuedLines,
        unpricedMaterialLines: priced.unpricedIssuedLines,
        materialCost: Number(r.total_material_cost ?? 0),
        indirectCost: indirectCostSetting.amount,
      })
    );
  }
  return result;
}

export async function getJobCardCostSummary(
  context: CurrentUserContext,
  workOrderId: string,
  fulfillment: MaterialFulfillment[]
): Promise<JobCardCostSummary | null> {
  if (!canViewCosts(context)) return null;

  const [laborMap, indirectCostSetting, unitCostByKey, issuedByWorkOrder] = await Promise.all([
    getWorkOrderLaborSummariesBulk(prisma, [workOrderId]),
    getJobCardIndirectCostSetting(),
    fulfillment.length > 0
      ? getLastUnitCostsForIdentities(
          fulfillment.map((f) => ({ part_id: f.part_id, manual_material_name: f.part_id ? null : f.description, unit: f.unit }))
        )
      : Promise.resolve(new Map<string, number | null>()),
    fulfillment.length > 0 ? getIssuedMovementsForWorkOrders([workOrderId]) : Promise.resolve(new Map<string, IssuedMovementPrice[]>()),
  ]);
  const laborSummary = laborMap.get(workOrderId);

  const { materialLineById, materialCostTotal, hasUnpricedMaterial } = priceJobCardMaterials(
    fulfillment,
    unitCostByKey,
    issuedByWorkOrder.get(workOrderId) ?? []
  );

  const directLaborCostTotal = laborSummary?.total_amount ?? 0;
  const jobCardIndirectCost = indirectCostSetting.amount;

  return {
    workers: (laborSummary?.workers ?? []).map((w) => ({
      workerAssignmentId: w.worker_assignment_id,
      name: w.worker_name,
      role: w.worker_role,
      estimatedHours: w.estimated_hours,
      actualHours: w.total_hours,
      actualMinutes: w.total_minutes,
      hourlyRate: w.hourly_rate_snapshot,
      directLaborCost: w.total_amount,
      assignmentStatus: w.assignment_status,
      sessionStatus: w.status,
    })),
    // The Job Card total from total minutes (getWorkOrderLaborSummariesBulk),
    // the same figure as "Actual Worker Hours" and Closure Review's footer —
    // never a sum of per-worker values already rounded to 2 decimals, which
    // can drift (3 × 20 min = 0.99 h instead of 1.00 h).
    totalActualHours: laborSummary?.total_hours ?? 0,
    totalActualMinutes: laborSummary?.total_minutes ?? 0,
    directLaborCostTotal,
    materialLineById,
    materialCostTotal,
    hasUnpricedMaterial,
    jobCardIndirectCost,
    grandTotalJobCost: round3(directLaborCostTotal + materialCostTotal + jobCardIndirectCost),
  };
}
