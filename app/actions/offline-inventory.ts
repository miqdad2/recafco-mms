"use server";

import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";
import { revalidatePath } from "next/cache";

import { requirePermission, requireUser } from "@/lib/auth/context";
import { assertJobCardRequestNotReturned } from "@/lib/backend/parts-requests/correction";
import { prisma } from "@/lib/db/prisma";
import { getAllDefaultJobCardPrices, getDefaultJobCardPrices } from "@/lib/backend/material-prices/default-prices";
import { assertMayTypeIssuePrice } from "@/lib/backend/material-prices/permissions";
import { PRICE_PERMISSION_CHANGED_MESSAGE, type MaterialPriceFlags } from "@/lib/permissions/material-prices";
import { getKnownUnitCosts } from "@/lib/backend/material-prices/known-costs";
import { getAllCostEstimates } from "@/lib/backend/store/cost-estimates";
import { isAmountChoice, resolvePurchaseCost, type PurchaseFigures } from "@/lib/materials/purchase-cost";
import { normalizeMaterialKey } from "@/lib/materials/normalize-material";
import { knownUnitCostOf, type KnownUnitCost } from "@/lib/store/known-cost";
import { unitCompatibility } from "@/lib/store/opening-stock-matching";
import { canCorrectInventoryCosts, canEditJobCardPrices, canEditRequestPrices, canViewCosts, canViewJobCardPrices, isManagerRole, materialPriceFlags } from "@/lib/security/permissions";
import { reversedUnitsMessage, unitsLookReversed } from "@/lib/materials/request-pricing";
import { canCreatePartsRequest } from "@/lib/parts-requests/visibility";
import { normalizeCategory, ADD_NEW_CATEGORY_VALUE } from "@/components/store/offline-inventory-types";
import { CUSTOM_UNIT_VALUE, DEFAULT_UNIT } from "@/components/store/general-inventory-units";
import { pickUploadedFile, validatePrivateFileWithOptions } from "@/lib/files/validation";
import { getFileSecuritySettings } from "@/lib/files/settings";
import { savePrivateFileThenRecord } from "@/lib/files/local-storage";
import { writeAuditLog } from "@/lib/audit/log";
import { canAddOpeningStock, OPENING_STOCK_FORBIDDEN_MESSAGE, recordOpeningStock, registerNewMaterial, type ExistingMaterial } from "@/lib/backend/store/register-material";
import { canStartMaterialReceipt, findOpenRequestsForMaterial, startMaterialDelivery, type OpenMaterialRequest } from "@/lib/backend/general-inventory-requests/service";
import { ITEM_CODE_MAX_LENGTH, itemCodeKey, normalizeDescription, normalizeItemCode } from "@/lib/store/material-master-import";
import { resolveIssuePriceInTx } from "@/lib/backend/store/issue-pricing";
import { parseIssueUnitPrice } from "@/lib/store/issue-price";
import {
  canManageOfflineInventory,
  requireOfflineInventoryManage,
  findExistingCategoryMatch,
  buildBalanceKey,
  getOfflineInventoryBalance,
  searchOfflineInventoryMaterials,
  upsertInventoryMaterialSettings,
  getOfflineInventoryMaterialByKey,
  getMaterialUnitSetupByKey,
  type OfflineInventorySearchMatch,
  getUnitCostCorrectionsFor,
} from "@/lib/store/offline-inventory-data";
import { pickInventoryPage, type InventoryPickerItem, type InventoryPickerPage, type InventoryPickerQuery } from "@/lib/store/inventory-picker";
import { emitOfflineInventoryRealtimeEvent, emitJobCardRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import { withBackendTransaction } from "@/lib/backend/shared/transaction";
import { syncPartsRequestStatusAfterFullIssueInTx } from "@/lib/backend/parts-requests/service";
import { lockJobCardForStock } from "@/lib/backend/work-orders/repository";
import { addIssuedMaterialLine } from "@/lib/backend/store/job-card-added-material";
import { lockStockSubmission, readStockSubmission, recordStockSubmission, REFRESH_FORM_MESSAGE } from "@/lib/backend/store/saved-once";
import { CLOSURE_REQUESTED_STATUS } from "@/lib/work-orders/simplified-status-display";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { assertNoReceiptAroundApproval, assertNotOverIssuing, assertReceivedOnRequest } from "@/lib/backend/store/job-card-stock-guard";
import { supersedeRequirementConfirmation } from "@/lib/backend/work-orders/closure-requirements";

export type OfflineMovementState =
  // Add New Material Category Flexibility Cleanup Task 7: `category` is only
  // ever set by addNewMaterialAction, carrying the final resolved category
  // name (which may differ in casing/spelling from what the user typed, if
  // it matched an existing category) back to the client for the success
  // message — every other action leaves it undefined, which is a no-op here
  // since the field is optional.
  // materialKey / receiveHref: Add New Material only — the saved material and,
  // after Save & Receive, where its delivery is received.
  | { ok: true; category?: string; receiptId?: string; materialKey?: string; receiveHref?: string }
  // Required Materials Inventory Matching Unit 5, Task 8: `existingMaterialKey`
  // is set only for the duplicate-material error on Add New Material / Add
  // Opening Stock, so the form can offer "View Existing" / "Receive More"
  // instead of a dead-end error message.
  // addToJobCard: Issue Material only. The material is not on the Job Card's
  // list; sending the form again with add_to_job_card adds and issues it.
  | { ok: false; error: string; existingMaterialKey?: string; existing?: ExistingMaterial & { canAddOpeningStock: boolean }; addToJobCard?: boolean }
  | null;

class NotOnJobCardError extends Error {}

function withOpeningStockRight(context: Parameters<typeof canAddOpeningStock>[0], existing: ExistingMaterial) {
  return { ...existing, canAddOpeningStock: canAddOpeningStock(context) && !existing.archived && existing.openingStock <= 0 };
}

function parseQty(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error("Quantity must be a whole number greater than 0.");
  }
  return n;
}

function parseOpeningQty(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error("Initial quantity must be a whole number greater than 0.");
  }
  return n;
}

function todayDateOnly(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
}

function toNullable(s: string): string | null {
  const v = s.trim();
  return v === "" ? null : v;
}

// Compute available balance for a specific material (server-side, always fresh).
// Exported for reuse by app/actions/phase4.ts's Materials-Request issue flow,
// which must check the same Maintenance Store ledger balance before issuing.
export async function computeBalance(opts: {
  partId: string | null;
  manualName: string | null;
  unit: string;
}): Promise<number> {
  // Exported from a "use server" file, so it is also callable directly.
  await requireUser();
  const movements = await prisma.offline_inventory_movements.findMany({
    where: opts.partId
      ? { part_id: opts.partId, deleted_at: null }
      : {
          part_id: null,
          manual_material_name: {
            equals: opts.manualName ?? "",
            mode: "insensitive",
          },
          unit: { equals: opts.unit, mode: "insensitive" },
          deleted_at: null,
        },
    select: { movement_type: true, quantity: true },
  });

  let balance = 0;
  for (const m of movements) {
    const qty = Number(m.quantity);
    if (m.movement_type === "RECEIVED" || m.movement_type === "OPENING_STOCK") balance += qty;
    else if (m.movement_type === "ISSUED") balance -= qty;
  }
  return balance;
}

// Task 11 — exact-duplicate guard, only when a reference number is supplied.
// Matches on movement type, material identity (part or manual name+part
// number+SS Rec. Code), quantity, unit, reference number, and movement date.
async function findDuplicateMovement(db: BackendTransaction, opts: {
  movementType: "RECEIVED" | "ISSUED";
  partId: string | null;
  manualName: string | null;
  manualPartNumber: string | null;
  ssRecCode: string | null;
  qty: number;
  unit: string;
  refNum: string;
  movementDate: string;
}) {
  const matFilter = opts.partId
    ? { part_id: opts.partId }
    : {
        part_id: null as null,
        manual_material_name: { equals: opts.manualName ?? "", mode: "insensitive" as const },
        manual_part_number: opts.manualPartNumber,
        ss_rec_code: opts.ssRecCode,
      };

  return db.offline_inventory_movements.findFirst({
    where: {
      movement_type: opts.movementType,
      reference_number: opts.refNum,
      quantity: opts.qty,
      unit: opts.unit,
      movement_date: new Date(opts.movementDate),
      deleted_at: null,
      ...matFilter,
    },
    select: { id: true },
  });
}

