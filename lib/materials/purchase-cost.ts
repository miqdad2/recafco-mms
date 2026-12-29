import { formatKwd, type PriceBasis } from "@/lib/materials/request-pricing";

// The three figures of a purchase document — quantity, unit price and total —
// and the cost they give. Client-safe: the forms preview with the same rule the
// server saves with.
//
// The printed total can differ from quantity x unit price (624 x 1.154 =
// 720.096, printed 720.000). Nothing is corrected silently: the user chooses
// which amount is right, and the unit cost is the chosen amount / quantity.
//
// Exact decimal arithmetic: every figure is a whole number of its smallest
// decimal. Totals have 3 decimals, a unit cost 6, both rounded half up.

export const UNIT_COST_DECIMALS = 6;

type Decimal = { n: bigint; scale: number };
const pow10 = (n: number) => BigInt(10) ** BigInt(n);

/** A plain, not negative number with at most `maxDecimals` decimals and 9 whole digits; else null. */
export function parseDecimal(raw: string | number, maxDecimals: number): Decimal | null {
  let text = typeof raw === "number" ? numberText(raw) : raw.trim();
  if (/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(text)) text = text.replace(/,/g, ""); // 1,250.500
  const match = /^(\d{1,9})(?:\.(\d*))?$/.exec(text) ?? /^()\.(\d+)$/.exec(text);
  if (!match) return null;
  const decimals = (match[2] ?? "").replace(/0+$/, "");
  if (decimals.length > maxDecimals) return null;
  return { n: BigInt((match[1] || "0") + decimals), scale: decimals.length };
}

// Database numbers arrive as JavaScript numbers with at most 6 decimals.
const numberText = (n: number) => (Number.isFinite(n) && n >= 0 ? n.toFixed(6) : "");

const multiply = (a: Decimal, b: Decimal): Decimal => ({ n: a.n * b.n, scale: a.scale + b.scale });

/** a / b rounded half up to `decimals`, as a number. */
function divide(a: Decimal, b: Decimal, decimals: number): number {
  const top = a.n * pow10(b.scale + decimals);
  const bottom = b.n * pow10(a.scale);
  return Number((top * BigInt(2) + bottom) / (bottom * BigInt(2))) / 10 ** decimals;
}
const ONE: Decimal = { n: BigInt(1), scale: 0 };
const toNumber = (d: Decimal, decimals: number) => divide(d, ONE, decimals);

/** quantity x price, exact, 3 decimals. */
export function exactLineTotal(quantity: number, price: number): number {
  const q = parseDecimal(quantity, 6);
  const p = parseDecimal(price, 6);
  return q && p ? toNumber(multiply(q, p), 3) : Math.round(quantity * price * 1000) / 1000;
}

/** total / stock units, exact, 6 decimals. */
export function exactUnitCost(total: number, quantity: number, conversion: number | null): number {
  const t = parseDecimal(total, 6);
  const stock = multiply(parseDecimal(quantity, 6) ?? ONE, parseDecimal(conversion ?? 1, 4) ?? ONE);
  return t && stock.n > BigInt(0) ? divide(t, stock, UNIT_COST_DECIMALS) : 0;
}

/** The share of an order total for part of its quantity, 3 decimals. */
export function proportionalTotal(orderTotal: number, part: number, whole: number): number {
  const t = parseDecimal(orderTotal, 6);
  const p = parseDecimal(part, 6);
  const w = parseDecimal(whole, 6);
  return t && p && w && w.n > BigInt(0) ? divide(multiply(t, p), w, 3) : 0;
}

export type AmountChoice = "printed" | "calculated";
export const isAmountChoice = (v: unknown): v is AmountChoice => v === "printed" || v === "calculated";

/** As typed; blank = not entered. */
export type PurchaseFigures = {
  quantity: string;
  unitPrice: string;
  printedTotal: string;
  choice: AmountChoice | null;
  /** Stock units in 1 purchase unit; "" = the same unit. */
  conversion: string;
  /** What the unit price is for; the purchase unit when not given. */
  priceBasis?: PriceBasis;
};

