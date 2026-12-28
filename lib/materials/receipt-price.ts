import { samePrice } from "@/lib/store/default-price";

// Which price a received line of a standalone Materials Request may turn into
// stock cost. Client-safe: the Receive form shows the same answer the server
// applies (lib/backend/general-inventory-requests/service.ts).
//
//   verified   - saved or confirmed by a user with the right, and unchanged
//   unverified - a price is on the request, but nobody with the right
//                confirmed it (requests from before the right existed, or a
//                changed price / unit). Receiving waits for Verify Price.
//   none       - no price on the request

export type RequestPriceState = "verified" | "unverified" | "none";

/** Shown to everyone who tries to receive a request whose price is not verified. */
export const VERIFY_PRICE_FIRST_MESSAGE = "Ask the Maintenance Manager to verify the price before receiving.";

export function requestPriceState(unitPrice: number | null, authorizedUnitPrice: number | null | undefined): RequestPriceState {
  if (unitPrice === null) return "none";
  return authorizedUnitPrice != null && samePrice(unitPrice, authorizedUnitPrice) ? "verified" : "unverified";
}

/** Price per stock unit of a price per purchase unit (25.000 per 200 L barrel = 0.125 per L). */
export function pricePerStockUnitOf(unitPrice: number, conversionQuantity: number | null): number {
  return conversionQuantity ? unitPrice / conversionQuantity : unitPrice;
}

export type ReceiptPriceDecision =
  | { ok: true; price: number | null; source: "request" | "receiver" | "none" }
  | { ok: false; reason: "verify_first" | "not_allowed" };

/**
 * `posted` undefined = no price sent. A receiver without the right may only
 * send back the verified price they were shown; anything else is refused.
 * An unverified price stops the receipt for everyone.
 */
export function decideReceiptPrice(input: {
  requestPrice: number | null;
  state: RequestPriceState;
  posted: number | undefined;
  mayEdit: boolean;
  maySee: boolean;
}): ReceiptPriceDecision {
  const { requestPrice, state, posted, mayEdit, maySee } = input;
  if (state === "unverified") return { ok: false, reason: "verify_first" };
  if (posted !== undefined && !(requestPrice !== null && maySee && samePrice(posted, requestPrice))) {
    return mayEdit ? { ok: true, price: posted, source: "receiver" } : { ok: false, reason: "not_allowed" };
  }
  return requestPrice !== null ? { ok: true, price: requestPrice, source: "request" } : { ok: true, price: null, source: "none" };
}