// ── Add Opening Stock ─────────────────────────────────────────────────────────

export async function addOpeningStockAction(
  _prev: OfflineMovementState,
  formData: FormData
): Promise<OfflineMovementState> {
  // Refused before anything else, and as an answer rather than a redirect, so
  // the form keeps its entries.
  const context = await requireUser();
  if (!canAddOpeningStock(context)) {
    return { ok: false, error: OPENING_STOCK_FORBIDDEN_MESSAGE };
  }

  try {
    const manualName    = toNullable(String(formData.get("manual_material_name") ?? ""));
    const category      = toNullable(String(formData.get("category") ?? ""));
    const manualPartNum = toNullable(String(formData.get("manual_part_number") ?? ""));
    const ssRecCode     = toNullable(String(formData.get("ss_rec_code") ?? ""));
    const qty           = parseOpeningQty(String(formData.get("quantity") ?? ""));
    const unit          = toNullable(String(formData.get("unit") ?? "")) ?? "PCS";
    const location      = toNullable(String(formData.get("location") ?? ""));
    const referenceNote = toNullable(String(formData.get("reference_note") ?? ""));
    const remarks       = toNullable(String(formData.get("remarks") ?? ""));

    // Both ways in — opened for an existing material, or typed here — go
    // through recordOpeningStock, which decides from the database.
    const existingKey = toNullable(String(formData.get("material_key") ?? ""));
    if (!existingKey && !manualName) {
      return { ok: false, error: "Material Name is required." };
    }
    if (!existingKey && !category) {
      return { ok: false, error: "Category is required." };
    }

    const saved = await recordOpeningStock(context, {
      material: existingKey
        ? { key: existingKey }
        : { typed: { name: manualName!, unit, category: normalizeCategory(category!), partNumber: manualPartNum, ssRecCode } },
      quantity: qty,
      movementDate: todayDateOnly(),
      location,
      reference: referenceNote,
      remarks,
    });
    if (!saved.ok) {
      const { existing, reason } = saved;
      const error = {
        recorded: `Opening stock is already recorded for this material (${existing.openingStock} ${existing.unit}). For a new delivery, use Receive Materials.`,
        archived: "This material is archived. A Super Admin can restore it from Archived Materials.",
        other_unit: `This material already exists in ${existing.unit}. Use the existing material instead of adding it in ${unit}.`,
      }[reason];
      return { ok: false, error, existingMaterialKey: existing.key, existing: withOpeningStockRight(context, existing) };
    }

    await emitOfflineInventoryRealtimeEvent(REALTIME_EVENTS.OFFLINE_INVENTORY_OPENING_STOCK_ADDED, saved.movementId, context.userId);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Failed to save." };
  }

  revalidatePath("/store/offline-inventory");
  revalidatePath("/store/offline-inventory/movements");
  return { ok: true };
}

// ── Add New Material ──────────────────────────────────────────────────────────
// Daily Actions Cleanup Task 3: registers a material in Offline Inventory
// Control directly from the daily workflow (distinct from the one-time,
// pre-go-live "Add Opening Stock" setup action above — same underlying
// OPENING_STOCK movement type, since the current model has no separate
// material-master table and balances are derived purely from movements).
// Unlike Add Opening Stock, a starting quantity of 0 is allowed here: the
// business flow is "register the material now, receive real quantity later
// with Receive Material", so a 0-quantity movement just establishes the
// material's identity (name/category/unit/part no.) without affecting balance.

