// How a stock unit reads in a price or quantity. The stored unit never changes:
// Nos / PCS are shown as "piece"; every other unit (Set, Mtr, Roll …) as stored.
const PIECE_UNITS = new Set(["nos", "no", "pcs", "pc", "piece", "pieces"]);
const isPiece = (unit: string) => PIECE_UNITS.has(unit.trim().toLowerCase().replace(/\.$/, ""));

/** For "KWD per …". */
export function priceUnitLabel(unit: string): string {
  return isPiece(unit) ? "piece" : unit.trim();
}

export function stockQuantityLabel(quantity: number, unit: string): string {
  const amount = quantity.toLocaleString("en-US", { maximumFractionDigits: 3 });
  return `${amount} ${isPiece(unit) ? (quantity === 1 ? "piece" : "pieces") : unit.trim()}`;
}
