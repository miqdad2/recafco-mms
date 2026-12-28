import { formatKwd, round3 } from "@/lib/materials/request-pricing";

// The invoice line amount at receipt. A supplier's printed line amount can
// differ from quantity × unit price (624 LITER × 1.154 = 720.096, invoiced
// as 720.000). The receipt form shows that difference and the receiver picks
// the correct amount against the invoice; nothing is corrected silently.
// Client-safe: the form previews with the same rule the server saves with.

export type ReceiptAmountChoice = "invoice" | "calculated";

export function isReceiptAmountChoice(value: unknown): value is ReceiptAmountChoice {
  return value === "invoice" || value === "calculated";
}

export type ReceiptCostInput = {
  // In the purchase unit, as counted at delivery.
  receivedQuantity: number;
  // Stock units inside 1 purchase unit; null = same unit.
  conversion: number | null;
  // KWD per purchase unit; null = no price known.
  unitPrice: number | null;
  // The line amount printed on the invoice; undefined = not entered.
  invoiceAmount?: number;
  choice?: ReceiptAmountChoice;
};

export type ReceiptCost =
  | {
      ok: true;
      // Per stock unit (stored with 6 decimals) and the line total (3).
      unitCost: number | null;
      totalCost: number | null;
      // Set only when the two amounts differed and the receiver chose one.
      confirmed: { calculated: number; invoice: number; difference: number; choice: ReceiptAmountChoice } | null;
    }
  | { ok: false; error: string };

export function calculatedLineAmount(receivedQuantity: number, unitPrice: number): number {
  return round3(receivedQuantity * unitPrice);
}

export function resolveReceiptCost(input: ReceiptCostInput): ReceiptCost {
  const { receivedQuantity, unitPrice, invoiceAmount, choice } = input;
  const conversion = input.conversion ?? 1;
  const stockQuantity = receivedQuantity * conversion;
  const fromPrice = {
    ok: true as const,
    unitCost: unitPrice === null ? null : unitPrice / conversion,
    totalCost: unitPrice === null ? null : receivedQuantity * unitPrice,
    confirmed: null
  };
  if (invoiceAmount === undefined) return fromPrice;
  if (!Number.isFinite(invoiceAmount) || invoiceAmount < 0) return { ok: false, error: "Invoice line amount must be 0 or greater." };
  if (unitPrice === null) return { ok: false, error: "Enter the unit price as well as the invoice line amount." };

  const invoice = round3(invoiceAmount);
  const calculated = calculatedLineAmount(receivedQuantity, unitPrice);
  const difference = round3(invoice - calculated);
  if (difference === 0) return fromPrice;
  if (!choice) {
    return {
      ok: false,
      error: `Invoice line amount ${formatKwd(invoice)} KWD is different from quantity × unit price ${formatKwd(calculated)} KWD. Check the invoice and choose the correct amount.`
    };
  }
  const confirmed = { calculated, invoice, difference, choice };
  return choice === "calculated"
    ? { ...fromPrice, confirmed }
    : { ok: true, unitCost: invoice / stockQuantity, totalCost: invoice, confirmed };
}
