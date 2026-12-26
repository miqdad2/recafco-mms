import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { getDefaultJobCardPrices, type DefaultPriceRequest } from "@/lib/backend/material-prices/default-prices";
import { hasPriceRightNow, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { samePrice } from "@/lib/store/default-price";

// The Job Card price of each posted material line, decided by the server
// inside the saving transaction.
//
// With the right to edit Job Card prices, a posted price is saved as typed
// (blank = unknown). Without it, a posted price is accepted only when it is
// the price the line would get anyway; anything else refuses the whole save.
// A line whose price was not posted gets its saved price (existing line) or
// the material's Default Job Card Price (new Inventory line).

export type PostedLinePrice = {
  /** Inventory material key of a NEW inventory line; null for a manual line or an existing one. */
  newMaterialKey: string | null;
  /** The saved price of an existing line; undefined = a new line. */
  saved: number | null | undefined;
  /** undefined = not posted. */
  posted: number | null | undefined;
};

/** The price to save on each line, in order. */
export async function decideLinePrices(tx: BackendTransaction, context: CurrentUserContext, lines: PostedLinePrice[]): Promise<Array<number | null>> {
  if (lines.length === 0) return [];
  const defaults = await getDefaultJobCardPrices(tx, lines.flatMap((l) => (l.saved === undefined && l.newMaterialKey ? [l.newMaterialKey] : [])));
  let changesAPrice = false;
  const prices = lines.map((l) => {
    const own = l.saved !== undefined ? l.saved : l.newMaterialKey ? defaults.get(l.newMaterialKey) ?? null : null;
    if (l.posted === undefined || samePrice(l.posted, own)) return own;
    changesAPrice = true;
    return l.posted;
  });
  if (changesAPrice && !(await hasPriceRightNow(tx, context, "job_card"))) throw new PricePermissionChangedError();
  return prices;
}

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
