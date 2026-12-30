import { shortRequestNumber } from "@/lib/parts-requests/request-correction";

// The Manager checks, and may correct, how much a request still has to bring
// before the next receipt. Pure rules, client-safe. Quantities are in the stock
// unit. Nothing is changed unless the Manager types another quantity.

export type ReviewLine = {
  itemId: string;
  description: string;
  unit: string;
  requested: number;
  received: number;
  /** False: the item is on no line of the Job Card, so nothing can be compared. */
  onJobCard: boolean;
  /** Still to be issued to the Job Card, and stock on hand in the same unit. */
  needed: number;
  inStock: number;
  /** Stock units in one purchase unit (a BOX of 9), when bought that way. */
  purchaseUnit: string | null;
  conversion: number | null;
};

export const REVIEW_REASON_MIN = 5;
export const REQUEST_QUANTITY_REVIEWED_ACTION = "parts_request.quantity_reviewed";

const round2 = (n: number) => Math.round(n * 100) / 100;
/** Whole purchase units: 4 missing PCS bought in a BOX of 9 is 9. */
const wholeUnits = (l: ReviewLine, quantity: number) => (l.conversion ? round2(Math.ceil(quantity / l.conversion - 1e-9) * l.conversion) : round2(quantity));

export const outstandingOf = (l: ReviewLine) => round2(Math.max(l.requested - l.received, 0));
/** What still has to arrive: needed on the Job Card and not in stock. */
export const missingOf = (l: ReviewLine) => (l.onJobCard ? wholeUnits(l, Math.max(l.needed - l.inStock, 0)) : outstandingOf(l));
/** Everything still to come is already in stock, for example from a delivery for general stock. */
export const coveredByStock = (l: ReviewLine) => outstandingOf(l) > 0 && missingOf(l) <= 1e-9;
const mostAllowed = (l: ReviewLine) => Math.max(outstandingOf(l), wholeUnits(l, l.needed));

export const asksForMoreThanMissing = (lines: ReviewLine[]) => lines.filter((l) => outstandingOf(l) > missingOf(l) + 1e-9);

/**
 * A returned request whose materials were in stock all along: approving it ends
 * the correction, no delivery is expected, so no reason is asked. Receiving on it
 * still has to be confirmed as another delivery (alreadyInStock).
 */
export const endsCorrectionFromStock = (lines: ReviewLine[], returned: boolean) => returned && lines.length > 0 && lines.every(coveredByStock);

/** Why these quantities cannot be saved, or null. `next`: still to receive, per item. */
export function quantityReviewProblem(lines: ReviewLine[], next: ReadonlyMap<string, number>, reason: string, returned = false): string | null {
  if (next.size !== lines.length || lines.some((l) => !next.has(l.itemId))) return "The materials on this request changed. Open it again and check the latest quantities.";
  for (const l of lines) {
    const quantity = next.get(l.itemId)!;
    if (!Number.isFinite(quantity) || quantity < 0 || Math.abs(round2(quantity) - quantity) > 1e-9) return `Enter the quantity still to receive for "${l.description}".`;
    if (quantity > mostAllowed(l) + 1e-9) return `"${l.description}": the Job Card needs only ${l.needed} ${l.unit} more. To order more, first raise its quantity on Edit Job Card.`;
  }
  if (lines.every((l) => next.get(l.itemId)! <= 1e-9)) {
    return "At least one material must still be received. If everything is in stock, use Process Materials: the request is completed when all of it is issued.";
  }
  const changed = lines.some((l) => Math.abs(next.get(l.itemId)! - outstandingOf(l)) > 1e-9);
  if (!endsCorrectionFromStock(lines, returned) && lines.some((l) => next.get(l.itemId)! > missingOf(l) + 1e-9) && reason.trim().length < REVIEW_REASON_MIN) return "More than the missing quantity: please write why another delivery is needed (at least 5 letters).";
  if (changed && reason.trim().length < REVIEW_REASON_MIN) return "Please write why the quantity changes (at least 5 letters).";
  return null;
}

/** Received on a request although stock already covers the Job Card: only on purpose. */
export function alreadyInStock(l: ReviewLine): string {
  return `"${l.description}" is already in stock for this Job Card (${l.inStock} ${l.unit}). Issue it with Process Materials. If another delivery really arrived, open the request and confirm it there. Nothing was received.`;
}

/** Asks for more than is missing, approved from a screen that does not show the quantities. */
export function checkQuantityFirst(number: string | null, over: ReviewLine[]): string {
  const l = over[0];
  return `Request ${shortRequestNumber(number)} asks for ${outstandingOf(l)} ${l.unit} of "${l.description}", but ${missingOf(l) > 0 ? `${missingOf(l)} ${l.unit} ${missingOf(l) === 1 ? "is" : "are"} missing` : "nothing is missing: it is in stock"}. Open the request, check the quantity still to receive, then approve it.`;
}
