import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import type { DefaultPriceRequest } from "@/lib/backend/material-prices/default-prices";
import { getKnownUnitCosts } from "@/lib/backend/material-prices/known-costs";
import { hasPriceRightNow, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { mayReplaceKnownCost } from "@/lib/security/permissions";
import { samePrice } from "@/lib/store/default-price";
import type { KnownUnitCost } from "@/lib/store/known-cost";

// The Job Card price of each posted material line, decided by the server
// inside the saving transaction.
//
// A new Inventory line starts with the material's known cost
// (lib/store/known-cost.ts): with a confirmed inventory cost it stores no price
// and follows that cost until it is issued; an estimate is copied; otherwise
// the price is blank. The Default Job Card Price is never used by itself.
//
// With the right to edit Job Card prices, a posted price is saved as typed; a
// blank one leaves the line on its known cost. Without the right, a posted
// price is accepted only when it is the price the line would get anyway;
// anything else refuses the whole save. Data Entry may type a price only while
// no cost is known. A saved price is never replaced unless a different one is
// posted.

export type PostedLinePrice = {
  /** Inventory material key; null for a manual line. */
  materialKey: string | null;
  /** The saved price of an existing line; undefined = a new line. */
  saved: number | null | undefined;
  /** undefined = not posted. */
  posted: number | null | undefined;
};

/** The price to save on each line, in order. */
export async function decideLinePrices(tx: BackendTransaction, context: CurrentUserContext, lines: PostedLinePrice[]): Promise<Array<number | null>> {
  if (lines.length === 0) return [];
  const costs = await getKnownUnitCosts(tx, lines.flatMap((l) => (l.materialKey ? [l.materialKey] : [])));
  let changesAPrice = false;
  let replacesKnownCost = false;
  const prices = lines.map((l) => {
    const known = l.materialKey ? costs.get(l.materialKey) ?? null : null;
    const own = l.saved !== undefined ? l.saved : known?.kind === "estimated" ? known.unitCost : null;
    if (l.posted === undefined || samePrice(l.posted, own)) return own;
    // The known cost sent back, or a new line left blank: nothing was typed.
    if (own === null && isKnownCost(l.posted, known)) return null;
    if (l.saved === undefined && l.posted === null) return own;
    changesAPrice = true;
    if (known) replacesKnownCost = true;
    return l.posted;
  });
  if (changesAPrice && !(await hasPriceRightNow(tx, context, "job_card"))) throw new PricePermissionChangedError();
  if (replacesKnownCost && !mayReplaceKnownCost(context)) throw new PricePermissionChangedError(KNOWN_COST_MESSAGE);
  return prices;
}

export const KNOWN_COST_MESSAGE = "The cost of a material on this Job Card is now recorded in Inventory, so its price cannot be changed here. Check the latest prices and save again.";

const isKnownCost = (posted: number | null, known: KnownUnitCost | null) => known !== null && posted !== null && samePrice(posted, known.unitCost);

/**
 * The older Job Card material rows (work_order_materials) also count in the
 * Job Card cost. A priced new row, or a different price on a saved one, needs
 * the same right as any other Job Card price.
 */
export async function assertMayPriceMaterialRows(
  tx: BackendTransaction,
  context: CurrentUserContext,
  next: Array<{ material_name: string; unit_price: number }>,
  saved: Array<{ material_name: string; unit_price: unknown }>
): Promise<void> {
  const changesAPrice = next.some((row) => {
    const same = saved.filter((s) => s.material_name === row.material_name);
    return same.length === 0 ? row.unit_price !== 0 : !same.some((s) => samePrice(Number(s.unit_price), row.unit_price));
  });
  if (changesAPrice && !(await hasPriceRightNow(tx, context, "job_card"))) throw new PricePermissionChangedError();
}

/** Lines ticked "Use this price for future Job Cards" (only when a price is known). */
export function defaultRequests(
  lines: Array<{ key: string | null | undefined; name: string; price: number | null; useAsDefault: boolean; expected: number | null }>
): DefaultPriceRequest[] {
  return lines.flatMap((l) => (l.useAsDefault && l.key && l.price !== null ? [{ key: l.key, name: l.name, price: l.price, expected: l.expected }] : []));
}
