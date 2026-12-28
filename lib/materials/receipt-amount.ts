import { exactLineTotal, exactUnitCost, proportionalTotal } from "@/lib/materials/purchase-cost";
import { formatKwd, round3 } from "@/lib/materials/request-pricing";

// The amount of a received line. Client-safe: the form previews with the same
// rule the server saves with.
//
// The expected amount is the confirmed order total for a full delivery, its
// share for a partial one, else quantity x unit price. The amount printed on
// the delivery's invoice can differ: the receiver then picks the correct one.
// A partial delivery always needs that confirmation, because the order total
// is not the amount of what arrived.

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
  // The confirmed total of the whole order, when it is not quantity x price.
  order?: { quantity: number; total: number | null };
  // The line amount printed on the invoice; undefined = not entered.
  invoiceAmount?: number;
  choice?: ReceiptAmountChoice;
  // Ask for a confirmation when the quantity differs from the order.
  confirmPartial?: boolean;
};

export type ReceiptCost =
  | {
      ok: true;
      // Per stock unit (6 decimals) and the line total (3).
      unitCost: number | null;
      totalCost: number | null;
      // Set when the receiver chose or confirmed an amount.
      confirmed: { calculated: number; invoice: number | null; difference: number; choice: ReceiptAmountChoice } | null;
    }
  | { ok: false; error: string };

export function calculatedLineAmount(receivedQuantity: number, unitPrice: number): number {
  return exactLineTotal(receivedQuantity, unitPrice);
}

/** The amount these goods should cost by the order; null = no price known. */
export function expectedLineAmount(input: Pick<ReceiptCostInput, "receivedQuantity" | "unitPrice" | "order">): number | null {
  const { receivedQuantity, unitPrice, order } = input;
  if (unitPrice === null) return null;
  if (!order || order.total === null) return calculatedLineAmount(receivedQuantity, unitPrice);
  return receivedQuantity === order.quantity ? order.total : proportionalTotal(order.total, receivedQuantity, order.quantity);
}

export function resolveReceiptCost(input: ReceiptCostInput): ReceiptCost {
  const { receivedQuantity, conversion, unitPrice, order, invoiceAmount, choice } = input;
  if (invoiceAmount !== undefined && (!Number.isFinite(invoiceAmount) || invoiceAmount < 0)) return { ok: false, error: "Invoice line amount must be 0 or greater." };
  const expected = expectedLineAmount(input);
  if (expected === null) {
    if (invoiceAmount !== undefined) return { ok: false, error: "Enter the unit price as well as the invoice line amount." };
    return { ok: true, unitCost: null, totalCost: null, confirmed: null };
  }
  const byOrder = {
    ok: true as const,
    unitCost: order && order.total !== null ? exactUnitCost(order.total, order.quantity, conversion) : exactUnitCost(unitPrice!, 1, conversion),
    totalCost: expected
  };
  const partial = Boolean(input.confirmPartial && order && order.quantity !== receivedQuantity);

  if (invoiceAmount === undefined) {
    if (partial && choice !== "calculated") {
      return { ok: false, error: `The quantity received differs from the order. Confirm the amount for ${receivedQuantity}: ${formatKwd(expected)} KWD, or enter the amount on this delivery's invoice.` };
    }
    return { ...byOrder, confirmed: partial ? { calculated: expected, invoice: null, difference: 0, choice: "calculated" } : null };
  }

  const invoice = round3(invoiceAmount);
  const difference = round3(invoice - expected);
  if (difference === 0) return { ...byOrder, confirmed: partial ? { calculated: expected, invoice, difference, choice: "invoice" } : null };
  if (!choice) {
    return {
      ok: false,
      error: `Invoice line amount ${formatKwd(invoice)} KWD is different from the expected amount ${formatKwd(expected)} KWD. Check the invoice and choose the correct amount.`
    };
  }
  const confirmed = { calculated: expected, invoice, difference, choice };
  return choice === "calculated" ? { ...byOrder, confirmed } : { ok: true, unitCost: exactUnitCost(invoice, receivedQuantity, conversion), totalCost: invoice, confirmed };
}
