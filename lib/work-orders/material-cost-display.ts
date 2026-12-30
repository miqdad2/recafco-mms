// Edit Job Card > Materials: the wording of the estimated cost. Display only,
// client-safe. The amounts come from materialLineTotal (material-cost-rules.ts)
// and are never changed here; a missing price is said, never shown as 0.000.

/** Why a line has, or has no, amount in the estimate. A typed 0 is a real price ("priced"). */
export type LineEstimate =
  | { kind: "priced"; total: number }
  | { kind: "missing" }
  /** No Job Card price, but a price saved at issue or by the Manager is kept (not part of this estimate). */
  | { kind: "saved_elsewhere" }
  /** No Job Card price, and this viewer may not see the prices saved at issue or by the Manager. Never says whether there is one. */
  | { kind: "not_shown" }
  /** Priced, but the quantity is not a number. */
  | { kind: "bad_quantity" };

export const NOT_PRICED_YET = "Not priced yet";
export const NOT_SHOWN = "Not shown";

const items = (n: number) => `${n} item${n === 1 ? "" : "s"}`;

/** null when there are no lines (nothing to estimate). */
export function estimatedMaterialCostText(lines: LineEstimate[]): { label: string; value: string; notes: string[] } | null {
  if (lines.length === 0) return null;
  const count = (kind: LineEstimate["kind"]) => lines.filter((l) => l.kind === kind).length;
  const sum = Math.round(lines.reduce((n, l) => (l.kind === "priced" ? n + l.total : n), 0) * 1000) / 1000;
  const amount = `${sum.toFixed(3)} KWD`;
  const priced = count("priced");
  const notes = [
    count("missing") > 0 ? `${items(count("missing"))} missing a price` : null,
    count("bad_quantity") > 0 ? `${items(count("bad_quantity"))} with a quantity to check` : null,
    count("saved_elsewhere") > 0 ? `${items(count("saved_elsewhere"))} using a saved price, not included` : null,
    count("not_shown") > 0 ? `${items(count("not_shown"))} not shown` : null,
  ].filter((n): n is string => n !== null);
  if (priced === lines.length) return { label: "Estimated Material Cost", value: amount, notes: [] };
  if (priced > 0) return { label: "Priced items", value: amount, notes };
  if (count("not_shown") > 0) return { label: "Estimated Material Cost", value: NOT_SHOWN, notes: count("not_shown") === lines.length ? [] : notes };
  // "Not priced yet" says it all when every line simply has no price.
  return { label: "Estimated Material Cost", value: NOT_PRICED_YET, notes: count("missing") === lines.length ? [] : notes };
}
