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

export type PricedStockRow = {
  key: string; // buildBalanceKey of the material
  unitCost: number;
  movementDate: Date;
  createdAt: Date;
  deletedAt: Date | null;
};

/** Each key's stock price as of `cutoff`: latest by movement_date, then created_at (same order as the live price). */
export function stockPricesAsOf(rows: PricedStockRow[], keys: Iterable<string>, cutoff: Date): Map<string, number | null> {
  const result = new Map<string, number | null>();
  for (const k of keys) result.set(k, null);
  const best = new Map<string, PricedStockRow>();
  for (const r of rows) {
    if (!result.has(r.key)) continue;
    if (r.createdAt.getTime() > cutoff.getTime()) continue;
    if (r.deletedAt && r.deletedAt.getTime() <= cutoff.getTime()) continue;
    const b = best.get(r.key);
    if (!b || r.movementDate.getTime() > b.movementDate.getTime() || (r.movementDate.getTime() === b.movementDate.getTime() && r.createdAt.getTime() > b.createdAt.getTime())) {
      best.set(r.key, r);
    }
  }
  for (const [k, r] of best) result.set(k, r.unitCost);
  return result;
}
