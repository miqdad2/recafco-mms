import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { prisma } from "@/lib/db/prisma";
import { canViewCosts } from "@/lib/security/permissions";
import { buildBalanceKey, getLastUnitCostsForIdentities, getPricedStockHistoryForIdentities } from "@/lib/store/offline-inventory-data";
import { stockPricesAsOf } from "@/lib/work-orders/closed-card-stock-price";
import { getJobCardIndirectCostSetting } from "@/lib/work-orders/job-card-indirect-cost";
import { getMaterialFulfillmentForWorkOrders, type MaterialFulfillment } from "@/lib/work-orders/material-fulfillment";
import { combineJobCardCostColumns, type JobCardCostColumns } from "@/lib/reports/job-card-cost-columns";
import { getWorkOrderLaborSummariesBulk, type DailyActivityLaborSummary } from "@/lib/work-orders/work-session-totals";
import { MANUAL_ENTRY_TYPE } from "@/lib/work-orders/manual-requirements";
import {
  combinePriceStatuses,
  isExplicitIssuePrice,
  materialLineTotal,
  resolveIssuePrice,
  resolveManualLinePrice,
  type MaterialPriceStatus,
} from "@/lib/work-orders/material-cost-rules";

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
// One issue (ISSUED movement) of a Required Materials line, priced.
export type PricedIssue = {
  movementId: string;
  issuedOn: string; // YYYY-MM-DD
  quantity: number;
  // The price saved on the movement (null = none saved) and whether it was
  // saved on purpose (typed / Manager) rather than taken from stock.
  storedUnitCost: number | null;
  explicit: boolean;
  // The price used (material-cost-rules.ts resolveIssuePrice).
  unitCost: number | null;
  totalCost: number | null;
  priceStatus: MaterialPriceStatus;
};

export type JobCardCostMaterialLine = {
  unitCost: number | null;
  totalCost: number | null;
  isUnpriced: boolean;
  status: "Fully Issued" | "Partially Issued" | "Not Issued";
  priceStatus: MaterialPriceStatus;
  issues: PricedIssue[];
  // The Job Card price Data Entry typed for this line (null = not entered).
  jobCardPrice: number | null;
};

// A manual material / outside service line (never issued from stock): its
// actual cost is the Manager-confirmed unit cost × quantity.
export type ManualRequirementCost = {
  id: string;
  description: string;
  quantity: number;
  unit: string;
  estimatedUnitCost: number | null;
  confirmedUnitCost: number | null;
};

export type PricedManualLine = ManualRequirementCost & {
  // The price used: confirmed, else the Job Card price (resolveManualLinePrice).
  unitCost: number | null;
  totalCost: number | null;
  priceStatus: MaterialPriceStatus;
};

export type JobCardCostSummary = {
  workers: JobCardCostWorker[];
  totalActualHours: number;
  totalActualMinutes: number;
  directLaborCostTotal: number;
  // Keyed by MaterialFulfillment.id (the work_order_required_parts row).
  materialLineById: Map<string, JobCardCostMaterialLine>;
  manualLines: PricedManualLine[];
  materialCostTotal: number;
  hasUnpricedMaterial: boolean;
  jobCardIndirectCost: number;
  grandTotalJobCost: number;
};

const round3 = (v: number) => Math.round(v * 1000) / 1000;

const materialKeyOf = (f: MaterialFulfillment) => ({ part_id: f.part_id, manual_material_name: f.part_id ? null : f.description, unit: f.unit });

// One non-deleted ISSUED movement linked to a Job Card, with the price it was
// issued at (unit_cost stored on the movement since 20261223 — typed or
// automatic, or corrected by the Manager in Closure Review; null = unknown at
// issue, or an issue from before that release).
export type IssuedMovementPrice = {
  id: string;
  part_id: string | null;
  manual_material_name: string | null;
  unit: string;
  quantity: number;
  storedUnitCost: number | null;
  storedSource: string | null;
  movementDate: string;
};

