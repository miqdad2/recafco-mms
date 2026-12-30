import "server-only";

import type { Prisma } from "@prisma/client";
import { z } from "zod";

import type { CurrentUserContext } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { withBackendTransaction } from "@/lib/backend/shared/transaction";
import { assertActiveUser } from "@/lib/backend/security/guards";
import { AppError } from "@/lib/errors/app-error";
import { exactLineTotal, resolvePurchaseCost, type PurchaseCost } from "@/lib/materials/purchase-cost";
import { resolveReceiptCost, type ReceiptAmountChoice } from "@/lib/materials/receipt-amount";
import { hasPriceRightNow, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import { lockGeneralInventoryRequest } from "@/lib/backend/general-inventory-requests/price-verification";
import { decideReceiptPrice, requestPriceState, VERIFY_PRICE_FIRST_MESSAGE } from "@/lib/materials/receipt-price";
import { canConfirmReceiptAmounts, canEnterMaterialRequestPrice, isManagerRole } from "@/lib/security/permissions";
import { samePrice } from "@/lib/store/default-price";
import { pricePerPurchaseUnit, type PriceBasis } from "@/lib/materials/request-pricing";
import {
  buildBalanceKey,
  canManageOfflineInventory,
  getMaterialUnitSetupByKey,
  getOfflineInventoryBalance,
  getOfflineInventoryMaterialByKey,
  literalText,
  searchOfflineInventoryMaterials,
  unitSetupFromSettings
} from "@/lib/store/offline-inventory-data";
import { OTHER_CATEGORY, type StockStatus } from "@/components/store/offline-inventory-types";
import { emitRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import { assertNoReceiptAroundApproval } from "@/lib/backend/store/job-card-stock-guard";

// Materials Request Type Selection Flow Unit 10G.58.
//
// Deliberately separate from lib/backend/parts-requests — see the schema
// comment above the general_inventory_requests model in prisma/schema.prisma
// for why. Nothing in this file reads or writes parts_requests,
// work_orders, or any Job Card materials table; the Receive action below
// writes to offline_inventory_movements, the same ledger table Offline
// Inventory Control's own "Receive Material" action and the Job Card
// Materials Request "Receive Materials" action both already use — Received
// stock always flows through that one ledger in this codebase, never
// inventory_movements/parts.current_stock (that system is purchase-request
// specific and its movement_type CHECK constraint doesn't even accept a
// "Received" value).

// Materials Request Existing-vs-New Material and Unit Conversion UX Fix —
// `quantity`/`unit` are the requested quantity and the Request / Issue Unit
// (what maintenance needs and the store issues in). purchaseUnit/
// conversionQuantity are only set when the supplier sells the item in a
// different unit ("1 purchaseUnit = conversionQuantity unit", e.g.
// 1 BARREL = 200 LITER); the pair is either both present or both absent
// (superRefine below). inventoryMaterialKey is the Offline Inventory
// identity the row was linked to, if any — re-verified server-side in
// createGeneralInventoryRequest, never trusted as-is. unit has no default:
// an unselected unit is a validation error, never a silent PCS.
const generalRequestItemSchema = z
  .object({
    materialName: z.string().trim().min(1, "Material name is required."),
    description: z.string().trim().optional(),
    // Purchase-first: quantity is the Requested Purchase Qty, in
    // purchaseUnit; unit is the Stock Unit.
    quantity: z.number().positive("Enter requested purchase quantity."),
    purchaseUnit: z.string().trim().min(1, "Select purchase unit."),
    unit: z.string().trim().min(1, "Select stock unit."),
    conversionQuantity: z.number().positive("Enter how many stock units are inside 1 purchase unit.").optional(),
    unitPrice: z.number().min(0, "Estimated unit price must be 0 or greater.").optional(),
    priceBasis: z.enum(["purchase_unit", "stock_unit"]).optional(),
    // The total printed on the purchase document and which amount is right
    // when it differs from quantity × price.
    printedTotal: z.number("Total for this item on the PO must be a number in KWD.").positive("Total for this item on the PO must be greater than 0.").optional(),
    amountChoice: z.enum(["printed", "calculated"]).optional(),
    supplier: z.string().trim().optional(),
    remarks: z.string().trim().optional(),
    inventoryMaterialKey: z.string().trim().optional(),
    // Manager / Super Admin override: request a material that is not in
    // Inventory (one unit, no conversion). Ignored for anyone else.
    unlinkedOverride: z.boolean().optional()
  })
  .superRefine((item, ctx) => {
    // Re-checked against the existing material's own unit in
    // createGeneralInventoryRequest, since that unit wins over the form's.
    if (!sameUnit(item.purchaseUnit, item.unit) && item.conversionQuantity === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Enter how many stock units are inside 1 purchase unit.",
        path: ["conversionQuantity"]
      });
    }
    if (item.unitPrice !== undefined && !item.priceBasis) {
      ctx.addIssue({
        code: "custom",
        message: "Select whether price is per purchase unit or per stock unit.",
        path: ["priceBasis"]
      });
    }
  });

