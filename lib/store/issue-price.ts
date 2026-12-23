// Optional unit price on a stock issue — the parsing rule shared by the
// Issue Material form, Process Materials and the server. Client-safe.
//
// Business rule (2026-12-23): a user with cost permission MAY type the unit
// price of the material being issued; it is never required. When typed it is
// used for that issue; when left blank the issue takes the material's last
// known unit cost automatically (if one exists). The chosen price is stored
// on the issue movement, so a later receipt price never re-prices it.
// Unknown stays unknown (null) — it is never turned into 0; a typed 0 is a
// genuine zero-cost issue.

export const ISSUE_UNIT_PRICE_LABEL = "Unit Price (KWD) — Optional";
export const MAX_ISSUE_UNIT_PRICE = 999_999.999;

export type ParsedIssueUnitPrice = { ok: true; value: number | null } | { ok: false; error: string };

/** Blank → null (use the automatic price); otherwise 0 … 999,999.999 KWD, at most 3 decimals (fils). */
export function parseIssueUnitPrice(raw: unknown): ParsedIssueUnitPrice {
  const text = String(raw ?? "").trim().replace(/,/g, "");
  if (text === "") return { ok: true, value: null };
  if (!/^\d+(\.\d{1,3})?$/.test(text)) {
    return { ok: false, error: "Unit price must be a number in KWD with up to 3 decimals, for example 2.500." };
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value > MAX_ISSUE_UNIT_PRICE) {
    return { ok: false, error: "Unit price is too large." };
  }
  return { ok: true, value };
}

/** KWD total of an issue line: quantity × unit price, 3 decimals. */
export function issueTotalCost(quantity: number, unitCost: number): number {
  return Math.round(quantity * unitCost * 1000) / 1000;
}
