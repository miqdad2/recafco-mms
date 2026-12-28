import "server-only";

import { z } from "zod";

import type { CurrentUserContext } from "@/lib/auth/context";
import { hasPriceRightNow, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import { assertActiveUser } from "@/lib/backend/security/guards";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { AppError } from "@/lib/errors/app-error";
import { pricePerStockUnitOf, requestPriceState } from "@/lib/materials/receipt-price";
import { emitRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import { canVerifyRequestPrices, isManagerRole } from "@/lib/security/permissions";
import { samePrice } from "@/lib/store/default-price";
import { parseMaterialUnitCost } from "@/lib/work-orders/material-cost-rules";

// Verify Price — a Maintenance Manager / Super Admin confirms (or corrects)
// the price of a pending standalone Materials Request before it is received.
// It only writes the request line's price and its authorized_* stamp: no
// stock, no quantity, no request status. A later change of price, unit or
// conversion clears the stamp (trigger in migration 20261229000000).

export const REQUEST_PRICE_VERIFIED_AUDIT_ACTION = "general_inventory_request.price_verified";

/** Takes the request row, so verifying and receiving the same request run one after the other. */
export async function lockGeneralInventoryRequest(tx: BackendTransaction, requestId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM general_inventory_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
}

export class RequestPriceStaleError extends AppError {
  constructor() {
    super("This request changed while you were checking it. Nothing was saved. Check the latest price, then confirm again.", { code: "CONFLICT" });
    this.name = "RequestPriceStaleError";
  }
}

export const verifyRequestPricesSchema = z.object({
  requestId: z.uuid(),
  items: z
    .array(
      z.object({
        itemId: z.uuid(),
        confirmedPrice: z.string(),
        // What the form was showing; anything else saved since is refused.
        shown: z.object({
          unitPrice: z.number(),
          unit: z.string(),
          inventoryUnit: z.string().nullable(),
          conversionQuantity: z.number().nullable(),
        }),
      })
    )
    .min(1)
    .max(50),
});
export type VerifyRequestPricesInput = z.infer<typeof verifyRequestPricesSchema>;

export async function verifyGeneralInventoryRequestPrices(context: CurrentUserContext, input: VerifyRequestPricesInput) {
  assertActiveUser(context);
  if (!isManagerRole(context)) {
    throw new AppError("Only the Maintenance Manager can verify request prices.", { code: "FORBIDDEN" });
  }
  // Missing cost access or a switched-off right.
  if (!canVerifyRequestPrices(context)) throw new PricePermissionChangedError();

  const prices = new Map<string, number>();
  for (const row of input.items) {
    const parsed = parseMaterialUnitCost(row.confirmedPrice);
    if (!parsed.ok || parsed.value === null) {
      throw new AppError("Enter a price of 0 or more, with up to 3 decimals, for every material.", { code: "VALIDATION_ERROR" });
    }
    prices.set(row.itemId, parsed.value);
  }

  await withBackendTransaction(context.userId, async (tx) => {
    await lockGeneralInventoryRequest(tx, input.requestId);
    if (!(await hasPriceRightNow(tx, context, "receipt", canVerifyRequestPrices))) throw new PricePermissionChangedError();

    const request = await tx.general_inventory_requests.findUnique({ where: { id: input.requestId }, include: { items: true } });
    if (!request) throw new AppError("General Inventory Request not found.", { code: "NOT_FOUND" });
    if (request.status !== "Pending") {
      throw new AppError("This request has already been received or cancelled, so its price can no longer be verified.", { code: "CONFLICT" });
    }

    // Exactly the lines still waiting, each as it was shown.
    const waiting = request.items.filter(
      (i) => requestPriceState(i.unit_price === null ? null : Number(i.unit_price), i.authorized_unit_price === null ? null : Number(i.authorized_unit_price)) === "unverified"
    );
    const shownById = new Map(input.items.map((row) => [row.itemId, row.shown]));
    if (waiting.length === 0 || shownById.size !== input.items.length || waiting.length !== shownById.size) throw new RequestPriceStaleError();

    const now = new Date();
    for (const item of waiting) {
      const shown = shownById.get(item.id);
      const original = Number(item.unit_price);
      const conversion = item.conversion_quantity === null ? null : Number(item.conversion_quantity);
      if (
        !shown ||
        !samePrice(shown.unitPrice, original) ||
        shown.unit !== item.unit ||
        shown.inventoryUnit !== item.inventory_unit ||
        shown.conversionQuantity !== conversion
      ) {
        throw new RequestPriceStaleError();
      }
      const confirmed = prices.get(item.id)!;
      const corrected = !samePrice(confirmed, original);
      await tx.general_inventory_request_items.update({
        where: { id: item.id },
        data: {
          // A correction is per purchase unit, so it is also shown that way.
          // A corrected price replaces the order total that was entered with it.
          ...(corrected ? { unit_price: confirmed, entered_unit_price: confirmed, price_basis: "purchase_unit", printed_total: null, amount_choice: null } : {}),
          authorized_unit_price: confirmed,
          price_authorized_by: context.userId,
          price_authorized_at: now,
        },
      });
      await tx.audit_logs.create({
        data: {
          actor_id: context.userId,
          action: REQUEST_PRICE_VERIFIED_AUDIT_ACTION,
          entity_type: "general_inventory_request",
          entity_id: request.id,
          summary: corrected
            ? `Price of ${item.material_name} corrected from ${original.toFixed(3)} to ${confirmed.toFixed(3)} KWD per ${item.unit} (${request.request_number ?? request.id})`
            : `Price of ${item.material_name} confirmed at ${confirmed.toFixed(3)} KWD per ${item.unit} (${request.request_number ?? request.id})`,
          metadata: {
            item_id: item.id,
            material: item.material_name,
            original_unit_price: original,
            confirmed_unit_price: confirmed,
            corrected,
            purchase_unit: item.unit,
            stock_unit: item.inventory_unit ?? item.unit,
            conversion_quantity: conversion ?? 1,
            original_price_per_stock_unit: pricePerStockUnitOf(original, conversion),
            confirmed_price_per_stock_unit: pricePerStockUnitOf(confirmed, conversion),
            original_entered_price: item.entered_unit_price === null ? null : Number(item.entered_unit_price),
            original_price_basis: item.price_basis,
            verified_by_name: context.profile.full_name,
            verified_at: now.toISOString(),
          },
        },
      });
    }
  });

  await emitRealtimeEvent({
    eventType: REALTIME_EVENTS.MATERIALS_REQUEST_UPDATED,
    entityType: "general_inventory_request",
    entityId: input.requestId,
    actorProfileId: context.userId,
  });
}

export type RequestPriceVerification = { by: string; at: Date; original: number; confirmed: number };

/** Latest Verify Price record per request line. Callers show it only to users who may see the price. */
export async function getRequestPriceVerifications(db: Pick<BackendTransaction, "audit_logs">, requestId: string): Promise<Map<string, RequestPriceVerification>> {
  const rows = await db.audit_logs.findMany({
    where: { entity_id: requestId, entity_type: "general_inventory_request", action: REQUEST_PRICE_VERIFIED_AUDIT_ACTION },
    orderBy: { created_at: "asc" },
    select: { metadata: true, created_at: true },
  });
  return new Map(
    rows.map((row) => {
      const m = row.metadata as { item_id: string; verified_by_name?: string; original_unit_price: number; confirmed_unit_price: number };
      return [m.item_id, { by: m.verified_by_name ?? "Unknown", at: row.created_at, original: m.original_unit_price, confirmed: m.confirmed_unit_price }];
    })
  );
}