export const createGeneralInventoryRequestSchema = z.object({
  purpose: z.string().trim().min(1, "Purpose / reason is required."),
  remarks: z.string().trim().optional(),
  department: z.string().trim().optional(),
  location: z.string().trim().optional(),
  items: z.array(generalRequestItemSchema).min(1, "At least one item is required.")
});

export type CreateGeneralInventoryRequestInput = z.infer<typeof createGeneralInventoryRequestSchema>;

export type ReceiveGeneralInventoryRequestInput = {
  requestId: string;
  // Goods still to come: a new request for them, unless this is set.
  closeRemaining?: boolean;
  // invoiceAmount: the line amount printed on the invoice. amountChoice is
  // required when it differs from the expected amount, and for a quantity
  // that differs from the order (lib/materials/receipt-amount.ts).
  items: Array<{
    itemId: string;
    receivedQuantity: number;
    receivedUnitPrice?: number;
    invoiceAmount?: number;
    amountChoice?: ReceiptAmountChoice;
  }>;
};

// Task 11: identical gate to Materials Request creation (parts_requests.create)
// — "Users who can create material requests can create General Inventory
// requests," no new permission introduced.
export function assertCanCreateGeneralInventoryRequest(context: CurrentUserContext) {
  assertActiveUser(context);
  if (context.role?.slug === "super_admin") return;
  if (context.permissions.includes("parts_requests.create")) return;
  if (context.permissions.includes("work_orders.manage")) return;
  throw new AppError("You do not have permission to create materials requests.", { code: "FORBIDDEN" });
}

// Task 11: "Receiving into inventory should follow the existing inventory
// receive permission" — this action writes offline_inventory_movements
// rows exactly like Offline Inventory Control's own Receive Material
// action, so it reuses that action's own gate rather than inventing a new
// permission concept.
export function assertCanReceiveGeneralInventoryRequest(context: CurrentUserContext) {
  assertActiveUser(context);
  if (canManageOfflineInventory(context)) return;
  throw new AppError("You do not have permission to receive materials into inventory.", { code: "FORBIDDEN" });
}

// Add New Material → Save & Receive: the user must be able to
// open Materials Requests, create one and receive it. Each step still checks
// its own permission.
export function canStartMaterialReceipt(context: CurrentUserContext): boolean {
  if (!canManageOfflineInventory(context)) return false;
  if (context.role?.slug === "super_admin") return true;
  return (
    context.permissions.includes("parts_requests.view") &&
    (context.permissions.includes("parts_requests.create") || context.permissions.includes("work_orders.manage"))
  );
}

async function nextGeneralInventoryRequestNumber(tx: BackendTransaction): Promise<string> {
  const row = await tx.numbering_sequences.upsert({
    where: { key: "general_inventory_request" },
    create: { key: "general_inventory_request", current_value: 1 },
    update: { current_value: { increment: 1 } }
  });
  return `REC/MAT/GEN/${String(row.current_value).padStart(4, "0")}`;
}

export type OpenMaterialRequest = { id: string; requestNumber: string | null; quantity: number; unit: string; date: string };

// Requests still waiting for this material, including one written with its
// plain name before it was in Inventory.
export async function findOpenRequestsForMaterial(db: typeof prisma | BackendTransaction, material: { key: string; name: string }): Promise<OpenMaterialRequest[]> {
  const rows = await db.general_inventory_request_items.findMany({
    where: {
      request: { status: "Pending" },
      OR: [{ inventory_material_key: material.key }, { inventory_material_key: null, material_name: { equals: literalText(material.name), mode: "insensitive" } }]
    },
    orderBy: { created_at: "desc" },
    take: 5,
    select: { quantity_requested: true, unit: true, request: { select: { id: true, request_number: true, created_at: true } } }
  });
  return rows.map((r) => ({
    id: r.request.id,
    requestNumber: r.request.request_number,
    quantity: Number(r.quantity_requested),
    unit: r.unit,
    date: r.request.created_at.toISOString()
  }));
}

export type MaterialsRequestInventoryMatch = {
  key: string;
  display_name: string;
  part_number: string | null;
  ss_rec_code: string | null;
  unit: string;
  balance: number;
  stock_status: StockStatus;
  // The material's Inventory unit setup (null = bought in `unit`, 1:1).
  purchase_unit: string | null;
  conversion_quantity: number | null;
};