// Inventory Add New Material Cost and Unit Conversion UI Unit 10G.73, Task
// 7 — Purchase Quantity itself may legitimately be fractional (e.g. "2.5
// DRUM"), and a bulk conversion (Purchase Quantity × Conversion Quantity)
// can produce a fractional Opening Inventory Quantity even from a whole
// Purchase Quantity (e.g. a conversion factor of 158.99). Replaces the
// former parseNonNegativeQty (which required a whole number) — only a
// finite, non-negative value, matching the offline_inventory_movements.
// quantity column's own Decimal(12,3) precision.
function parseNonNegativeDecimal(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (trimmed === "") return 0;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${label} must be 0 or greater.`);
  }
  return n;
}

function includesOpeningStock(formData: FormData): boolean {
  const sent = (name: string) => formData.getAll(name).map((v) => String(v).trim()).filter(Boolean);
  return sent("add_opening_stock").length > 0 || sent("purchase_unit_cost").length > 0 || sent("purchase_quantity").some((v) => Number(v) !== 0);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The purchase document's figures on Add New Material, as typed. They are
// order figures: never opening stock and never stock value.
function readPurchaseFigures(formData: FormData, conversion: number | null): PurchaseFigures {
  const text = (name: string) => String(formData.get(name) ?? "").trim();
  const choice = text("amount_choice");
  return {
    quantity: text("order_quantity"),
    unitPrice: text("order_unit_price"),
    printedTotal: text("order_total"),
    choice: isAmountChoice(choice) ? choice : null,
    conversion: conversion === null ? "" : String(conversion),
  };
}

export async function addNewMaterialAction(
  _prev: OfflineMovementState,
  formData: FormData
): Promise<OfflineMovementState> {
  const context = await requireUser();
  // Any trace of opening stock from someone who may not add it refuses the
  // whole save; it is never turned into a registration at zero.
  if (!canAddOpeningStock(context) && includesOpeningStock(formData)) {
    return {
      ok: false,
      error: `${OPENING_STOCK_FORBIDDEN_MESSAGE}${canManageOfflineInventory(context) ? " To register this material at zero, choose Register only." : ""}`,
    };
  }
  await requireOfflineInventoryManage();

  try {
    const manualName     = toNullable(String(formData.get("manual_material_name") ?? ""));
    const categoryField  = toNullable(String(formData.get("category") ?? "")) ?? "Other";
    const newCategoryRaw = String(formData.get("new_category_name") ?? "");
    const manualPartNum  = toNullable(String(formData.get("manual_part_number") ?? ""));
    const ssRecCode      = toNullable(String(formData.get("ss_rec_code") ?? ""));
    const location       = toNullable(String(formData.get("location") ?? ""));
    const userRemarks    = toNullable(String(formData.get("remarks") ?? ""));
    // Kept apart from Part Number and SS Rec. Code; stored where Edit Material
    // stores it (inventory_material_settings.item_code).
    const itemCode       = normalizeItemCode(String(formData.get("item_code") ?? "")) || null;
    if (itemCode && itemCode.length > ITEM_CODE_MAX_LENGTH) {
      return { ok: false, error: `Item Code can be at most ${ITEM_CODE_MAX_LENGTH} characters.` };
    }

    // Inventory Add New Material Cost and Unit Conversion UI Unit 10G.73,
    // Task 1/4 — Purchase Unit/Purchase Quantity/Purchase Unit Cost are the
    // "how it was bought" side; Inventory Unit is the "how it is tracked/
    // issued" side. Resolves each unit's own OTHER/CUSTOM sentinel to the
    // typed custom text, same convention as the General Inventory Request
    // form's existing GENERAL_INVENTORY_UNIT_OPTIONS/CUSTOM_UNIT_VALUE
    // pattern (reused here, not duplicated).
    const purchaseUnitField = toNullable(String(formData.get("purchase_unit") ?? "")) ?? DEFAULT_UNIT;
    const purchaseUnit =
      purchaseUnitField === CUSTOM_UNIT_VALUE
        ? toNullable(String(formData.get("custom_purchase_unit") ?? ""))
        : purchaseUnitField;
    if (!purchaseUnit) {
      return { ok: false, error: "Purchase unit is required." };
    }

    const useConversion = String(formData.get("use_conversion") ?? "") === "on";

    // Register-First and Unit Conversion UX Fix Unit, Task 1/2 — "Add
    // opening stock now" is OFF by default; the default save is a
    // register-only, zero-balance material. Purchase Quantity is only ever
    // honored when this is explicitly ON — even if a stale/tampered
    // purchase_quantity value were posted while this is off, it is ignored
    // below rather than trusted.
    const openingStockOn = String(formData.get("add_opening_stock") ?? "") === "on";

    // Registering and requesting in one save. The form no longer sends this or
    // any purchase figure: it opens the request form after registering.
    const receiveNext = String(formData.get("after_save") ?? "") === "receive";
    if (receiveNext && !canStartMaterialReceipt(context)) {
      return { ok: false, error: "You do not have permission to request and receive materials." };
    }
    if (receiveNext && openingStockOn) {
      return { ok: false, error: "A new delivery is not opening stock. Choose Register only, then Save & Receive." };
    }

    // inventoryUnit is what the form calls "Stock Unit" (the unit used for
    // inventory balance and material issue). When the purchase unit is NOT
    // different from the stock unit, it is simply the (already
    // custom-resolved) Purchase Unit — the "normal item" case, no separate
    // stock-unit input is even submitted then. Conversion direction is
    // always 1 purchaseUnit = conversionQty inventoryUnit.
    // Task 6 — when a different unit IS in use, this must be an explicit
    // choice: an empty/missing selection is a validation error, never a
    // silent fallback to PCS.
    let inventoryUnit: string | null;
    if (!useConversion) {
      inventoryUnit = purchaseUnit;
    } else {
      const inventoryUnitField = toNullable(String(formData.get("inventory_unit") ?? ""));
      inventoryUnit =
        inventoryUnitField === CUSTOM_UNIT_VALUE
          ? toNullable(String(formData.get("custom_inventory_unit") ?? ""))
          : inventoryUnitField;
      if (!inventoryUnit) {
        return { ok: false, error: "Select stock unit." };
      }
      // A conversion between a unit and itself ("1 PCS = 5 PCS") is never
      // meaningful and would silently multiply opening stock.
      if (inventoryUnit.toLowerCase() === purchaseUnit.toLowerCase()) {
        return {
          ok: false,
          error: "Stock unit is the same as purchase unit. Choose a different stock unit, or untick “Use a different stock unit”.",
        };
      }
      // Inventory-First Material Request Workflow — this unit setup is what
      // every later Materials Request reads, so a likely reversed pair
      // ("1 PCS = 9 BOX") is refused unless the user explicitly chose
      // "Keep as entered" on the form.
      if (unitsLookReversed(purchaseUnit, inventoryUnit) && String(formData.get("units_confirmed") ?? "") !== "1") {
        return { ok: false, error: reversedUnitsMessage(purchaseUnit, inventoryUnit) };
      }
    }

    // Task 1/2/8 — Purchase Quantity only has meaning (and is only
    // required) when opening stock is explicitly being added; forced to 0
    // otherwise regardless of what was posted, so the default save is
    // always a true zero-balance registration.
    const purchaseQty = openingStockOn
      ? parseNonNegativeDecimal(String(formData.get("purchase_quantity") ?? ""), "Purchase quantity")
      : 0;
    if (openingStockOn && !(purchaseQty > 0)) {
      return { ok: false, error: "Purchase quantity is required only when adding opening stock." };
    }

    // Task 8 — Conversion Quantity is required and must be greater than 0
    // whenever a different store/issue unit is in use, regardless of
    // whether opening stock is being added now — the conversion setup
    // itself is validated upfront even for a zero-balance registration.
    let conversionQty = 1;
    if (useConversion) {
      const conversionRaw = toNullable(String(formData.get("conversion_quantity") ?? ""));
      conversionQty = conversionRaw !== null ? Number(conversionRaw) : NaN;
      if (!Number.isFinite(conversionQty) || conversionQty <= 0) {
        return { ok: false, error: "Enter how many stock units are inside 1 purchase unit." };
      }
    }

    const purchase = resolvePurchaseCost(readPurchaseFigures(formData, useConversion ? conversionQty : null));
    if (!purchase.ok) return { ok: false, error: purchase.error };
    const { cost } = purchase;
    const hasCost = cost.unitCost !== null;
    if (openingStockOn && (hasCost || cost.quantity !== null)) {
      return { ok: false, error: "Purchase quantity and price belong to a delivery, not to opening stock. Clear them, or choose Register only." };
    }
    if (receiveNext && cost.quantity === null) return { ok: false, error: "Enter the quantity ordered to use Save & Receive." };
    if (hasCost && !canCorrectInventoryCosts(context)) return { ok: false, error: PRICE_PERMISSION_CHANGED_MESSAGE };
    if (hasCost && receiveNext && !canEditRequestPrices(context)) return { ok: false, error: PRICE_PERMISSION_CHANGED_MESSAGE };
    const submissionId = String(formData.get("submission_id") ?? "");
    if ((hasCost || receiveNext) && !UUID.test(submissionId)) return { ok: false, error: "This form is out of date. Refresh the page and try again." };

    // Task 4 — the three formulas this whole unit is about: Opening
    // Inventory Quantity = Purchase Quantity × Conversion Quantity (Task 3's
    // "same unit" case is simply conversionQty === 1, so this one formula
    // covers both cases without a separate code path).
    const qty = Math.round(purchaseQty * conversionQty * 1000) / 1000;
    if (openingStockOn && !(qty > 0)) {
      return { ok: false, error: "Opening stock must be greater than 0 when enabled." };
    }

    // Inventory Cost and Stock Value Foundation Unit 10G.61, Task 3,
    // extended by Unit 10G.73, Task 4/6 — optional; only rendered on the
    // form for a viewer with cost permission, but re-validated here
    // regardless of who submits it. Opening Stock Value = Purchase Quantity
    // × Purchase Unit Cost (Task 4's own formula) — 0 when purchase
    // quantity is 0, even if a unit cost was still entered "as a default
    // for later" (Task 6's explicit "allow cost to be saved" behavior).
    //
    // Simple Layout Register-First Fix, Task 10 — a cost is only ever
    // recorded together with real opening stock, and only from a viewer
    // with cost permission: a register-only save writes no unit cost and
    // no stock value, and a price posted by a cost-restricted user is
    // dropped rather than trusted.
    const purchaseUnitCostRaw =
      openingStockOn && canViewCosts(context) ? toNullable(String(formData.get("purchase_unit_cost") ?? "")) : null;
    const purchaseUnitCost = purchaseUnitCostRaw !== null ? Number(purchaseUnitCostRaw) : null;
    if (purchaseUnitCost !== null && (!Number.isFinite(purchaseUnitCost) || purchaseUnitCost < 0)) {
      return { ok: false, error: "Purchase unit cost must be 0 or greater." };
    }
    const inventoryUnitCost = purchaseUnitCost !== null ? Math.round((purchaseUnitCost / conversionQty) * 1000000) / 1000000 : null;
    const openingStockValue = purchaseUnitCost !== null ? Math.round(purchaseQty * purchaseUnitCost * 1000) / 1000 : null;

    // Task 4/9 — a clear, human-readable audit note on the movement itself
    // ("Opening stock: 1 BARREL × 200 LITER = 200 LITER"), only when a real
    // conversion actually applies (different units AND an actual quantity
    // was converted — i.e. opening stock is ON) — a plain same-unit save, or
    // any register-only zero-balance save, gets no such note, matching this
    // form's existing plain-remarks behavior.
    const conversionNote =
      useConversion && purchaseQty > 0 && conversionQty !== 1
        ? `Opening stock: ${purchaseQty} ${purchaseUnit} × ${conversionQty} ${inventoryUnit} = ${qty} ${inventoryUnit}`
        : null;
    const remarks = conversionNote ? (userRemarks ? `${conversionNote} · ${userRemarks}` : conversionNote) : userRemarks;

    // Inventory Clarity, Low Stock, and Bulk Unit Balance Unit 10G.62, Task
    // 3 — optional, visible to every role (not gated on cost permission —
    // these are quantity/planning fields, not cost). Neither is required;
    // an empty field simply means "no minimum/reorder configured."
    const minimumStockRaw = toNullable(String(formData.get("minimum_stock_quantity") ?? ""));
    const minimumStock = minimumStockRaw !== null ? Number(minimumStockRaw) : null;
    if (minimumStock !== null && (!Number.isFinite(minimumStock) || minimumStock < 0)) {
      return { ok: false, error: "Minimum stock level must be 0 or greater." };
    }
    const reorderQtyRaw = toNullable(String(formData.get("reorder_quantity") ?? ""));
    const reorderQty = reorderQtyRaw !== null ? Number(reorderQtyRaw) : null;
    if (reorderQty !== null && (!Number.isFinite(reorderQty) || reorderQty <= 0)) {
      return { ok: false, error: "Reorder quantity must be greater than 0." };
    }

    if (!manualName) {
      return { ok: false, error: "Material name is required." };
    }

    // Add New Material Category Flexibility Cleanup Task 2/3: resolve the
    // final category — either the dropdown's existing selection, or (when
    // "+ Add New Category" was chosen) a validated, trimmed new name, reusing
    // an existing category's exact spelling if one matches case-insensitively
    // rather than creating a near-duplicate.
    let resolvedCategory: string;
    if (categoryField === ADD_NEW_CATEGORY_VALUE) {
      const trimmedNew = newCategoryRaw.trim();
      if (!trimmedNew) {
        return { ok: false, error: "New category name is required." };
      }
      resolvedCategory = (await findExistingCategoryMatch(trimmedNew)) ?? trimmedNew;
    } else {
      resolvedCategory = normalizeCategory(categoryField);
    }

    // A material's identity is always its name and STOCK unit, never the
    // purchase unit. An existing material is offered instead of being added
    // a second time, for every role: more stock for it goes through Add
    // Opening Stock or a receipt.
    const saved = await registerNewMaterial({
      name: normalizeDescription(manualName),
      itemCode,
      partNumber: manualPartNum,
      ssRecCode,
      category: resolvedCategory,
      location,
      remarks,
      stockUnit: inventoryUnit,
      purchaseUnit: useConversion ? purchaseUnit : null,
      conversionQuantity: useConversion ? conversionQty : null,
      minimumStock,
      reorderQuantity: reorderQty,
      openingQuantity: qty,
      unitCost: inventoryUnitCost,
      totalCost: openingStockValue,
      movementDate: todayDateOnly(),
      createdBy: context.userId,
      ...(hasCost ? { estimate: { context, submissionId, cost } } : {}),
    });
    if (!saved.ok) {
      const { existing } = saved;
      return {
        ok: false,
        error:
          existing.matchedBy === "item_code"
            ? `Item Code ${existing.itemCode} is already used by "${existing.name}".`
            : "This material already exists in Inventory Control.",
        existingMaterialKey: existing.key,
        existing: withOpeningStockRight(context, existing),
      };
    }

    if (saved.movementId) await emitOfflineInventoryRealtimeEvent(REALTIME_EVENTS.OFFLINE_INVENTORY_OPENING_STOCK_ADDED, saved.movementId, context.userId);

    revalidatePath("/store/offline-inventory");
    revalidatePath("/store/offline-inventory/movements");
    let receiveHref: string | undefined;
    if (receiveNext) {
      try {
        const started = await startMaterialDelivery(context, { materialKey: saved.key, cost, submissionId });
        receiveHref = started.status === "created" ? receiveRequestHref(started.id) : receiveRequestHref(started.requests[0].id);
        revalidatePath("/store/parts-requests");
      } catch (e) {
        // The material is saved. The delivery continues on the request form.
        receiveHref = `/store/parts-requests?newRequest=1&type=general&material=${encodeURIComponent(saved.key)}&error=${encodeURIComponent(`The material was saved, but its delivery could not be started: ${e instanceof Error ? e.message : "unknown problem"}`)}`;
      }
    }
    return { ok: true, category: resolvedCategory, materialKey: saved.key, receiveHref };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Failed to save." };
  }
}

const receiveRequestHref = (requestId: string) => `/store/parts-requests?genPreview=${requestId}&receive=1`;

export type ExistingMaterialMatch = { key: string; name: string; unit: string; itemCode: string | null; balance: number; exact: boolean };

// Add New Material: materials already in Inventory with this Item Code or a
// similar name, while the user types. No cost is returned.
export async function findExistingMaterialsAction(input: { name: string; itemCode: string }): Promise<ExistingMaterialMatch[]> {
  await requireOfflineInventoryManage();
  const name = String(input?.name ?? "").trim().slice(0, 200);
  const code = String(input?.itemCode ?? "").trim().slice(0, ITEM_CODE_MAX_LENGTH);
  try {
    const [byCode, byName] = await Promise.all([
      code.length >= 2 ? searchOfflineInventoryMaterials({ query: code, limit: 5 }) : [],
      name.length >= 2 ? searchOfflineInventoryMaterials({ query: name, limit: 5 }) : [],
    ]);
    const matches = new Map<string, ExistingMaterialMatch>();
    const add = (m: OfflineInventorySearchMatch, exact: boolean) => {
      const known = matches.get(m.key);
      matches.set(m.key, { key: m.key, name: m.display_name, unit: m.unit, itemCode: m.item_code ?? null, balance: m.balance, exact: exact || Boolean(known?.exact) });
    };
    // The code search also looks at names and part numbers: only a real code counts here.
    for (const m of byCode) if (m.item_code && m.item_code.toLowerCase().includes(code.toLowerCase())) add(m, itemCodeKey(m.item_code) === itemCodeKey(code));
    for (const m of byName) add(m, normalizeMaterialKey(m.display_name) === normalizeMaterialKey(name));
    return [...matches.values()].sort((a, b) => Number(b.exact) - Number(a.exact)).slice(0, 4);
  } catch {
    return [];
  }
}

export type StartDeliveryState =
  | { ok: true; href: string }
  | { ok: false; error: string; openRequests?: Array<OpenMaterialRequest & { href: string }> };

export type OpenRequestLink = OpenMaterialRequest & { href: string };

// "Receive this material" for a material already in Inventory: the requests
// still waiting for it, offered before another one is started.
export async function findOpenMaterialRequestsAction(materialKey: string): Promise<OpenRequestLink[]> {
  const context = await requireOfflineInventoryManage();
  if (!canStartMaterialReceipt(context)) return [];
  const material = await getOfflineInventoryMaterialByKey(String(materialKey ?? ""));
  if (!material) return [];
  const open = await findOpenRequestsForMaterial(prisma, { key: material.key, name: material.display_name });
  return open.map((r) => ({ ...r, href: receiveRequestHref(r.id) }));
}

// Not used by the Add New Material form any more (its purchase figures moved to
// the request form); the same rules for a caller that has the figures: the
// typed purchase figures go on a request, and its receipt opens. Nothing is
// added to stock here. The conversion comes from the material, so figures
// typed for another unit are refused, never converted.
export async function startExistingMaterialDeliveryAction(input: {
  materialKey: string;
  purchaseUnit: string;
  figures: { quantity: string; unitPrice: string; printedTotal: string; choice: string | null };
  submissionId: string;
  createAnother: boolean;
}): Promise<StartDeliveryState> {
  const context = await requireOfflineInventoryManage();
  if (!canStartMaterialReceipt(context)) return { ok: false, error: "You do not have permission to request and receive materials." };
  try {
    const key = String(input?.materialKey ?? "");
    const material = await getOfflineInventoryMaterialByKey(key);
    if (!material) return { ok: false, error: "Material not found in Inventory. Search for it again." };
    const open = input.createAnother ? [] : await findOpenRequestsForMaterial(prisma, { key: material.key, name: material.display_name });
    if (open.length > 0) return openRequestsAnswer(open);

    const f = input.figures;
    const setup = await getMaterialUnitSetupByKey(material.key);
    const unit = setup.purchase_unit ?? material.unit;
    const typed = Boolean(f.quantity.trim() || f.unitPrice.trim() || f.printedTotal.trim());
    if (typed && unitCompatibility(input.purchaseUnit, unit) === "incompatible") {
      return { ok: false, error: `"${material.display_name}" is bought in ${unit}, not ${input.purchaseUnit}. Change the purchase unit to ${unit} and check the figures.` };
    }
    const purchase = resolvePurchaseCost({ ...f, choice: isAmountChoice(f.choice) ? f.choice : null, conversion: setup.purchase_unit ? String(setup.conversion_quantity) : "" });
    if (!purchase.ok) return { ok: false, error: purchase.error };
    if (purchase.cost.quantity === null) return { ok: false, error: "Enter the quantity ordered to receive this material." };
    if (!UUID.test(input.submissionId)) return { ok: false, error: "This form is out of date. Refresh the page and try again." };
    const started = await startMaterialDelivery(context, { materialKey: material.key, cost: purchase.cost, submissionId: input.submissionId, createAnother: input.createAnother });
    if (started.status === "open") return openRequestsAnswer(started.requests);
    revalidatePath("/store/parts-requests");
    return { ok: true, href: receiveRequestHref(started.id) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Could not start the delivery." };
  }
}

const openRequestsAnswer = (requests: OpenMaterialRequest[]): StartDeliveryState => ({
  ok: false,
  error: "This material already has an open request. Receive that one, or create another only for a separate order.",
  openRequests: requests.map((r) => ({ ...r, href: receiveRequestHref(r.id) })),
});

// ── Receive Material ──────────────────────────────────────────────────────────

export async function receiveOfflineMaterialAction(
  _prev: OfflineMovementState,
  formData: FormData
): Promise<OfflineMovementState> {
  // requireOfflineInventoryManage may call redirect() — must be outside try/catch
  const context = await requireOfflineInventoryManage();
  const submission = readStockSubmission(formData, "offline_inventory.receipt_saved", context.userId);
  if (!submission) return { ok: false, error: REFRESH_FORM_MESSAGE };
  let receiptId: string | undefined;

  try {
    const movementDate  = toNullable(String(formData.get("movement_date") ?? ""));
    const partIdRaw     = String(formData.get("part_id") ?? "").trim();
    const isManual      = partIdRaw === "" || partIdRaw === "__manual__";
    const partId        = isManual ? null : partIdRaw;
    const manualName    = toNullable(String(formData.get("manual_material_name") ?? ""));
    const category      = toNullable(String(formData.get("category") ?? ""));
    const manualPartNum = toNullable(String(formData.get("manual_part_number") ?? ""));
    const ssRecCode     = toNullable(String(formData.get("ss_rec_code") ?? ""));
    const qty           = parseQty(String(formData.get("quantity") ?? ""));
    const unit          = toNullable(String(formData.get("unit") ?? "")) ?? "PCS";
    const counterparty  = toNullable(String(formData.get("counterparty") ?? ""));
    const refNum        = toNullable(String(formData.get("reference_number") ?? ""));
    const woIdRaw       = toNullable(String(formData.get("related_work_order_id") ?? ""));
    const remarks       = toNullable(String(formData.get("remarks") ?? ""));

    if (!movementDate) {
      return { ok: false, error: "Movement date is required." };
    }
    if (!partId && !manualName) {
      return { ok: false, error: "Select an existing material or enter a material name." };
    }
    if (!category) {
      return { ok: false, error: "Category is required." };
    }
    // Job Card Deletion: never link a store movement to a deleted Job Card.
    if (woIdRaw && !(await prisma.work_orders.findFirst({ where: { id: woIdRaw, deleted_at: null, ...getWorkOrderVisibilityFilter(context) }, select: { id: true } }))) {
      return { ok: false, error: "The linked Job Card was not found or has been deleted." };
    }

    const { created, replayedId } = await withBackendTransaction(context.userId, async (tx) => {
      // Lock order everywhere: this form, Job Card, material.
      const replayedId = await lockStockSubmission(tx, submission);
      if (replayedId) return { created: null, replayedId };
      if (woIdRaw) {
        await lockJobCardForStock(tx, woIdRaw);
        await assertReceivedOnRequest(tx, woIdRaw, { part_id: partId, manual_material_name: manualName, unit });
      }
      await assertNoReceiptAroundApproval(tx, context, { part_id: partId, manual_material_name: manualName, unit });
      const lockKey = buildBalanceKey({ part_id: partId, manual_material_name: manualName, unit });
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      // Under the material lock: the same delivery note entered on two forms at
      // the same moment is still recorded once.
      if (refNum) {
        const dupe = await findDuplicateMovement(tx, {
          movementType: "RECEIVED",
          partId,
          manualName,
          manualPartNumber: isManual ? manualPartNum : null,
          ssRecCode,
          qty,
          unit,
          refNum,
          movementDate,
        });
        if (dupe) throw new Error("This store movement already exists for the same reference number.");
      }
      const created = await tx.offline_inventory_movements.create({
        data: {
          movement_type:         "RECEIVED",
          movement_date:         new Date(movementDate),
          part_id:               partId,
          manual_material_name:  isManual ? manualName : null,
          manual_part_number:    isManual ? manualPartNum : null,
          ss_rec_code:           ssRecCode,
          category:              normalizeCategory(category),
          quantity:              qty,
          unit,
          counterparty,
          reference_number:      refNum,
          related_work_order_id: woIdRaw,
          remarks,
          created_by:            context.userId,
        },
      });
      await recordStockSubmission(tx, submission, created.id, `Received ${qty} ${unit}`);
      return { created, replayedId: null };
    });

    // This form is already saved: the same receipt is the answer.
    if (!created) return { ok: true, receiptId: replayedId };
    receiptId = created.id;
    await Promise.all([
      emitOfflineInventoryRealtimeEvent(REALTIME_EVENTS.OFFLINE_INVENTORY_RECEIVED, created.id, context.userId),
      woIdRaw ? emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_UPDATED, woIdRaw, context.userId) : Promise.resolve(),
    ]);

    // Optional attachment — only linkable when a Related Job Card was selected,
    // since there is no attachments table for offline_inventory_movements itself
    // (no DB schema changes in this phase). Failure here never loses the receipt.
    if (woIdRaw) {
      const attachmentFile = pickUploadedFile(formData, "attachment_file");
      if (attachmentFile) {
        const attachmentType =
          toNullable(String(formData.get("attachment_type") ?? "")) ?? "Received Material Photo";
        const settings = await getFileSecuritySettings();
        const validationError = validatePrivateFileWithOptions(attachmentFile, {
          maxSizeBytes: settings.maxUploadSizeBytes,
          allowedTypes: settings.allowedFileTypes,
        });
        if (!validationError) {
          try {
            await savePrivateFileThenRecord("work-order-files", woIdRaw, attachmentFile, (filePath) =>
              prisma.work_order_attachments.create({
                data: {
                  work_order_id: woIdRaw,
                  attachment_type: attachmentType,
                  file_name: attachmentFile.name,
                  file_path: filePath,
                  content_type: attachmentFile.type,
                  file_size: attachmentFile.size,
                  uploaded_by: context.userId,
                },
              })
            );
            await writeAuditLog({
              actorId: context.userId,
              action: "file.upload",
              entityType: "work_order",
              entityId: woIdRaw,
              summary: `Uploaded ${attachmentType} proof on offline inventory receipt`,
              metadata: { fileName: attachmentFile.name, bucket: "work-order-files" },
            });
            revalidatePath(`/maintenance/work-orders/${woIdRaw}`);
          } catch {
            // Non-fatal — the material receipt above is already saved. A file
            // stored without its row is removed again (only that new file).
          }
        }
      }
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Failed to save." };
  }

  revalidatePath("/store/offline-inventory");
  return { ok: true, receiptId };
}

// ── Issue Material ────────────────────────────────────────────────────────────

export async function issueOfflineMaterialAction(
  _prev: OfflineMovementState,
  formData: FormData
): Promise<OfflineMovementState> {
  const context = await requireOfflineInventoryManage();
  const submission = readStockSubmission(formData, "offline_inventory.issue_saved", context.userId);
  if (!submission) return { ok: false, error: REFRESH_FORM_MESSAGE };

  try {
    const movementDate = toNullable(String(formData.get("movement_date") ?? ""));
    const partIdRaw    = String(formData.get("part_id") ?? "").trim();
    const isManual     = partIdRaw === "" || partIdRaw === "__manual__";
    const partId       = isManual ? null : partIdRaw;
    const manualName   = toNullable(String(formData.get("manual_material_name") ?? ""));
    const manualPartNum = toNullable(String(formData.get("manual_part_number") ?? ""));
    const ssRecCode    = toNullable(String(formData.get("ss_rec_code") ?? ""));
    const category     = toNullable(String(formData.get("category") ?? ""));
    const qty          = parseQty(String(formData.get("quantity") ?? ""));
    const unit         = toNullable(String(formData.get("unit") ?? "")) ?? "PCS";
    const counterparty = toNullable(String(formData.get("counterparty") ?? ""));
    const purpose      = toNullable(String(formData.get("purpose") ?? ""));
    const receiverName = toNullable(String(formData.get("receiver_name") ?? ""));
    const refNum        = toNullable(String(formData.get("reference_number") ?? ""));
    const woIdRaw       = toNullable(String(formData.get("related_work_order_id") ?? ""));
    const remarks       = toNullable(String(formData.get("remarks") ?? ""));
    // The user confirmed Add & Issue for a material that is not on the Job Card.
    const addToJobCard  = formData.get("add_to_job_card") === "1";
    // Optional unit price (lib/store/issue-price.ts): only a user with cost
    // permission may type one; the field is not shown to anyone else, so a
    // posted value from them is refused rather than silently used.
    const priceRaw      = String(formData.get("unit_price") ?? "").trim();
    if (priceRaw !== "" && !canViewCosts(context)) {
      return { ok: false, error: "You do not have permission to set a material price." };
    }
    const parsedPrice = parseIssueUnitPrice(priceRaw);
    if (!parsedPrice.ok) return { ok: false, error: parsedPrice.error };
    const manualUnitPrice = parsedPrice.value;

    if (!movementDate) {
      return { ok: false, error: "Movement date is required." };
    }
    if (!counterparty) {
      return { ok: false, error: '"Used by / Sent to" is required.' };
    }
    if (!partId && !manualName) {
      return { ok: false, error: "Select a material to issue." };
    }

    // Backend Reliability Fix Unit 1, Task 1: balance-check + insert now run
    // inside a single transaction, serialized per material identity with a
    // Postgres advisory transaction lock (`pg_advisory_xact_lock`, auto-released
    // on commit/rollback) — the same "lock, then re-read, then write" shape as
    // `lockPartsRequestForUpdate()` in lib/backend/parts-requests/repository.ts,
    // adapted for a table with no single per-material row to SELECT ... FOR
    // UPDATE on (balance here is derived by summing movements, not stored).
    // `buildBalanceKey()` (shared with the read-side balance aggregation in
    // lib/store/offline-inventory-data.ts) guarantees two concurrent Issue
    // Material submissions for the SAME material serialize on the same lock key
    // instead of both reading the same stale balance and both passing the
    // qty <= available check — which could previously drive the derived
    // balance negative.
    const lockKey = buildBalanceKey({ part_id: partId, manual_material_name: manualName, unit });

    const created = await withBackendTransaction(context.userId, async (tx) => {
      // Lock order everywhere: this form, Job Card, price permissions, material.
      if (await lockStockSubmission(tx, submission)) return null;
      // Activity lock; a deleted or finished Job Card is refused.
      const jobCard = woIdRaw ? await lockJobCardForStock(tx, woIdRaw) : null;
      if (woIdRaw) {
        await assertJobCardRequestNotReturned(tx, woIdRaw);
      }
      if (manualUnitPrice !== null) await assertMayTypeIssuePrice(tx, context, woIdRaw !== null);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

      const movements = await tx.offline_inventory_movements.findMany({
        where: partId
          ? { part_id: partId, deleted_at: null }
          : {
              part_id: null,
              manual_material_name: { equals: manualName ?? "", mode: "insensitive" },
              unit: { equals: unit, mode: "insensitive" },
              deleted_at: null,
            },
        select: { movement_type: true, quantity: true },
      });

      let available = 0;
      for (const m of movements) {
        const q = Number(m.quantity);
        if (m.movement_type === "RECEIVED" || m.movement_type === "OPENING_STOCK") available += q;
        else if (m.movement_type === "ISSUED") available -= q;
      }

      const listed = woIdRaw ? await assertNotOverIssuing(tx, woIdRaw, { part_id: partId, manual_material_name: manualName, unit }, qty) : true;
      if (!listed && jobCard?.status === CLOSURE_REQUESTED_STATUS) {
        throw new Error("This Job Card is waiting for closure approval, so no material can be added. Ask the Manager to return it for correction first.");
      }
      if (!listed && qty > available) {
        throw new Error(`Not enough stock available: ${Math.max(available, 0)} ${unit} in stock. Nothing was issued. Add the material on Edit Job Card; the missing quantity then needs the Manager's approval.`);
      }
      if (available <= 0) {
        throw new Error("Not enough stock available. Receive material first or adjust the requested quantity.");
      }
      if (qty > available) {
        throw new Error("Not enough stock available. Receive material first or adjust the requested quantity.");
      }

      if (!listed && !addToJobCard) {
        throw new NotOnJobCardError(`This material is not on the material list of ${jobCard?.work_order_number ?? "this Job Card"}. Nothing was issued yet. Select Add & Issue to add it to the Job Card and charge it there.`);
      }

      // The price this issue keeps: typed, else last known cost, else unknown.
      const price = await resolveIssuePriceInTx(
        tx,
        { part_id: partId, manual_material_name: isManual ? manualName : null, unit },
        qty,
        manualUnitPrice
      );

      const movement = await tx.offline_inventory_movements.create({
        data: {
          movement_type:         "ISSUED",
          movement_date:         new Date(movementDate),
          part_id:               partId,
          manual_material_name:  isManual ? manualName : null,
          manual_part_number:    isManual ? manualPartNum : null,
          ss_rec_code:           ssRecCode,
          category:              normalizeCategory(category),
          quantity:              qty,
          unit,
          counterparty,
          purpose,
          receiver_name:         receiverName,
          reference_number:      refNum,
          related_work_order_id: woIdRaw,
          remarks,
          unit_cost:             price.unit_cost,
          total_cost:            price.total_cost,
          unit_cost_source:      price.unit_cost_source,
          created_by:            context.userId,
        },
      });

      await recordStockSubmission(tx, submission, movement.id, `Issued ${qty} ${unit}`);
      // The line, the stock issue and its charge are saved together or not at all.
      if (woIdRaw && !listed) {
        const part = partId ? await tx.parts.findUnique({ where: { id: partId }, select: { part_name: true, part_number: true } }) : null;
        await addIssuedMaterialLine(
          tx,
          context,
          woIdRaw,
          { part_id: partId, manual_material_name: isManual ? manualName : null, unit, name: part?.part_name ?? manualName ?? "Material", part_number: manualPartNum ?? part?.part_number ?? null, ss_rec_code: ssRecCode, quantity: qty },
          "add_and_issue"
        );
      }

      // Material Fulfillment Status and Inventory Reservation Clarity Fix
      // Unit 10F.3, Task 5: if this Issue just fully satisfied the linked
      // Job Card's Required Materials, sync its Materials Request off
      // Requested/Approved/Waiting Stock/Partially Issued to Issued — see
      // syncPartsRequestStatusAfterFullIssueInTx for why that sync doesn't
      // already happen anywhere else. No-op when there's nothing to sync.
      if (woIdRaw) {
        await syncPartsRequestStatusAfterFullIssueInTx(tx, context, woIdRaw);
        // Material issued to the Job Card: a "No Materials Required"
        // confirmation (if any) is superseded, never deleted.
        await supersedeRequirementConfirmation(tx, woIdRaw, "materials", context.userId, "Material issued from Inventory Control");
      }

      return movement;
    });
    // This form is already saved: nothing to announce again.
    if (!created) return { ok: true };

    await Promise.all([
      emitOfflineInventoryRealtimeEvent(REALTIME_EVENTS.OFFLINE_INVENTORY_USED, created.id, context.userId),
      woIdRaw ? emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_UPDATED, woIdRaw, context.userId) : Promise.resolve(),
      // Who typed an issue price, and when (the movement itself also keeps
      // created_by / created_at and unit_cost_source = "manual").
      manualUnitPrice !== null
        ? writeAuditLog({
            actorId: context.userId,
            action: "offline_inventory.issue_price_entered",
            entityType: "offline_inventory_movement",
            entityId: created.id,
            summary: `Unit price ${manualUnitPrice.toFixed(3)} KWD entered on a stock issue`,
            metadata: { unit_cost: manualUnitPrice, quantity: qty, total_cost: created.total_cost !== null ? Number(created.total_cost) : null, related_work_order_id: woIdRaw },
          })
        : Promise.resolve(),
    ]);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Failed to save.", ...(e instanceof NotOnJobCardError ? { addToJobCard: true } : {}) };
  }

  revalidatePath("/store/offline-inventory");
  return { ok: true };
}