export type PurchaseCost = {
  quantity: number | null;
  /** As typed, per purchase unit or per stock unit (priceBasis); null when only the total was entered. */
  unitPrice: number | null;
  /** quantity x unit price; null unless both were entered. */
  calculatedTotal: number | null;
  printedTotal: number | null;
  /** Which amount is the total; null while there is no total. */
  choice: AmountChoice | null;
  confirmedTotal: number | null;
  /** KWD per stock unit, 6 decimals; null when no cost was entered. */
  unitCost: number | null;
};

export type PurchaseCostResult =
  | { ok: true; cost: PurchaseCost }
  | { ok: false; field: "quantity" | "unitPrice" | "printedTotal" | "choice" | "conversion"; error: string; amounts?: { calculated: number; printed: number } };

export function amountsDifferMessage(calculated: number, printed: number): string {
  return `The printed total is ${formatKwd(printed)} KWD, but quantity × unit price is ${formatKwd(calculated)} KWD. Choose the correct amount.`;
}

export function resolvePurchaseCost(input: PurchaseFigures): PurchaseCostResult {
  const blank = (s: string) => s.trim() === "";
  const refuse = (field: Exclude<PurchaseCostResult, { ok: true }>["field"], error: string) => ({ ok: false as const, field, error });

  const quantity = blank(input.quantity) ? null : parseDecimal(input.quantity, 2);
  if (!blank(input.quantity) && (!quantity || quantity.n === BigInt(0))) return refuse("quantity", "Quantity ordered must be greater than 0, with up to 2 decimals.");
  const unitPrice = blank(input.unitPrice) ? null : parseDecimal(input.unitPrice, 3);
  if (!blank(input.unitPrice) && !unitPrice) return refuse("unitPrice", "Unit price must be a number in KWD with up to 3 decimals.");
  if (unitPrice?.n === BigInt(0)) return refuse("unitPrice", "Unit price cannot be 0. Leave it blank if the cost is not known.");
  const printed = blank(input.printedTotal) ? null : parseDecimal(input.printedTotal, 3);
  if (!blank(input.printedTotal) && !printed) return refuse("printedTotal", "Total amount must be a number in KWD with up to 3 decimals.");
  if (printed?.n === BigInt(0)) return refuse("printedTotal", "Total amount cannot be 0. Leave it blank if the cost is not known.");
  const conversion = blank(input.conversion) ? ONE : parseDecimal(input.conversion, 4);
  if (!conversion || conversion.n === BigInt(0)) return refuse("conversion", "Enter how many stock units are in 1 purchase unit, with up to 4 decimals.");
  if (printed && !quantity) return refuse("quantity", "Enter the quantity ordered as well as the total amount.");

  const perStockUnit = input.priceBasis === "stock_unit";
  const calculated = quantity && unitPrice ? toNumber(multiply(perStockUnit ? multiply(quantity, conversion) : quantity, unitPrice), 3) : null;
  const printedTotal = printed ? toNumber(printed, 3) : null;
  let choice: AmountChoice | null = null;
  if (printedTotal !== null) {
    if (calculated === null || calculated === printedTotal) choice = "printed";
    else if (input.choice === null) return { ...refuse("choice", amountsDifferMessage(calculated, printedTotal)), amounts: { calculated, printed: printedTotal } };
    else choice = input.choice;
  } else if (calculated !== null) choice = "calculated";
  const confirmedTotal = choice === "printed" ? printedTotal : choice === "calculated" ? calculated : null;

  // A chosen calculated amount means the unit price itself is right.
  const unitCost =
    choice === "printed" && quantity
      ? divide(printed!, multiply(quantity, conversion), UNIT_COST_DECIMALS)
      : unitPrice
        ? divide(unitPrice, perStockUnit ? ONE : conversion, UNIT_COST_DECIMALS)
        : null;
  if (unitCost === 0) return refuse(printed ? "printedTotal" : "unitPrice", "The cost per stock unit is too small. Check the figures.");
  return {
    ok: true,
    cost: {
      quantity: quantity ? toNumber(quantity, 2) : null,
      unitPrice: unitPrice ? toNumber(unitPrice, 3) : null,
      calculatedTotal: calculated,
      printedTotal,
      choice,
      confirmedTotal,
      unitCost
    }
  };
}