// Existing-material autocomplete for the New Materials Request item rows —
// searches Offline Inventory by material name, part number, and SS Rec.
// Code (searchOfflineInventoryMaterials already matches all three). Same
// gate as creating the request itself. Never returns cost: the search is
// run without cost permission regardless of the viewer, since the row only
// needs name/balance/unit/status. Stock status follows
// getOfflineInventoryBalance()'s Negative / Out of Stock / Low Stock / OK
// rules; "Review Required" (a store-wide unit-mismatch scan) is not
// computed for a top-10 suggestion list.
export async function searchInventoryMaterialsForRequest(
  context: CurrentUserContext,
  query: string
): Promise<MaterialsRequestInventoryMatch[]> {
  assertCanCreateGeneralInventoryRequest(context);

  return toRequestMatches(await searchOfflineInventoryMaterials({ query, limit: 10 }));
}

// One known material, for a request opened with it already selected
// (?material=<key>). null when the key no longer resolves or is archived.
export async function getInventoryMaterialForRequest(
  context: CurrentUserContext,
  key: string
): Promise<MaterialsRequestInventoryMatch | null> {
  assertCanCreateGeneralInventoryRequest(context);
  const material = await getOfflineInventoryMaterialByKey(key);
  if (!material) return null;
  const { balanceItems } = await getOfflineInventoryBalance();
  const item = balanceItems.find((b) => b.key === material.key);
  return item ? (await toRequestMatches([item]))[0] : null;
}

async function toRequestMatches(
  matches: { key: string; display_name: string; part_number: string | null; ss_rec_code: string | null; unit: string; balance: number }[]
): Promise<MaterialsRequestInventoryMatch[]> {
  if (matches.length === 0) return [];

  const settingsRows = await prisma.inventory_material_settings.findMany({
    select: {
      part_id: true,
      manual_material_name: true,
      unit: true,
      minimum_stock_quantity: true,
      purchase_unit: true,
      conversion_quantity: true
    }
  });
  const unitSetupByKey = new Map(settingsRows.map((s) => [buildBalanceKey(s), unitSetupFromSettings(s)]));
  const minimumByKey = new Map(
    settingsRows.map((s) => [buildBalanceKey(s), s.minimum_stock_quantity !== null ? Number(s.minimum_stock_quantity) : null])
  );

  return matches.map((m) => {
    const minimum = minimumByKey.get(m.key) ?? null;
    const isLowStock = minimum !== null ? m.balance <= minimum : m.balance === 1;
    const stock_status: StockStatus =
      m.balance < 0 ? "negative" : m.balance === 0 ? "out_of_stock" : isLowStock ? "low_stock" : "ok";
    return {
      key: m.key,
      display_name: m.display_name,
      part_number: m.part_number,
      ss_rec_code: m.ss_rec_code,
      unit: m.unit,
      balance: m.balance,
      stock_status,
      purchase_unit: unitSetupByKey.get(m.key)?.purchase_unit ?? null,
      conversion_quantity: unitSetupByKey.get(m.key)?.conversion_quantity ?? null
    };
  });
}

