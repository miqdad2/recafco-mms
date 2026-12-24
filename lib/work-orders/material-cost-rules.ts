// Job Card material pricing — the plain-language rules shared by the New Job
// Card, Process Materials, Closure Review, the Job Card page and the print.
// Client-safe (no database).
//
// The price of a material line (business decision 2026-12-24: RECAFCO keeps
// no unit price for most stock, so the price Data Entry types on the New Job
// Card is a real price that the Manager reviews at closure). In order:
//   1. a price saved explicitly — typed on the stock issue, or set by the
//      Manager in Closure Review (issue: offline_inventory_movements.unit_cost
//      with unit_cost_source <> 'automatic'; manual line: confirmed_unit_cost);
//   2. the Job Card price Data Entry typed (work_order_required_parts.
//      estimated_unit_cost — the column keeps its original name);
//   3. an inventory price: the one saved automatically at issue, else the
//      material's latest stock price;
//   4. none (unknown — never 0; a typed 0 is a real price).
// Closure approval saves the price in use on every issue / manual line, so a
// closed Job Card keeps its prices whatever happens to stock prices later.

import { parseIssueUnitPrice, type ParsedIssueUnitPrice } from "@/lib/store/issue-price";

// New Job Card material table wording (user-facing only; the stored field is
// still estimated_unit_cost).
export const ESTIMATED_UNIT_COST_LABEL = "Unit Price (KWD)";
export const TOTAL_AMOUNT_LABEL = "Total Amount (KWD)";
export const PRICE_NOT_ENTERED = "Price Not Entered";
export const ESTIMATE_NOT_ENTERED = "Not entered";
export const MISSING_MATERIAL_COST_WARNING = "Some material costs are missing. The grand total is incomplete.";

/** Estimated (or Manager-entered) unit cost: blank → null (unknown); 0 … 999,999.999 KWD, up to 3 decimals. */
export function parseMaterialUnitCost(raw: unknown): ParsedIssueUnitPrice {
  const parsed = parseIssueUnitPrice(raw);
  if (parsed.ok) return parsed;
  return { ok: false, error: parsed.error.replace(/^Unit price/, "Unit cost") };
}

/** KWD line total, 3 decimals; null when the unit cost is unknown (never 0). */
export function materialLineTotal(quantity: number, unitCost: number | null): number | null {
  if (unitCost === null || !Number.isFinite(quantity)) return null;
  return Math.round(quantity * unitCost * 1000) / 1000;
}

// Where an actual price came from, in words a store / maintenance user reads.
// - entered:          typed by a user when issued, or corrected by the Manager
// - stock_price:      the material's stock price taken automatically at issue
// - last_stock_price: no price was saved on the issue (older issue, or none
//                     known then); the material's latest stock price is used
// - missing:          no price known at all — not in the total
// - confirmed:        manual material / service cost confirmed by the Manager
// - not_issued:       nothing issued yet (no actual cost yet)
export type MaterialPriceStatus = "entered" | "job_card_price" | "stock_price" | "last_stock_price" | "missing" | "confirmed" | "not_issued";

export const MATERIAL_PRICE_STATUS_LABEL: Record<MaterialPriceStatus, string> = {
  entered: "Price entered",
  job_card_price: "Job Card price",
  stock_price: "Stock price",
  last_stock_price: "Latest stock price (please check)",
  missing: "Price missing",
  confirmed: "Cost confirmed",
  not_issued: "Not issued yet",
};

export function materialPriceStatusTone(status: MaterialPriceStatus): "green" | "amber" | "red" | "blue" | "gray" {
  if (status === "missing") return "red";
  if (status === "last_stock_price") return "amber";
  if (status === "not_issued") return "gray";
  return "green";
}

/** A price saved on purpose on an issue (typed at issue, or set by the Manager) — not one taken automatically from stock. */
export function isExplicitIssuePrice(storedUnitCost: number | null, storedSource: string | null): boolean {
  return storedUnitCost !== null && storedSource !== "automatic";
}

/** The price of one ISSUED movement, by the order above, and where it came from. */
export function resolveIssuePrice(input: {
  storedUnitCost: number | null;
  storedSource: string | null;
  jobCardPrice: number | null;
  lastStockPrice: number | null;
}): { unitCost: number | null; status: MaterialPriceStatus } {
  if (isExplicitIssuePrice(input.storedUnitCost, input.storedSource)) return { unitCost: input.storedUnitCost, status: "entered" };
  if (input.jobCardPrice !== null) return { unitCost: input.jobCardPrice, status: "job_card_price" };
  if (input.storedUnitCost !== null) return { unitCost: input.storedUnitCost, status: "stock_price" };
  if (input.lastStockPrice !== null) return { unitCost: input.lastStockPrice, status: "last_stock_price" };
  return { unitCost: null, status: "missing" };
}

/** The price of a manual material / outside service line. */
export function resolveManualLinePrice(confirmedUnitCost: number | null, jobCardPrice: number | null): { unitCost: number | null; status: MaterialPriceStatus } {
  if (confirmedUnitCost !== null) return { unitCost: confirmedUnitCost, status: "confirmed" };
  if (jobCardPrice !== null) return { unitCost: jobCardPrice, status: "job_card_price" };
  return { unitCost: null, status: "missing" };
}

// A line with several issues shows its most important status: a missing
// price first, then one that should be checked, then a stock price.
const STATUS_PRIORITY: MaterialPriceStatus[] = ["missing", "last_stock_price", "stock_price", "job_card_price", "entered", "confirmed", "not_issued"];
export function combinePriceStatuses(statuses: MaterialPriceStatus[]): MaterialPriceStatus {
  for (const s of STATUS_PRIORITY) if (statuses.includes(s)) return s;
  return "not_issued";
}

// ── Closure Review price edits ───────────────────────────────────────────────

/** One price change sent from Closure Review. */
export type MaterialPriceEdit =
  | { kind: "issue"; movementId: string; unitCost: number }
  | { kind: "manual"; requiredPartId: string; unitCost: number };

export const MAX_PRICE_EDITS = 100;
export const MAX_PRICE_REASON_LENGTH = 500;
export const PRICE_REASON_REQUIRED_MESSAGE = "Please write why an existing price is being changed.";
export const MISSING_MATERIAL_PRICE_WARNING = "Some material prices are missing. The total cost is incomplete.";
export const PRICES_CHANGED_MESSAGE =
  "Material prices or hours on this Job Card changed since you opened it. The latest figures are now shown — check them and save again.";

/** True when a saved price is replaced by a different one (a reason is then required). */
export function isPriceReplacement(previous: number | null, next: number): boolean {
  return previous !== null && Math.abs(previous - next) > 0.0005;
}
