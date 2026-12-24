// Job Card cost columns for reports and lists (Cost Reports, its Excel
// export, the Work Orders export, Finance Reports, the Job Cards list cost
// column and High Cost filter, the asset history print) — one rule,
// client-safe, no database. The figures it combines come from the same
// sources as the Job Card print / Closure Review "Final Job Card Cost"
// (getJobCardCostTotalsBulk in lib/work-orders/job-card-cost-summary.ts).
//
// Labor — two separate sources, kept apart:
// 1. Worker time labor (authoritative): the sum of every non-cancelled work
//    period's stored calculated_amount on the on-team assignments (Supervisor,
//    Technicians, Helpers / Labor) at the rate frozen on the assignment, after
//    Manager adjustments and approved corrections (which rewrite the period
//    itself — never counted twice).
// 2. Old labor lines — work_orders.total_labor_cost: hours × rate rows typed
//    on the former Job Card form (work_order_labor).
//
// Material — two separate sources, kept apart:
// 1. Inventory-issued materials (authoritative): every non-deleted ISSUED
//    movement linked to the Job Card for one of its Required Materials lines,
//    priced exactly like the print / Closure Review (issued qty × the
//    material's last known unit cost, 3 decimals per line). Lines with no
//    known cost are left out and counted in unpricedMaterialLines.
// 2. Old material lines — work_orders.total_material_cost: qty × unit price
//    rows typed on the former Job Card form (work_order_materials). The
//    current "Record Material Used" log saves 0.000 prices, so it adds 0.
//
// An old source is added only when the Job Card has nothing in the matching
// current source. When BOTH are present we cannot tell whether they describe
// the same labor / material, so the old amount is shown in its own column,
// NOT added, and the row is flagged for review.
//
// Indirect cost is the one Job-Card-wide setting (app_settings), the same
// value the print and Closure Review add once per Job Card.
//
// Total Job Card Cost = Total Direct Labor + Total Material + Indirect — the
// print's "Grand Total Job Cost" for every Job Card without old lines.

export type JobCardCostColumns = {
  workerLaborHours: number;
  workerLaborCost: number;
  legacyLaborLinesCost: number;
  /** Total Direct Labor: worker time + old lines, or worker time only when both exist. */
  laborCost: number;
  inventoryMaterialCost: number;
  legacyMaterialLinesCost: number;
  /** Total Material: inventory issued + old lines, or inventory only when both exist. */
  materialCost: number;
  indirectCost: number;
  totalCost: number;
  /** Both labor sources present: the old labor lines are shown but not added. */
  laborNeedsReview: boolean;
  /** Both material sources present: the old material lines are shown but not added. */
  materialNeedsReview: boolean;
  /** Material lines (issued, or manual / outside service not confirmed) with no known cost (left out of the material total). */
  unpricedMaterialLines: number;
};

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const round2 = (n: number) => Math.round(n * 100) / 100;

export const LABOR_REVIEW_NOTE = "Worker time and old labor lines both recorded — old labor lines not added; check for duplicate labor";
export const MATERIAL_REVIEW_NOTE = "Issued inventory and old material lines both recorded — old material lines not added; check for duplicate material";
export const UNPRICED_MATERIAL_NOTE = "Some material has no known cost and is not included — the total is incomplete";

export function combineJobCardCostColumns(input: {
  workerLaborHours: number;
  workerLaborCost: number;
  legacyLaborLinesCost: number;
  /** Priced inventory-issued material (print / Closure Review rule). */
  inventoryMaterialCost?: number;
  /** Required Materials lines with any quantity issued from inventory. */
  issuedMaterialLines?: number;
  unpricedMaterialLines?: number;
  /** work_orders.total_material_cost (old material lines). */
  materialCost: number;
  indirectCost?: number;
}): JobCardCostColumns {
  const workerLaborCost = round3(input.workerLaborCost);
  const legacyLaborLinesCost = round3(input.legacyLaborLinesCost);
  // Hours, not cost: a worker at a 0.000 rate still recorded the work.
  const laborNeedsReview = (input.workerLaborHours > 0 || workerLaborCost > 0) && legacyLaborLinesCost > 0;
  const laborCost = round3(laborNeedsReview ? workerLaborCost : workerLaborCost + legacyLaborLinesCost);

  const inventoryMaterialCost = round3(input.inventoryMaterialCost ?? 0);
  const legacyMaterialLinesCost = round3(input.materialCost);
  // Quantity issued, not cost: an unpriced issue is still issued material.
  const materialNeedsReview = ((input.issuedMaterialLines ?? 0) > 0 || inventoryMaterialCost > 0) && legacyMaterialLinesCost > 0;
  const materialCost = round3(materialNeedsReview ? inventoryMaterialCost : inventoryMaterialCost + legacyMaterialLinesCost);

  const indirectCost = round3(input.indirectCost ?? 0);
  return {
    workerLaborHours: round2(input.workerLaborHours),
    workerLaborCost,
    legacyLaborLinesCost,
    laborCost,
    inventoryMaterialCost,
    legacyMaterialLinesCost,
    materialCost,
    indirectCost,
    totalCost: round3(laborCost + materialCost + indirectCost),
    laborNeedsReview,
    materialNeedsReview,
    unpricedMaterialLines: input.unpricedMaterialLines ?? 0,
  };
}