function sameUnit(a: string, b: string) {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export class OpenRequestExistsError extends AppError {
  readonly requests: OpenMaterialRequest[];
  constructor(requests: OpenMaterialRequest[]) {
    super("This material already has an open request.", { code: "CONFLICT" });
    this.requests = requests;
    this.name = "OpenRequestExistsError";
  }
}

export async function createGeneralInventoryRequest(
  context: CurrentUserContext,
  input: CreateGeneralInventoryRequestInput,
  // submissionId: the same save sent twice returns the first request.
  // refuseIfOpen: checked under the material's lock, so two saves at the same
  // moment cannot both create a request.
  options: { submissionId?: string; refuseIfOpen?: { key: string; name: string } } = {}
) {
  assertCanCreateGeneralInventoryRequest(context);

  const requester = await prisma.profiles.findUnique({
    where: { id: context.userId },
    select: { full_name: true }
  });

  // A posted price is never dropped quietly: the whole request is refused
  // unless the requester may price requests at the moment it is saved
  // (checked in the transaction below).
  const hasPrices = input.items.some((item) => item.unitPrice !== undefined || item.printedTotal !== undefined);

  // Existing-vs-new is decided here, not by the form: a posted material key
  // counts only if it still resolves to an Offline Inventory material, and
  // then the material's own name and unit win over whatever was typed. A
  // key that no longer resolves falls back to a plain New Material Request.
  // Read-only lookups — submitting a request never writes a movement or
  // registers a material.
  const itemRows = await Promise.all(
    input.items.map(async (item) => {
      const existing = await getOfflineInventoryMaterialByKey(item.inventoryMaterialKey);
      // Inventory-First Material Request Workflow: Inventory is the source
      // of truth for units. A linked material's Stock Unit is its own unit
      // and its Purchase Unit / conversion come from its Inventory unit
      // setup — whatever the form posted for them is ignored. A material
      // not in Inventory is refused unless a Manager / Super Admin chose the
      // override, and then it is one plain unit with no conversion.
      let stockUnit: string;
      let purchaseUnit: string;
      let conversion: number | null;
      if (existing) {
        const setup = await getMaterialUnitSetupByKey(existing.key);
        stockUnit = existing.unit;
        purchaseUnit = setup.purchase_unit ?? existing.unit;
        conversion = setup.purchase_unit ? setup.conversion_quantity : null;
      } else if (item.unlinkedOverride && isManagerRole(context)) {
        stockUnit = item.unit;
        purchaseUnit = item.unit;
        conversion = null;
      } else {
        throw new AppError(
          `"${item.materialName}" is not in Inventory. Add this material in Inventory first, then create the request.`,
          { code: "BAD_REQUEST" }
        );
      }
      const unitsDiffer = conversion !== null && !sameUnit(purchaseUnit, stockUnit);
      const priced = item.unitPrice !== undefined && item.priceBasis !== undefined;
      // One unit: the two bases are the same thing.
      const basis = priced ? (unitsDiffer ? item.priceBasis! : "purchase_unit") : null;
      const quantity = Math.round(item.quantity * 100) / 100;
      const order = item.printedTotal === undefined ? null : orderFigures(item, quantity, conversion, basis);
      // quantity_requested/unit = the purchase side (what Receive expects,
      // 2 decimals); request_quantity/request_unit = the calculated stock
      // side. unit_price stays per purchase unit — Receive and the
      // generated unit_cost/total_price columns depend on that — so a
      // per-stock-unit price is converted (1.200 KWD/PCS × 9 = 10.800
      // KWD/BOX); entered_unit_price/price_basis keep what was typed.
      return {
        material_name: existing?.display_name ?? item.materialName,
        description: item.description || null,
        quantity_requested: quantity,
        unit: unitsDiffer ? purchaseUnit : stockUnit,
        unit_price: order ? order.unitPrice : priced ? pricePerPurchaseUnit(item.unitPrice!, basis!, conversion ?? 1) : null,
        entered_unit_price: order ? order.enteredPrice : priced ? item.unitPrice! : null,
        price_basis: order ? (basis ?? "purchase_unit") : basis,
        printed_total: order?.printedTotal ?? null,
        amount_choice: order?.choice ?? null,
        supplier: item.supplier || null,
        remarks: item.remarks || null,
        inventory_unit: unitsDiffer ? stockUnit : null,
        conversion_quantity: conversion,
        inventory_material_key: existing?.key ?? null,
        inventory_part_id: existing?.part_id ?? null,
        request_unit: stockUnit,
        request_quantity: item.quantity * (conversion ?? 1)
      };
    })
  );

  const result = await withBackendTransaction(context.userId, async (tx) => {
    if (hasPrices && !(await hasPriceRightNow(tx, context, "request"))) throw new PricePermissionChangedError();
    if (options.refuseIfOpen) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`material-request:${options.refuseIfOpen.key}`}, 0))`;
    if (options.submissionId) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`material-request:${options.submissionId}`}, 0))`;
      const saved = await tx.general_inventory_requests.findUnique({
        where: { client_submission_id: options.submissionId },
        select: { id: true, request_number: true, status: true, requested_by_id: true }
      });
      if (saved && saved.requested_by_id !== context.userId) throw new AppError("This form was already used. Refresh and try again.", { code: "CONFLICT" });
      if (saved) return { ...saved, replayed: true };
    }
    if (options.refuseIfOpen) {
      const open = await findOpenRequestsForMaterial(tx, options.refuseIfOpen);
      if (open.length > 0) throw new OpenRequestExistsError(open);
    }
    const authorizedAt = new Date();
    const requestNumber = await nextGeneralInventoryRequestNumber(tx);

    const request = await tx.general_inventory_requests.create({
      data: {
        request_number: requestNumber,
        purpose: input.purpose,
        remarks: input.remarks || null,
        department: input.department || null,
        location: input.location || null,
        requested_by_id: context.userId,
        requested_by_name: requester?.full_name ?? null,
        status: "Pending",
        client_submission_id: options.submissionId ?? null
      },
      select: { id: true, request_number: true, status: true }
    });

    await tx.general_inventory_request_items.createMany({
      data: itemRows.map((row) => ({
        request_id: request.id,
        ...row,
        ...(row.unit_price !== null
          ? { authorized_unit_price: row.unit_price, price_authorized_by: context.userId, price_authorized_at: authorizedAt }
          : {})
      }))
    });

    return { ...request, replayed: false };
  });

  if (!result.replayed) await emitRealtimeEvent({
    eventType: REALTIME_EVENTS.MATERIALS_REQUEST_CREATED,
    entityType: "general_inventory_request",
    entityId: result.id,
    actorProfileId: context.userId
  });

  return { id: result.id, requestNumber: result.request_number, status: result.status };
}