// ── Material detail — recent movements for the View modal ─────────────────────

export type MaterialMovementRow = {
  id: string;
  movement_type: string;
  movement_date: string;
  quantity: number;
  unit: string;
  counterparty: string | null;
  reference_number: string | null;
  work_order_number: string | null;
  created_by_name: string;
  // Inventory Cost and Stock Value Foundation Unit 10G.61, Task 7/8 — both
  // always null for a viewer without cost permission (stripped below
  // before this ever reaches the client), not just hidden in the UI.
  unit_cost: number | null;
  total_cost: number | null;
  // Correct Unit Cost: the cost before its first correction (value null = it was missing).
  original_unit_cost: { value: number | null } | null;
};

// `key` is the same BalanceItem.key produced by buildBalanceKey() in
// lib/store/offline-inventory-data.ts — "part:<id>" or "manual:<name>|<unit>".
// Shared by both the recent-movements action and (Inventory Dashboard
// Spending and Simple Low Stock Rules Unit 10G.63, Task 10) the per-
// material cost summary action below — same identity parsing, one place.
function buildMovementIdentityWhere(key: string) {
  return key.startsWith("part:")
    ? { part_id: key.slice("part:".length), deleted_at: null }
    : (() => {
        const rest = key.slice("manual:".length);
        const sepIndex = rest.lastIndexOf("|");
        const name = sepIndex === -1 ? rest : rest.slice(0, sepIndex);
        const unit = sepIndex === -1 ? "" : rest.slice(sepIndex + 1);
        return {
          part_id: null,
          manual_material_name: { equals: name, mode: "insensitive" as const },
          unit: { equals: unit, mode: "insensitive" as const },
          deleted_at: null,
        };
      })();
}

