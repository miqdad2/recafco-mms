// Closed Job Card material pricing (client-safe, pure).
//
// An issue with no saved price is priced by the material's stock price
// (material-cost-rules.ts resolveIssuePrice, step "latest stock price"). For a
// CLOSED Job Card that stock price is the one known when the closure was
// approved: only priced receipts / opening stock RECORDED (created_at) at or
// before the closure, and not deleted by then. A receipt recorded later — even
// one dated earlier (movement_date) — never changes a closed Job Card. When no
// such price existed at closure, the price stays unknown (null), never the
// current one. Saved issue prices, Job Card prices and Manager-confirmed costs
// come first in resolveIssuePrice and are not affected.
//
// Correct Unit Cost (inventory_unit_cost_corrections) changes the cost of an
// existing receipt. Each row therefore carries its corrections, and the cost
// used is the one in force at the closure: a cost corrected or added later
// does not reach back.

export type StockCostCorrection = { correctedAt: Date; previousUnitCost: number | null };

export type PricedStockRow = {
  key: string; // buildBalanceKey of the material
  unitCost: number; // as recorded now
  movementDate: Date;
  createdAt: Date;
  deletedAt: Date | null;
  corrections?: StockCostCorrection[];
};

/** The row's unit cost at `at`: what the first correction made after `at` replaced, else the cost recorded now. */
export function unitCostAt(row: Pick<PricedStockRow, "unitCost" | "corrections">, at: Date): number | null {
  let next: StockCostCorrection | null = null;
  for (const c of row.corrections ?? []) {
    if (c.correctedAt.getTime() > at.getTime() && (next === null || c.correctedAt.getTime() < next.correctedAt.getTime())) next = c;
  }
  return next ? next.previousUnitCost : row.unitCost;
}

/** The row that was the material's stock price at `cutoff`: latest by movement_date, then created_at (same order as the live price). */
function stockRowAsOf(rows: PricedStockRow[], key: string, cutoff: Date, costOf: (r: PricedStockRow) => number | null): PricedStockRow | null {
  let best: PricedStockRow | null = null;
  for (const r of rows) {
    if (r.key !== key || r.createdAt.getTime() > cutoff.getTime()) continue;
    if (r.deletedAt && r.deletedAt.getTime() <= cutoff.getTime()) continue;
    if (costOf(r) === null) continue;
    if (!best || r.movementDate.getTime() > best.movementDate.getTime() || (r.movementDate.getTime() === best.movementDate.getTime() && r.createdAt.getTime() > best.createdAt.getTime())) best = r;
  }
  return best;
}

/** Each key's stock price as of `cutoff`, with the costs in force then. */
export function stockPricesAsOf(rows: PricedStockRow[], keys: Iterable<string>, cutoff: Date): Map<string, number | null> {
  const result = new Map<string, number | null>();
  for (const k of keys) {
    const row = stockRowAsOf(rows, k, cutoff, (r) => unitCostAt(r, cutoff));
    result.set(k, row ? unitCostAt(row, cutoff) : null);
  }
  return result;
}

/**
 * An issue on an OPEN Job Card that saved the stock price automatically at
 * `savedAt`: the corrected cost, when the receipt that price came from (or
 * would have come from, had its cost not been missing) was corrected since and
 * now differs. Null = nothing to point out. A newer receipt at another price
 * is not a correction and is never reported.
 */
export function correctedAutomaticPrice(rows: PricedStockRow[], key: string, savedAt: Date, savedPrice: number): number | null {
  const row = stockRowAsOf(rows, key, savedAt, (r) => r.unitCost);
  if (!row || !(row.corrections ?? []).some((c) => c.correctedAt.getTime() > savedAt.getTime())) return null;
  return Math.abs(row.unitCost - savedPrice) > 0.0005 ? row.unitCost : null;
}