/** The order total of a line when it is not simply quantity × unit price; null otherwise. */
export function requestOrderTotal(item: { printed_total: unknown; amount_choice: string | null }): number | null {
  return item.amount_choice === "printed" && item.printed_total != null ? Number(item.printed_total) : null;
}

// Quantity, unit price and printed total of one request line. Without a unit
// price, the price per unit follows from the total (3 decimals, for display);
// the cost is always taken from the total itself.
function orderFigures(
  item: { materialName: string; unitPrice?: number; printedTotal?: number; amountChoice?: "printed" | "calculated" },
  quantity: number,
  conversion: number | null,
  basis: PriceBasis | null
): { unitPrice: number; enteredPrice: number; printedTotal: number; choice: "printed" | "calculated" } {
  const figures = resolvePurchaseCost({
    quantity: String(quantity),
    unitPrice: item.unitPrice === undefined ? "" : String(item.unitPrice),
    printedTotal: String(item.printedTotal),
    choice: item.amountChoice ?? null,
    conversion: conversion === null ? "" : String(conversion),
    priceBasis: basis ?? undefined
  });
  if (!figures.ok) throw new AppError(`${item.materialName}: ${figures.error}`, { code: "BAD_REQUEST" });
  const { unitPrice, printedTotal, choice } = figures.cost;
  const enteredPrice = unitPrice ?? Math.round((printedTotal! / quantity) * 1000) / 1000;
  return { unitPrice: pricePerPurchaseUnit(enteredPrice, basis ?? "purchase_unit", conversion ?? 1), enteredPrice, printedTotal: printedTotal!, choice: choice! };
}

const REMAINING_REQUESTED_ACTION = "general_inventory_request.remaining_requested";
const REMAINING_REMARK = "Remaining delivery of ";

/**
 * For a request that holds the rest of a partly received order: the total of
 * the whole first order, per line, so that it is never charged again on a
 * later delivery. Empty for any other request.
 */
export async function getOriginalOrderTotals(
  db: Pick<BackendTransaction, "audit_logs" | "general_inventory_requests">,
  request: { id: string; remarks: string | null; items: Array<{ id: string; material_name: string; unit: string; inventory_material_key: string | null }> }
): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  if (!request.remarks?.startsWith(REMAINING_REMARK)) return totals;
  let id = request.id;
  // Each partial delivery adds one step back to the first order.
  for (let step = 0; step < 30; step++) {
    const link = await db.audit_logs.findFirst({
      where: { action: REMAINING_REQUESTED_ACTION, metadata: { path: ["follow_up_request_id"], equals: id } },
      select: { entity_id: true }
    });
    if (!link?.entity_id) break;
    const earlier = await db.general_inventory_requests.findUnique({ where: { id: link.entity_id }, include: { items: true } });
    if (!earlier) break;
    for (const item of request.items) {
      const same = earlier.items.filter((i) => i.material_name === item.material_name && i.unit === item.unit && i.inventory_material_key === item.inventory_material_key);
      if (same.length !== 1 || same[0].unit_price === null) continue;
      totals.set(item.id, requestOrderTotal(same[0]) ?? exactLineTotal(Number(same[0].quantity_requested), Number(same[0].unit_price)));
    }
    id = earlier.id;
  }
  return totals;
}

