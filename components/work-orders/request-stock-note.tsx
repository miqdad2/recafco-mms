import type { RequestItemFact } from "@/lib/backend/parts-requests/correction-state";

const fmt = (n: number) => String(Math.round(n * 1000) / 1000);

/** "In stock: 20 LITER" — and a warning when the request uses another unit. Units are never converted. */
export function requestStockNote(item: Pick<RequestItemFact, "unit" | "onHand" | "otherUnitOnly">): string | null {
  if (item.onHand.length === 0) return null;
  const stock = item.onHand.map((u) => `${fmt(u.quantity)} ${u.unit}`).join(", ");
  return item.otherUnitOnly
    ? `In stock: ${stock}. This request is in ${item.unit || "another unit"} — ${item.onHand[0].unit} and ${item.unit || "the requested unit"} are not the same. Check which unit is right.`
    : `In stock: ${stock}.`;
}
