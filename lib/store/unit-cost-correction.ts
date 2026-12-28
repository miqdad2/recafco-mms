// Correct Unit Cost / Add Missing Cost — client-safe rules (no database).
// The cost belongs to one receipt or opening-stock record, in its stock unit.
// A registration row (zero quantity) has no stock to price, so a cost is never
// added to it: the cost is entered when stock is received.

export const MAX_UNIT_COST = 999_999.999999;
export const NO_STOCK_YET_MESSAGE = "No stock received yet. Enter the cost when stock is received.";
export const COST_CHANGED_MESSAGE = "The cost, stock or Job Cards of this material changed since you checked. Nothing was saved. Check the latest figures and save again.";

/** Up to 6 decimals, as stored: a barrel price divided into litres needs them. */
export function parseCorrectedUnitCost(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  let text = String(raw ?? "").trim();
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) text = text.replace(/,/g, ""); // 1,250.500
  if (text === "") return { ok: false, error: "Enter the unit cost." };
  if (!/^\d{1,6}(\.\d{1,6})?$/.test(text)) return { ok: false, error: "Unit cost must be a number from 0 to 999,999.999 KWD, with up to 6 decimals." };
  return { ok: true, value: Number(text) };
}

/** A stock record whose cost can be corrected, or added when missing. */
export function isCorrectableStockRecord(m: { movementType: string; quantity: number; unitCost: number | null }): boolean {
  return (m.movementType === "RECEIVED" || m.movementType === "OPENING_STOCK") && (m.quantity > 0 || m.unitCost !== null);
}

type Referenced = { id: string; reference_number: string | null };

/**
 * Which stock record this is, in words: its reference, or the first part of its
 * permanent movement ID when it has none. The ID is added to a reference that
 * another record of the same material shares, so two are never shown alike.
 */
export function stockRecordReference(record: Referenced, records: Referenced[]): string {
  const reference = record.reference_number?.trim();
  const movement = `Movement ${record.id.slice(0, 8)}`;
  if (!reference) return movement;
  return records.some((r) => r.id !== record.id && r.reference_number?.trim() === reference) ? `${reference} (${movement})` : reference;
}

/** 3 decimals, or more when the stored cost has them (0.125000 → 0.125, 33.333333 → 33.333333). */
export function formatUnitCost(value: number): string {
  const [whole, decimals = ""] = value.toFixed(6).split(".");
  return `${whole}.${decimals.replace(/0+$/, "").padEnd(3, "0")}`;
}