export async function getMaterialRecentMovementsAction(key: string): Promise<MaterialMovementRow[]> {
  const context = await requirePermission("parts.view");
  const showCosts = canViewCosts(context);

  const where = buildMovementIdentityWhere(key);

  const rows = await prisma.offline_inventory_movements.findMany({
    where,
    include: {
      work_orders: { select: { work_order_number: true } },
      profiles: { select: { full_name: true } },
    },
    orderBy: [{ movement_date: "desc" }, { created_at: "desc" }],
    take: 5,
  });
  const corrections = showCosts ? await getUnitCostCorrectionsFor(rows.map((r) => r.id)) : null;

  return rows.map((r) => ({
    id: r.id,
    movement_type: r.movement_type,
    movement_date: r.movement_date.toISOString(),
    quantity: Number(r.quantity),
    unit: r.unit,
    counterparty: r.counterparty,
    reference_number: r.reference_number,
    work_order_number: r.work_orders?.work_order_number ?? null,
    created_by_name: r.profiles.full_name,
    unit_cost: showCosts && r.unit_cost !== null ? Number(r.unit_cost) : null,
    total_cost: showCosts && r.total_cost !== null ? Number(r.total_cost) : null,
    original_unit_cost: corrections?.get(r.id)?.[0] ? { value: corrections.get(r.id)![0].previousUnitCost } : null,
  }));
}

