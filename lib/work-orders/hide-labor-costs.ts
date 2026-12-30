// Worker rates and labour amounts are for cost viewers only (canViewCosts).
// Hiding a column is not enough: whatever a page hands to the browser can be
// read there. Pages pass their data through this for everyone else. Pure.

const COST_FIELDS = new Set([
  "hourly_rate", "hourly_rate_snapshot", "calculated_amount", "total_amount", "today_amount", "week_amount", "month_amount",
  // Worker Activity detail (WorkerActivityDetail)
  "amount", "amountToday", "amountWeek", "amountMonth", "calculatedAmount",
]);

/** The same data with every rate and labour amount set to 0. */
export function withoutLaborCosts<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutLaborCosts) as T;
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, COST_FIELDS.has(k) && typeof v === "number" ? 0 : withoutLaborCosts(v)])) as T;
}