export async function receiveGeneralInventoryRequest(
  context: CurrentUserContext,
  input: ReceiveGeneralInventoryRequestInput
) {
  assertCanReceiveGeneralInventoryRequest(context);

  if (!input.items.length) {
    throw new AppError("No items to receive.", { code: "BAD_REQUEST" });
  }
  if (input.items.some((item) => !Number.isFinite(item.receivedQuantity) || item.receivedQuantity <= 0)) {
    throw new AppError("Received quantity must be greater than 0 for every item.", { code: "BAD_REQUEST" });
  }

  // Which price becomes stock cost: lib/materials/receipt-price.ts. A posted
  // price the receiver may not enter refuses the whole receipt.
  const hasPostedPrice = input.items.some((item) => item.receivedUnitPrice !== undefined);
  const maySee = canEnterMaterialRequestPrice(context);
  const hasPostedAmount = input.items.some((item) => item.invoiceAmount !== undefined || item.amountChoice !== undefined);

  // Rows linked to an existing Offline Inventory material receive against
  // that exact identity. Resolved up front (read-only) from the keys saved
  // on the request; a key that no longer resolves leaves that row on the
  // typed-name path below.
  const linkedKeys = await prisma.general_inventory_request_items.findMany({
    where: { request_id: input.requestId, inventory_material_key: { not: null } },
    select: { id: true, inventory_material_key: true }
  });
  const linkedMaterialByItemId = new Map(
    await Promise.all(
      linkedKeys.map(async (row) => [row.id, await getOfflineInventoryMaterialByKey(row.inventory_material_key)] as const)
    )
  );

  const result = await withBackendTransaction(context.userId, async (tx) => {
    await lockGeneralInventoryRequest(tx, input.requestId);
    const request = await tx.general_inventory_requests.findUnique({
      where: { id: input.requestId },
      include: { items: true }
    });
    if (!request) throw new AppError("General Inventory Request not found.", { code: "NOT_FOUND" });
    if (request.status !== "Pending") {
      throw new AppError("This request has already been received or cancelled.", { code: "CONFLICT" });
    }

    // Task 6: first version requires a full receive — every item on the
    // request must be included in this one confirm action.
    const itemById = new Map(request.items.map((i) => [i.id, i]));
    if (input.items.length !== request.items.length || input.items.some((row) => !itemById.has(row.itemId))) {
      throw new AppError("All items on this request must be received together.", { code: "BAD_REQUEST" });
    }

    const mayEdit = hasPostedPrice && (await hasPriceRightNow(tx, context, "receipt"));
    // The amount of a delivery is copied from its invoice, so the right to
    // price requests is enough. Either check re-reads the live permissions.
    const mayConfirmAmounts =
      canConfirmReceiptAmounts(context) &&
      ((await hasPriceRightNow(tx, context, "request")) || (await hasPriceRightNow(tx, context, "receipt")));
    if (hasPostedAmount && !mayConfirmAmounts) throw new PricePermissionChangedError();
    const originalTotals = hasPostedAmount ? await getOriginalOrderTotals(tx, request) : null;
    const now = new Date();
    const remaining: Array<{ item: (typeof request.items)[number]; quantity: number; amount: number | null }> = [];
    for (const row of input.items) {
      const item = itemById.get(row.itemId)!;

      // Task 9: no conversion -> movement is in the purchase unit, exactly
      // the received quantity. Conversion enabled -> movement quantity is
      // scaled to the inventory unit (received purchase qty * conversion),
      // and the reference records the original purchase qty/unit too, since
      // the movement's own quantity/unit no longer show that directly.
      const linked = linkedMaterialByItemId.get(item.id) ?? null;
      const conversionQty = item.conversion_quantity ? Number(item.conversion_quantity) : null;
      // A linked row's movement is always in the material's own stored
      // unit (which is what the request's Request / Issue Unit was taken
      // from), so it lands on the same balance identity.
      const movementUnit = linked ? linked.unit : conversionQty ? (item.inventory_unit ?? item.unit) : item.unit;
      const movementQuantity = conversionQty ? row.receivedQuantity * conversionQty : row.receivedQuantity;
      const reference = conversionQty
        ? `${request.request_number} — ${row.receivedQuantity} ${item.unit} received`
        : request.request_number;

      // Inventory Cost and Stock Value Foundation Unit 10G.61, Task 4 — the
      // received unit price (typed by a receiver with the right, else the
      // request's verified price, else unknown), converted into the INVENTORY unit's cost when conversion is
      // enabled (25.000 KWD/BARREL ÷ 200 LITER/BARREL = 0.125 KWD/LITER),
      // left as-is otherwise. total_cost always = movementQuantity (already
      // in the inventory unit) * movementUnitCost, so it's consistent with
      // whatever unit the movement itself is recorded in.
      const requestPrice = item.unit_price !== null ? Number(item.unit_price) : null;
      const authorizedPrice = item.authorized_unit_price != null ? Number(item.authorized_unit_price) : null;
      const priceState = requestPriceState(requestPrice, authorizedPrice);
      const decision = decideReceiptPrice({
        requestPrice,
        state: priceState,
        posted: row.receivedUnitPrice,
        mayEdit,
        maySee
      });
      if (!decision.ok) {
        // A priced request nobody confirmed waits for Verify Price; the
        // whole receipt rolls back.
        if (decision.reason === "verify_first") throw new AppError(VERIFY_PRICE_FIRST_MESSAGE, { code: "CONFLICT" });
        throw new PricePermissionChangedError();
      }
      const actualUnitPrice = decision.price;
      const orderedQuantity = Number(item.quantity_requested);
      // The order total counts only at the order's own price.
      const orderTotal = decision.source === "request" ? requestOrderTotal(item) : null;
      // An invoice line amount that differs from the expected amount is used
      // only when the receiver confirmed it; the unit cost is then the
      // confirmed total ÷ stock quantity, so the two stay consistent. A
      // receiver who may not see or enter amounts cannot confirm one: the
      // request's verified price is used for what arrived, as before.
      const cost = resolveReceiptCost({
        receivedQuantity: row.receivedQuantity,
        conversion: conversionQty,
        unitPrice: actualUnitPrice,
        order: { quantity: orderedQuantity, total: orderTotal },
        invoiceAmount: row.invoiceAmount,
        choice: row.amountChoice,
        originalTotal: originalTotals?.get(item.id),
        confirmPartial: mayConfirmAmounts
      });
      if (!cost.ok) throw new AppError(`${item.material_name}: ${cost.error}`, { code: "BAD_REQUEST" });
      const { unitCost: movementUnitCost, totalCost } = cost;
      const stillToCome = Math.round((orderedQuantity - row.receivedQuantity) * 100) / 100;
      if (stillToCome > 0) {
        const left = orderTotal !== null && totalCost !== null ? Math.round((orderTotal - totalCost) * 1000) / 1000 : null;
        remaining.push({ item, quantity: stillToCome, amount: left !== null && left > 0 ? left : null });
      }

      await assertNoReceiptAroundApproval(tx, context, {
        part_id: linked?.part_id ?? null,
        manual_material_name: linked ? linked.manual_material_name : item.material_name,
        unit: movementUnit
      });
      const movement = await tx.offline_inventory_movements.create({
        data: {
          movement_type: "RECEIVED",
          movement_date: now,
          // Linked row: the existing material's own identity and metadata
          // (so its part number / SS Rec. Code / category are not lost on
          // the balance view, which reads them from the latest movement).
          // Unlinked row: unchanged — the typed name is received as a
          // manual material, which is how a new material first enters
          // Offline Inventory.
          part_id: linked?.part_id ?? null,
          manual_material_name: linked ? linked.manual_material_name : item.material_name,
          manual_part_number: linked?.manual_part_number ?? null,
          ss_rec_code: linked?.ss_rec_code ?? null,
          category: linked?.category ?? OTHER_CATEGORY,
          quantity: movementQuantity,
          unit: movementUnit,
          reference_number: reference,
          purpose: request.purpose,
          remarks: item.remarks,
          unit_cost: movementUnitCost,
          total_cost: totalCost,
          created_by: context.userId
        }
      });

      await tx.general_inventory_request_items.update({
        where: { id: item.id },
        data: {
          received_quantity: row.receivedQuantity,
          received_unit_price: actualUnitPrice
        }
      });

      if (cost.confirmed) {
        const { calculated, invoice, difference, choice } = cost.confirmed;
        await tx.audit_logs.create({
          data: {
            actor_id: context.userId,
            action: "general_inventory_request.receipt_amount_confirmed",
            entity_type: "general_inventory_request",
            entity_id: request.id,
            summary: `${choice === "invoice" ? "Invoice amount" : "Calculated amount"} ${(choice === "invoice" ? invoice! : calculated).toFixed(3)} KWD confirmed for ${item.material_name} (${request.request_number ?? request.id})`,
            metadata: {
              item_id: item.id,
              movement_id: movement.id,
              material: item.material_name,
              received_quantity: row.receivedQuantity,
              unit: item.unit,
              ordered_quantity: orderedQuantity,
              order_total: orderTotal,
              unit_price: actualUnitPrice,
              calculated_amount: calculated,
              invoice_amount: invoice,
              difference,
              confirmed: choice
            }
          }
        });
      }
      // Who entered a price at receipt, instead of the request's own.
      if (decision.source === "receiver") {
        await tx.audit_logs.create({
          data: {
            actor_id: context.userId,
            action: "general_inventory_request.receipt_price_entered",
            entity_type: "general_inventory_request",
            entity_id: request.id,
            summary: `Unit price ${actualUnitPrice!.toFixed(3)} KWD entered when receiving ${item.material_name} (${request.request_number ?? request.id})`,
            metadata: { item_id: item.id, material: item.material_name, request_unit_price: requestPrice, request_price_state: priceState, received_unit_price: actualUnitPrice }
          }
        });
      }
    }

    const updated = await tx.general_inventory_requests.update({
      where: { id: request.id },
      data: { status: "Completed", completed_at: now },
      select: { id: true, request_number: true, status: true }
    });

    const followUp = remaining.length > 0 && !input.closeRemaining ? await createRemainingRequest(tx, context, request, remaining) : null;
    if (remaining.length > 0) {
      await tx.audit_logs.create({
        data: {
          actor_id: context.userId,
          action: followUp ? REMAINING_REQUESTED_ACTION : "general_inventory_request.remaining_closed",
          entity_type: "general_inventory_request",
          entity_id: request.id,
          summary: followUp
            ? `Partial delivery of ${request.request_number ?? request.id}: the rest is on ${followUp.request_number}`
            : `Partial delivery of ${request.request_number ?? request.id}: nothing more is coming`,
          metadata: {
            follow_up_request_id: followUp?.id ?? null,
            follow_up_request_number: followUp?.request_number ?? null,
            remaining: remaining.map((r) => ({ item_id: r.item.id, material: r.item.material_name, quantity: r.quantity, unit: r.item.unit, amount: r.amount }))
          }
        }
      });
    }

    return { ...updated, followUp };
  });

  await Promise.all([
    emitRealtimeEvent({
      eventType: REALTIME_EVENTS.MATERIALS_REQUEST_SENT,
      entityType: "general_inventory_request",
      entityId: result.id,
      actorProfileId: context.userId
    }),
    emitRealtimeEvent({
      eventType: REALTIME_EVENTS.MATERIAL_LEDGER_UPDATED,
      entityType: "general_inventory_request",
      entityId: result.id,
      actorProfileId: context.userId
    })
  ]);

  return result;
}