// ── Material detail — per-material cost summary for the View modal ──────────
// Inventory Dashboard Spending and Simple Low Stock Rules Unit 10G.63, Task
// 10 — the page-level spendingSummary (lib/store/offline-inventory-data.ts's
// getInventorySpendingSummary) aggregates by category and by top material,
// not by this ONE material's own week/month/year issued totals, so the
// Material Details modal needs its own small, identity-scoped query. Same
// "This Week = rolling last 7 days, This Month/Year = calendar to date"
// definitions as the page-level summary, same total_cost-or-quantity*
// unit_cost fallback.
export type MaterialCostSummary = {
  issuedValueThisWeek: number;
  issuedValueThisMonth: number;
  issuedValueThisYear: number;
  receivedValueThisMonth: number;
};

const ZERO_MATERIAL_COST_SUMMARY: MaterialCostSummary = {
  issuedValueThisWeek: 0,
  issuedValueThisMonth: 0,
  issuedValueThisYear: 0,
  receivedValueThisMonth: 0,
};

export async function getMaterialCostSummaryAction(key: string): Promise<MaterialCostSummary> {
  const context = await requirePermission("parts.view");
  // Task 11 — a non-cost viewer gets an already-zeroed summary, not just a
  // UI that chooses not to render it.
  if (!canViewCosts(context)) return ZERO_MATERIAL_COST_SUMMARY;

  const now = new Date();
  const startOfYear = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const startOfWeek = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6));

  const where = buildMovementIdentityWhere(key);
  const rows = await prisma.offline_inventory_movements.findMany({
    where: { ...where, movement_type: { in: ["ISSUED", "RECEIVED"] }, movement_date: { gte: startOfYear } },
    select: { movement_type: true, movement_date: true, quantity: true, unit_cost: true, total_cost: true },
  });

  const summary = { ...ZERO_MATERIAL_COST_SUMMARY };
  for (const r of rows) {
    const qty = Number(r.quantity);
    const cost = r.total_cost !== null ? Number(r.total_cost) : r.unit_cost !== null ? qty * Number(r.unit_cost) : 0;
    if (r.movement_type === "ISSUED") {
      summary.issuedValueThisYear += cost;
      if (r.movement_date >= startOfMonth) summary.issuedValueThisMonth += cost;
      if (r.movement_date >= startOfWeek) summary.issuedValueThisWeek += cost;
    } else if (r.movement_type === "RECEIVED" && r.movement_date >= startOfMonth) {
      summary.receivedValueThisMonth += cost;
    }
  }
  return summary;
}