// Every non-deleted ISSUED movement for these Job Cards — one query.
export async function getIssuedMovementsForWorkOrders(workOrderIds: string[], db: typeof prisma | BackendTransaction = prisma): Promise<Map<string, IssuedMovementPrice[]>> {
  const result = new Map<string, IssuedMovementPrice[]>();
  if (workOrderIds.length === 0) return result;
  const rows = await db.offline_inventory_movements.findMany({
    where: { movement_type: "ISSUED", related_work_order_id: { in: workOrderIds }, deleted_at: null },
    select: {
      id: true,
      related_work_order_id: true,
      part_id: true,
      manual_material_name: true,
      unit: true,
      quantity: true,
      unit_cost: true,
      unit_cost_source: true,
      movement_date: true,
    },
    orderBy: [{ movement_date: "asc" }, { created_at: "asc" }, { id: "asc" }],
  });
  for (const r of rows) {
    const list = result.get(r.related_work_order_id!) ?? [];
    list.push({
      id: r.id,
      part_id: r.part_id,
      manual_material_name: r.manual_material_name,
      unit: r.unit,
      quantity: Number(r.quantity),
      storedUnitCost: r.unit_cost !== null ? Number(r.unit_cost) : null,
      storedSource: r.unit_cost_source,
      movementDate: r.movement_date.toISOString().slice(0, 10),
    });
    result.set(r.related_work_order_id!, list);
  }
  return result;
}

// Manual materials / outside services of these Job Cards — one query.
export async function getManualRequirementCostsForWorkOrders(workOrderIds: string[]): Promise<Map<string, ManualRequirementCost[]>> {
  const result = new Map<string, ManualRequirementCost[]>();
  if (workOrderIds.length === 0) return result;
  const rows = await prisma.workOrderRequiredPart.findMany({
    where: { work_order_id: { in: workOrderIds }, entry_type: MANUAL_ENTRY_TYPE },
    select: { id: true, work_order_id: true, description: true, quantity_required: true, unit_of_measure: true, estimated_unit_cost: true, confirmed_unit_cost: true },
    orderBy: [{ created_at: "asc" }, { id: "asc" }],
  });
  for (const r of rows) {
    const list = result.get(r.work_order_id) ?? [];
    list.push({
      id: r.id,
      description: r.description,
      quantity: Number(r.quantity_required),
      unit: r.unit_of_measure,
      estimatedUnitCost: r.estimated_unit_cost !== null ? Number(r.estimated_unit_cost) : null,
      confirmedUnitCost: r.confirmed_unit_cost !== null ? Number(r.confirmed_unit_cost) : null,
    });
    result.set(r.work_order_id, list);
  }
  return result;
}

// The Job Card price (Data Entry) of every Required Materials line of these
// Job Cards, keyed by line id — one query.
export async function getJobCardPricesForWorkOrders(workOrderIds: string[], db: typeof prisma | BackendTransaction = prisma): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  if (workOrderIds.length === 0) return result;
  const rows = await db.workOrderRequiredPart.findMany({
    where: { work_order_id: { in: workOrderIds }, estimated_unit_cost: { not: null } },
    select: { id: true, estimated_unit_cost: true },
  });
  for (const r of rows) result.set(r.id, r.estimated_unit_cost !== null ? Number(r.estimated_unit_cost) : null);
  return result;
}

// Same identity match as the material fulfillment's issued quantity
// (material-fulfillment.ts identityFilterFor): part_id, or for a manual
// material the case-insensitive name + unit.
function movementMatchesLine(m: IssuedMovementPrice, f: MaterialFulfillment): boolean {
  if (f.part_id) return m.part_id === f.part_id;
  return m.part_id === null && (m.manual_material_name ?? "").toLowerCase() === f.description.toLowerCase() && m.unit.toLowerCase() === f.unit.toLowerCase();
}