// A request is completed by its first receipt (its status has no "partly
// received", and the earlier builds rely on that). What is still to come goes
// on a new request in the same transaction, with the same material, units and
// verified price, and the part of the confirmed order total that is left.
async function createRemainingRequest(
  tx: BackendTransaction,
  context: CurrentUserContext,
  request: Prisma.general_inventory_requestsGetPayload<{ include: { items: true } }>,
  remaining: Array<{ item: Prisma.general_inventory_request_itemsGetPayload<object>; quantity: number; amount: number | null }>
) {
  const created = await tx.general_inventory_requests.create({
    data: {
      request_number: await nextGeneralInventoryRequestNumber(tx),
      purpose: request.purpose,
      remarks: [`${REMAINING_REMARK}${request.request_number ?? "an earlier request"}.`, request.remarks].filter(Boolean).join(" "),
      department: request.department,
      location: request.location,
      requested_by_id: request.requested_by_id ?? context.userId,
      requested_by_name: request.requested_by_name ?? context.profile.full_name,
      status: "Pending"
    },
    select: { id: true, request_number: true }
  });
  await tx.general_inventory_request_items.createMany({
    data: remaining.map(({ item, quantity, amount }) => {
      // A price changed at receipt was for that delivery; the order's stays.
      const verified = item.unit_price !== null && item.authorized_unit_price !== null && samePrice(Number(item.unit_price), Number(item.authorized_unit_price));
      return {
        request_id: created.id,
        material_name: item.material_name,
        description: item.description,
        quantity_requested: quantity,
        unit: item.unit,
        unit_price: item.unit_price,
        entered_unit_price: item.entered_unit_price,
        price_basis: item.price_basis,
        supplier: item.supplier,
        remarks: item.remarks,
        inventory_unit: item.inventory_unit,
        conversion_quantity: item.conversion_quantity,
        inventory_material_key: item.inventory_material_key,
        inventory_part_id: item.inventory_part_id,
        request_unit: item.request_unit,
        request_quantity: Math.round(quantity * Number(item.conversion_quantity ?? 1) * 10000) / 10000,
        ...(amount !== null ? { printed_total: amount, amount_choice: "printed" } : {}),
        ...(verified
          ? { authorized_unit_price: item.authorized_unit_price, price_authorized_by: item.price_authorized_by, price_authorized_at: item.price_authorized_at }
          : {})
      };
    })
  });
  return created;
}