// ── Required Materials autocomplete search ─────────────────────────────────
// Required Materials Inventory Matching Unit 5, Task 2. Called directly
// (not as a <form action>) from the New Job Card wizard's Required Materials
// step while Data Entry types, so it can be debounced client-side and show
// per-row suggestions without a full page navigation. Gated on the same
// permission as the wizard page itself (work_orders.manage) rather than
// offline_inventory.issue — Data Entry does not necessarily have Store
// permissions, but does always have work_orders.manage to have reached this
// step at all.
export async function searchOfflineInventoryMaterialsAction(
  query: string,
  opts?: { unit?: string; partNumber?: string }
): Promise<OfflineInventorySearchMatch[]> {
  const context = await requirePermission("work_orders.manage");
  try {
    const matches = await searchOfflineInventoryMaterials({
      query,
      unit: opts?.unit ?? null,
      partNumber: opts?.partNumber ?? null,
      limit: 10,
      // Job Card Required Materials Estimated Cost Visibility Unit 10G.73
      // (second unit of this name), Task 1/5 — last_unit_cost is computed
      // (and only computed) for a cost-permitted caller; the New Job Card
      // wizard's own autocomplete never receives it otherwise.
      canViewCosts: canViewCosts(context),
    });
    if (!canViewJobCardPrices(context)) return matches;
    const keys = matches.map((m) => m.key);
    const [defaults, known] = await Promise.all([getDefaultJobCardPrices(prisma, keys), getKnownUnitCosts(prisma, keys)]);
    return matches.map((m) => ({ ...m, default_job_card_price: defaults.get(m.key) ?? null, known_cost: known.get(m.key) ?? null }));
  } catch {
    return [];
  }
}