// The one material pricing rule (print, Closure Review, closure approval and
// every report through getJobCardCostTotalsBulk). Each issue is priced by
// material-cost-rules.ts resolveIssuePrice: a price saved on purpose on the
// issue, else the line's Job Card price (Data Entry), else the inventory
// price (saved at issue, else the latest stock price). Line total =
// Σ issued quantity × price, 3 decimals. Quantity with no price at all is
// left out of the total and flags the line (never 0). A manual material /
// outside service is quantity × (confirmed cost, else its Job Card price).
export function priceJobCardMaterials(
  fulfillment: MaterialFulfillment[],
  unitCostByKey: Map<string, number | null>,
  issuedMovements: IssuedMovementPrice[],
  manualRequirements: ManualRequirementCost[] = [],
  jobCardPriceByLineId: Map<string, number | null> = new Map()
) {
  const materialLineById = new Map<string, JobCardCostMaterialLine>();
  let materialCostSum = 0;
  let hasUnpricedMaterial = false;
  let issuedLines = 0;
  let unpricedIssuedLines = 0;
  for (const f of fulfillment) {
    const lastCost = unitCostByKey.get(buildBalanceKey(materialKeyOf(f))) ?? null;
    const jobCardPrice = jobCardPriceByLineId.get(f.id) ?? null;
    let unitCost: number | null;
    let totalCost: number | null;
    let isUnpriced: boolean;
    let priceStatus: MaterialPriceStatus;
    const issues: PricedIssue[] = [];
    if (f.issued_qty > 1e-9) {
      issuedLines += 1;
      let pricedQty = 0;
      let pricedValue = 0;
      let unpricedQty = 0;
      const prices = new Set<number>();
      for (const m of issuedMovements) {
        if (!movementMatchesLine(m, f)) continue;
        const resolved = resolveIssuePrice({ storedUnitCost: m.storedUnitCost, storedSource: m.storedSource, jobCardPrice, lastStockPrice: lastCost });
        const price = resolved.unitCost;
        issues.push({
          movementId: m.id,
          issuedOn: m.movementDate,
          quantity: m.quantity,
          storedUnitCost: m.storedUnitCost,
          explicit: isExplicitIssuePrice(m.storedUnitCost, m.storedSource),
          unitCost: price,
          totalCost: price !== null ? round3(m.quantity * price) : null,
          priceStatus: resolved.status,
        });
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
      priceStatus = issues.length > 0 ? combinePriceStatuses(issues.map((i) => i.priceStatus)) : "missing";
    } else {
      // Nothing issued yet: shows the price it would have, total 0.
      unitCost = jobCardPrice ?? lastCost;
      totalCost = unitCost !== null ? 0 : null;
      isUnpriced = unitCost === null;
      priceStatus = "not_issued";
    }
    if (totalCost !== null) materialCostSum += totalCost;
    if (isUnpriced) hasUnpricedMaterial = true;
    materialLineById.set(f.id, {
      unitCost,
      totalCost,
      isUnpriced,
      status: f.remaining_qty <= 1e-9 ? "Fully Issued" : f.issued_qty > 1e-9 ? "Partially Issued" : "Not Issued",
      priceStatus,
      issues,
      jobCardPrice,
    });
  }

  let confirmedManualLines = 0;
  let unpricedManualLines = 0;
  const manualLines: PricedManualLine[] = manualRequirements.map((r) => {
    const resolved = resolveManualLinePrice(r.confirmedUnitCost, r.estimatedUnitCost);
    const totalCost = materialLineTotal(r.quantity, resolved.unitCost);
    if (totalCost !== null) {
      materialCostSum += totalCost;
      confirmedManualLines += 1;
    } else {
      unpricedManualLines += 1;
      hasUnpricedMaterial = true;
    }
    return { ...r, unitCost: resolved.unitCost, totalCost, priceStatus: resolved.status };
  });

  return {
    materialLineById,
    manualLines,
    materialCostTotal: round3(materialCostSum),
    hasUnpricedMaterial,
    issuedLines,
    unpricedIssuedLines,
    confirmedManualLines,
    unpricedManualLines,
  };
}

type MaterialIdentity = { part_id: string | null; manual_material_name: string | null; unit: string };

/**
 * The stock price map each Job Card is priced with (the "latest stock price"
 * step of resolveIssuePrice): an open Job Card uses the current stock price; a
 * CLOSED one uses the stock price as of its closure approval (latest approvals
 * row with status 'Closed'), so later receipts never change it
 * (lib/work-orders/closed-card-stock-price.ts). A closed Job Card with no
 * closure record has no reliable closure time: its stock fallback is unknown.
 * Fixed number of queries whatever the number of Job Cards.
 */
export async function getStockPriceMapsForWorkOrders(identitiesByWorkOrder: Map<string, MaterialIdentity[]>, db: typeof prisma | BackendTransaction = prisma): Promise<Map<string, Map<string, number | null>>> {
  const result = new Map<string, Map<string, number | null>>();
  const ids = [...identitiesByWorkOrder.keys()].filter((id) => (identitiesByWorkOrder.get(id) ?? []).length > 0);
  if (ids.length === 0) return result;
  const closed = await db.work_orders.findMany({
    where: { id: { in: ids }, status: "Closed" },
    select: { id: true, approvals: { where: { status: "Closed" }, orderBy: { decided_at: "desc" }, take: 1, select: { decided_at: true } } },
  });
  const closedAt = new Map(closed.map((w) => [w.id, w.approvals[0]?.decided_at ?? null]));
  const all = new Map<string, MaterialIdentity>();
  const closedIdentities = new Map<string, MaterialIdentity>();
  for (const id of ids) {
    for (const m of identitiesByWorkOrder.get(id)!) {
      all.set(buildBalanceKey(m), m);
      if (closedAt.has(id)) closedIdentities.set(buildBalanceKey(m), m);
    }
  }
  const openIds = ids.filter((id) => !closedAt.has(id));
  const latest = openIds.length > 0 ? await getLastUnitCostsForIdentities([...all.values()], db) : new Map<string, number | null>();
  const cutoffs = [...closedAt.values()].filter((d): d is Date => d !== null);
  const history =
    cutoffs.length > 0
      ? await getPricedStockHistoryForIdentities(
          [...closedIdentities.values()],
          new Date(Math.min(...cutoffs.map((d) => d.getTime()))),
          new Date(Math.max(...cutoffs.map((d) => d.getTime()))),
          db
        )
      : [];
  for (const id of ids) {
    const keys = identitiesByWorkOrder.get(id)!.map((m) => buildBalanceKey(m));
    if (!closedAt.has(id)) {
      result.set(id, new Map(keys.map((k) => [k, latest.get(k) ?? null])));
      continue;
    }
    const cutoff = closedAt.get(id) ?? null;
    result.set(id, cutoff ? stockPricesAsOf(history, keys, cutoff) : new Map(keys.map((k) => [k, null])));
  }
  return result;
}

// Report / list cost totals for many Job Cards at once — the same sources and
// arithmetic as getJobCardCostSummary (print) and Closure Review, in a fixed
// number of queries whatever the number of Job Cards (no per-row queries):
// one bulk labor summary, one bulk material fulfillment, one last-unit-cost
// read for every issued material, one manual-lines read, one indirect cost
// setting. Combined by combineJobCardCostColumns (old labor / material lines
// kept apart). The caller is responsible for cost permission (canViewCosts)
// before showing it.
export async function getJobCardCostTotalsBulk(rows: JobCardCostRow[]): Promise<Map<string, JobCardCostColumns>> {
  const pricing = await getJobCardPricingBulk(rows);
  return new Map([...pricing].map(([id, p]) => [id, p.columns]));
}

type JobCardCostRow = { id: string; total_labor_cost: unknown; total_material_cost: unknown };

export type JobCardPricing = {
  columns: JobCardCostColumns;
  labour: DailyActivityLaborSummary | undefined;
  priced: ReturnType<typeof priceJobCardMaterials>;
  /** Every issue to the Job Card, including materials that are not on its list. */
  issued: IssuedMovementPrice[];
};

/** The same totals with what they were built from (Asset Repair History checks). */
export async function getJobCardPricingBulk(rows: JobCardCostRow[]): Promise<Map<string, JobCardPricing>> {
  const result = new Map<string, JobCardPricing>();
  if (rows.length === 0) return result;
  const ids = rows.map((r) => r.id);
  const [laborMap, fulfillmentMap, indirectCostSetting, issuedByWorkOrder, manualByWorkOrder, jobCardPrices] = await Promise.all([
    getWorkOrderLaborSummariesBulk(prisma, ids),
    getMaterialFulfillmentForWorkOrders(prisma, ids),
    getJobCardIndirectCostSetting(),
    getIssuedMovementsForWorkOrders(ids),
    getManualRequirementCostsForWorkOrders(ids),
    getJobCardPricesForWorkOrders(ids),
  ]);
  // Open Job Cards: current stock price; closed ones: as of closure approval.
  const unitCostByWorkOrder = await getStockPriceMapsForWorkOrders(
    new Map(ids.map((id) => [id, (fulfillmentMap.get(id) ?? []).map((f) => materialKeyOf(f))]))
  );

  for (const r of rows) {
    const labor = laborMap.get(r.id);
    const issued = issuedByWorkOrder.get(r.id) ?? [];
    const priced = priceJobCardMaterials(
      fulfillmentMap.get(r.id) ?? [],
      unitCostByWorkOrder.get(r.id) ?? new Map<string, number | null>(),
      issued,
      manualByWorkOrder.get(r.id) ?? [],
      jobCardPrices
    );
    result.set(r.id, {
      labour: labor,
      priced,
      issued,
      columns: combineJobCardCostColumns({
        workerLaborHours: labor?.total_hours ?? 0,
        workerLaborCost: labor?.total_amount ?? 0,
        legacyLaborLinesCost: Number(r.total_labor_cost ?? 0),
        inventoryMaterialCost: priced.materialCostTotal,
        issuedMaterialLines: priced.issuedLines + priced.confirmedManualLines,
        unpricedMaterialLines: priced.unpricedIssuedLines + priced.unpricedManualLines,
        materialCost: Number(r.total_material_cost ?? 0),
        indirectCost: indirectCostSetting.amount,
      }),
    });
  }
  return result;
}

export async function getJobCardCostSummary(
  context: CurrentUserContext,
  workOrderId: string,
  fulfillment: MaterialFulfillment[]
): Promise<JobCardCostSummary | null> {
  if (!canViewCosts(context)) return null;

  const [laborMap, indirectCostSetting, unitCostByKey, issuedByWorkOrder, manualByWorkOrder, jobCardPrices] = await Promise.all([
    getWorkOrderLaborSummariesBulk(prisma, [workOrderId]),
    getJobCardIndirectCostSetting(),
    getStockPriceMapsForWorkOrders(
      new Map([[workOrderId, fulfillment.map((f) => ({ part_id: f.part_id, manual_material_name: f.part_id ? null : f.description, unit: f.unit }))]])
    ).then((m) => m.get(workOrderId) ?? new Map<string, number | null>()),
    fulfillment.length > 0 ? getIssuedMovementsForWorkOrders([workOrderId]) : Promise.resolve(new Map<string, IssuedMovementPrice[]>()),
    getManualRequirementCostsForWorkOrders([workOrderId]),
    getJobCardPricesForWorkOrders([workOrderId]),
  ]);
  const laborSummary = laborMap.get(workOrderId);

  const { materialLineById, manualLines, materialCostTotal, hasUnpricedMaterial } = priceJobCardMaterials(
    fulfillment,
    unitCostByKey,
    issuedByWorkOrder.get(workOrderId) ?? [],
    manualByWorkOrder.get(workOrderId) ?? [],
    jobCardPrices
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
    manualLines,
    materialCostTotal,
    hasUnpricedMaterial,
    jobCardIndirectCost,
    grandTotalJobCost: round3(directLaborCostTotal + materialCostTotal + jobCardIndirectCost),
  };
}