/**
 * Save & Receive: the request a delivery of one Inventory material is received
 * on, with the purchase document's figures already on it. Posts no stock.
 */
export async function startMaterialDelivery(
  context: CurrentUserContext,
  input: { materialKey: string; cost: PurchaseCost; submissionId: string; createAnother?: boolean }
): Promise<{ status: "created"; id: string } | { status: "open"; requests: OpenMaterialRequest[] }> {
  if (!canStartMaterialReceipt(context)) throw new AppError("You do not have permission to request and receive materials.", { code: "FORBIDDEN" });
  const material = await getOfflineInventoryMaterialByKey(input.materialKey);
  if (!material) throw new AppError("Material not found in Inventory.", { code: "NOT_FOUND" });
  const { quantity, unitPrice, printedTotal, choice } = input.cost;
  if (quantity === null) throw new AppError("Enter the quantity ordered.", { code: "BAD_REQUEST" });
  try {
    const request = await createGeneralInventoryRequest(
      context,
      {
        purpose: `Purchase of ${material.display_name}`,
        items: [
          {
            materialName: material.display_name,
            quantity,
            // Replaced by the material's own unit setup.
            purchaseUnit: material.unit,
            unit: material.unit,
            inventoryMaterialKey: material.key,
            ...(unitPrice !== null ? { unitPrice, priceBasis: "purchase_unit" as const } : {}),
            ...(printedTotal !== null ? { printedTotal, amountChoice: choice ?? undefined } : {})
          }
        ]
      },
      { submissionId: input.submissionId, refuseIfOpen: input.createAnother ? undefined : { key: material.key, name: material.display_name } }
    );
    return { status: "created", id: request.id };
  } catch (error) {
    if (error instanceof OpenRequestExistsError) return { status: "open", requests: error.requests };
    throw error;
  }
}