// Inventory Material Selection popup (New Job Card, Required Materials, "*/"):
// one page of Inventory Control materials, filtered and paged here so the
// browser never receives the whole list. Same gate and same cost rule as the
// autocomplete above; only display fields leave the server. Read-only.
export async function browseInventoryForJobCardAction(query: InventoryPickerQuery): Promise<InventoryPickerPage> {
  const context = await requirePermission("work_orders.manage");
  const showCost = canViewCosts(context);
  const [{ balanceItems }, defaults, estimates] = await Promise.all([
    getOfflineInventoryBalance(),
    canViewJobCardPrices(context) ? getAllDefaultJobCardPrices() : Promise.resolve(null),
    canViewJobCardPrices(context) ? getAllCostEstimates() : Promise.resolve(null),
  ]);
  const items: InventoryPickerItem[] = balanceItems.map((b) => {
    const status = b.stock_status === "review_required"
      ? b.balance < 0 ? "negative" : b.balance === 0 ? "out_of_stock" : b.minimum_stock_quantity !== null && b.balance <= b.minimum_stock_quantity ? "low_stock" : "ok"
      : b.stock_status;
    return {
      key: b.key,
      name: b.display_name,
      itemCode: b.item_code,
      partNumber: b.part_number,
      ssRecCode: b.ss_rec_code,
      category: b.category,
      location: b.location,
      unit: b.unit,
      balance: b.balance,
      minimumStock: b.minimum_stock_quantity,
      notes: b.notes,
      match: {
        key: b.key,
        part_id: b.part_id,
        manual_material_name: b.manual_material_name,
        display_name: b.display_name,
        part_number: b.part_number,
        ss_rec_code: b.ss_rec_code,
        unit: b.unit,
        category: b.category,
        location: b.location,
        balance: b.balance,
        last_movement_date: b.last_movement_date,
        last_unit_cost: showCost ? b.last_unit_cost : null,
        stock_status: status,
        purchase_unit: b.purchase_unit,
        conversion_quantity: b.conversion_quantity,
        item_code: b.item_code,
        ...(defaults ? { default_job_card_price: defaults.get(b.key) ?? null } : {}),
        ...(estimates ? { known_cost: knownUnitCostOf(b.last_unit_cost, estimates.get(b.key) ?? null) } : {}),
      },
    };
  });
  return pickInventoryPage(items, {
    search: String(query.search ?? "").slice(0, 120),
    category: String(query.category ?? ""),
    location: String(query.location ?? ""),
    stock: query.stock === "in_stock" || query.stock === "out_of_stock" ? query.stock : "all",
    page: Number(query.page) || 1,
  });
}

// New Job Card Required Materials: what this user may do with Job Card and
// default prices right now. It reveals no stock price; the server checks the
// rights again when the Job Card is saved.
export async function getMaterialPriceFlagsAction(): Promise<MaterialPriceFlags> {
  return materialPriceFlags(await requirePermission("work_orders.manage"));
}

export type JobCardPriceInfo = { known: KnownUnitCost | null; defaultPrice: number | null };

// The known cost and the Default Job Card Price of the materials already on
// the form (restored drafts, or after a refused save). Empty without the right
// to see Job Card prices.
export async function getJobCardPriceInfoAction(keys: string[]): Promise<Record<string, JobCardPriceInfo>> {
  const context = await requirePermission("work_orders.manage");
  if (!canViewJobCardPrices(context) || !Array.isArray(keys)) return {};
  const wanted = keys.slice(0, 50).map(String);
  const [known, defaults] = await Promise.all([getKnownUnitCosts(prisma, wanted), getDefaultJobCardPrices(prisma, wanted)]);
  return Object.fromEntries(wanted.map((k) => [k, { known: known.get(k) ?? null, defaultPrice: defaults.get(k) ?? null }]));
}

// Default prices only.
export async function getDefaultJobCardPricesAction(keys: string[]): Promise<Record<string, number | null>> {
  const context = await requirePermission("work_orders.manage");
  if (!canViewJobCardPrices(context) || !Array.isArray(keys)) return {};
  return Object.fromEntries(await getDefaultJobCardPrices(prisma, keys.slice(0, 50).map(String)));
}

// Job Card Materials Request UX and Existing Inventory Selection Fix —
// the Materials Request wizard's own Requested Materials step reuses the
// exact same debounced-search pattern as the two actions above, but cannot
// reuse them directly: both gate on work_orders.manage, which Technician
// (parts_requests.create only) does not have, even though Technician is one
// of this wizard's own legitimate creators (see canCreatePartsRequest). Gated
// on that shared check instead, so every role that can reach Step 2 of this
// wizard gets real suggestions, never a silently-empty list.
export async function searchOfflineInventoryMaterialsForPartsRequestAction(
  query: string,
  opts?: { unit?: string; partNumber?: string }
): Promise<OfflineInventorySearchMatch[]> {
  const context = await requireUser();
  if (!canCreatePartsRequest(context)) return [];
  try {
    return await searchOfflineInventoryMaterials({
      query,
      unit: opts?.unit ?? null,
      partNumber: opts?.partNumber ?? null,
      limit: 10,
      canViewCosts: canViewCosts(context),
    });
  } catch {
    return [];
  }
}

// Companion to the search action above — fetched once on the wizard's own
// mount so Data Entry/Technician/etc. never see so much as a flash of the
// Estimated Unit Price/Estimated Total columns before this resolves.
// canRequestUnlinked (Inventory-First Material Request Workflow: may
// request a material not in Inventory) reuses isManagerRole — Task 6's "Request
// / Issue Unit is locked for an existing-inventory match unless an
// authorized user intentionally changes it" — Super Admin/Maintenance
// Manager are the one existing "authorized override" role set this codebase
// already uses for comparable worker-rate/cost unlocks.
//
// canEnterPrices: this wizard only makes Job Card Materials Requests, so it is
// the right to edit Job Card prices (canEditJobCardPrices), NOT general cost
// visibility: the search action above still gates the
// inventory's own last unit cost on canViewCosts, unchanged.
export async function getPartsRequestWizardFlagsAction(): Promise<{ canEnterPrices: boolean; canRequestUnlinked: boolean }> {
  const context = await requireUser();
  if (!canCreatePartsRequest(context)) return { canEnterPrices: false, canRequestUnlinked: false };
  return { canEnterPrices: canEditJobCardPrices(context), canRequestUnlinked: isManagerRole(context) };
}

// ── Inventory-First Material Request Workflow: edit a material's unit setup ──
//
// The "Edit units in Inventory" target for a material that already exists
// (every material registered before unit setup was stored has none). Same
// gate as Add New Material. Stock Unit (the material's identity unit) is
// never changed here — only how it is bought: same as the stock unit (no
// conversion), or a different purchase unit with stock units per 1 of it.
// Only affects Materials Requests created afterwards; existing requests
// keep the conversion they were saved with.
export type MaterialUnitSetupState = { ok: true } | { ok: false; error: string } | null;

export async function updateMaterialUnitSetupAction(
  _prev: MaterialUnitSetupState,
  formData: FormData
): Promise<MaterialUnitSetupState> {
  const context = await requireOfflineInventoryManage();
  try {
    const key = String(formData.get("material_key") ?? "").trim();
    const material = await getOfflineInventoryMaterialByKey(key);
    if (!material) return { ok: false, error: "Material not found in Inventory." };

    const differs = String(formData.get("use_conversion") ?? "") === "on";
    let purchaseUnit: string | null = null;
    let conversion: number | null = null;
    if (differs) {
      const field = String(formData.get("purchase_unit") ?? "").trim();
      purchaseUnit = field === CUSTOM_UNIT_VALUE ? String(formData.get("custom_purchase_unit") ?? "").trim() : field;
      if (!purchaseUnit) return { ok: false, error: "Select purchase unit." };
      if (purchaseUnit.toLowerCase() === material.unit.toLowerCase()) {
        return { ok: false, error: "Purchase unit is the same as the stock unit. Untick the option instead." };
      }
      conversion = Number(String(formData.get("conversion_quantity") ?? ""));
      if (!Number.isFinite(conversion) || conversion <= 0) {
        return { ok: false, error: "Enter how many stock units are inside 1 purchase unit." };
      }
      if (unitsLookReversed(purchaseUnit, material.unit) && String(formData.get("units_confirmed") ?? "") !== "1") {
        return { ok: false, error: reversedUnitsMessage(purchaseUnit, material.unit) };
      }
    }

    await upsertInventoryMaterialSettings({
      partId: material.part_id,
      manualMaterialName: material.part_id ? null : material.manual_material_name,
      unit: material.unit,
      purchaseUnit,
      conversionQuantity: conversion,
      createdBy: context.userId,
    });
    revalidatePath("/store/offline-inventory");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Failed to save unit setup." };
  }
}
