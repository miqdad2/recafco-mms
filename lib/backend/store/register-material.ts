import "server-only";

import { Prisma } from "@prisma/client";

import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { withBackendTransaction } from "@/lib/backend/shared/transaction";
import { hasPriceRightNow, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import { insertAddMaterialEstimate } from "@/lib/backend/store/cost-estimates";
import type { PurchaseCost } from "@/lib/materials/purchase-cost";
import type { CurrentUserContext } from "@/lib/auth/context";
import { AppError } from "@/lib/errors/app-error";
import { normalizeMaterialKey } from "@/lib/materials/normalize-material";
import { itemCodeKey, normalizeDescription, normalizeItemCode } from "@/lib/store/material-master-import";
import { unitCompatibility } from "@/lib/store/opening-stock-matching";
import {
  buildBalanceKey,
  findExistingMaterialByNormalizedName,
  getOfflineInventoryMaterialByKey,
  literalText,
  upsertInventoryMaterialSettings
} from "@/lib/store/offline-inventory-data";

// Add New Material: one transaction for the registration row and the
// material's settings, under the same per-material lock Issue Material and
// Edit Material take. Two saves of the same material at the same moment
// therefore end in one material and one "already exists" answer.

export type ExistingMaterial = {
  key: string;
  name: string;
  unit: string;
  itemCode: string | null;
  // Archived materials are not selectable; a Super Admin restores them.
  archived: boolean;
  matchedBy: "name" | "item_code";
  // In `unit`. openingStock 0 = none recorded yet (a registration at zero).
  balance: number;
  openingStock: number;
};

type ExistingMatch = Omit<ExistingMaterial, "balance" | "openingStock">;

// Opening stock, for a new or an existing material, is Super Admin only and
// recorded once — typed, imported from Excel or released from Needs
// Verification. Every other stock is a receipt.
export function canAddOpeningStock(context: CurrentUserContext): boolean {
  return context.role?.slug === "super_admin";
}

export const OPENING_STOCK_FORBIDDEN_MESSAGE = "Only a Super Admin can add opening stock. Nothing was saved.";

// The role as it is now, held until the save ends: a role changed while the
// form was open, or during the save itself, is never missed.
export async function currentRoleSlug(tx: BackendTransaction, profileId: string): Promise<string | null> {
  const rows = await tx.$queryRaw<{ slug: string }[]>`
    SELECT r.slug FROM public.profiles p JOIN public.roles r ON r.id = p.role_id
    WHERE p.id = ${profileId}::uuid AND p.is_active AND p.deleted_at IS NULL
    FOR SHARE OF p`;
  return rows[0]?.slug ?? null;
}

export async function requireOpeningStockRightNow(tx: BackendTransaction, profileId: string) {
  if ((await currentRoleSlug(tx, profileId)) !== "super_admin") throw new AppError(OPENING_STOCK_FORBIDDEN_MESSAGE, { code: "FORBIDDEN" });
}

async function readStock(db: BackendTransaction, material: { key: string; name: string; unit: string }) {
  const partId = material.key.startsWith("part:") ? material.key.slice("part:".length) : null;
  const rows = await db.offline_inventory_movements.findMany({
    where: partId
      ? { part_id: partId, deleted_at: null }
      : { part_id: null, manual_material_name: { equals: literalText(material.name), mode: "insensitive" }, deleted_at: null },
    select: { part_id: true, manual_material_name: true, unit: true, movement_type: true, quantity: true }
  });
  let balance = 0;
  let openingStock = 0;
  for (const row of rows) {
    if (buildBalanceKey(row) !== material.key) continue;
    const quantity = Number(row.quantity);
    if (row.movement_type === "OPENING_STOCK") openingStock += quantity;
    if (row.movement_type === "ISSUED") balance -= quantity;
    else if (row.movement_type === "OPENING_STOCK" || row.movement_type === "RECEIVED") balance += quantity;
  }
  return { balance: Math.round(balance * 1000) / 1000, openingStock: Math.round(openingStock * 1000) / 1000 };
}

export type RegisterMaterialInput = {
  name: string;
  itemCode: string | null;
  partNumber: string | null;
  ssRecCode: string | null;
  category: string;
  location: string | null;
  remarks: string | null;
  stockUnit: string;
  purchaseUnit: string | null;
  conversionQuantity: number | null;
  minimumStock: number | null;
  reorderQuantity: number | null;
  // 0 = register only.
  openingQuantity: number;
  unitCost: number | null;
  totalCost: number | null;
  movementDate: Date;
  createdBy: string;
  // Purchase figures entered with the material: saved as its estimated cost,
  // never on the zero-quantity registration row.
  estimate?: { context: CurrentUserContext; submissionId: string; cost: PurchaseCost };
};

// movementId null: this form was already saved (sent twice); nothing new.
export type RegisterMaterialResult = { ok: true; movementId: string | null; key: string } | { ok: false; existing: ExistingMaterial };

async function findByItemCode(db: BackendTransaction, itemCode: string): Promise<ExistingMatch | null> {
  const rows = await db.inventory_material_settings.findMany({
    where: { item_code: { equals: itemCode, mode: "insensitive" } },
    select: { part_id: true, manual_material_name: true, unit: true, item_code: true, archived_at: true }
  });
  // "insensitive" is a pattern match ("_" matches any character), so the
  // code is compared again as text.
  const row = rows.find((r) => itemCodeKey(r.item_code ?? "") === itemCodeKey(itemCode));
  if (!row) return null;
  const part = row.part_id ? await db.parts.findUnique({ where: { id: row.part_id }, select: { part_name: true } }) : null;
  return {
    key: buildBalanceKey(row),
    name: part?.part_name ?? row.manual_material_name ?? "Unknown",
    unit: row.unit,
    itemCode: row.item_code,
    archived: row.archived_at !== null,
    matchedBy: "item_code"
  };
}

async function findByName(db: BackendTransaction, name: string, unit: string): Promise<ExistingMatch | null> {
  const match = await findExistingMaterialByNormalizedName({ manualName: name, unit }, db);
  if (!match) return null;
  const settings = await db.inventory_material_settings.findMany({
    where: { part_id: null, manual_material_name: { equals: literalText(match.display_name), mode: "insensitive" } },
    select: { part_id: true, manual_material_name: true, unit: true, item_code: true, archived_at: true }
  });
  const own = settings.find((s) => buildBalanceKey(s) === match.key);
  return {
    key: match.key,
    name: match.display_name,
    unit: match.unit,
    itemCode: own?.item_code ?? null,
    archived: Boolean(own?.archived_at),
    matchedBy: "name"
  };
}

function isItemCodeConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return true;
  return error instanceof Error && error.message.includes("inventory_material_settings_item_code_unique");
}

export async function registerNewMaterial(input: RegisterMaterialInput): Promise<RegisterMaterialResult> {
  const itemCode = normalizeItemCode(input.itemCode ?? "") || null;
  const key = buildBalanceKey({ part_id: null, manual_material_name: input.name, unit: input.stockUnit });
  try {
    return await withBackendTransaction(input.createdBy, async (tx) => {
      if (input.openingQuantity > 0) await requireOpeningStockRightNow(tx, input.createdBy);
      if (input.estimate && !(await hasPriceRightNow(tx, input.estimate.context, "inventory_cost"))) throw new PricePermissionChangedError();
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const existing = (await findByName(tx, input.name, input.stockUnit)) ?? (itemCode ? await findByItemCode(tx, itemCode) : null);
      if (existing && input.estimate) {
        const sent = await tx.inventory_cost_estimates.findUnique({ where: { client_submission_id: input.estimate.submissionId } });
        if (sent && sent.material_key === existing.key && sent.entered_by === input.createdBy) return { ok: true as const, movementId: null, key: existing.key };
      }
      if (existing) return { ok: false as const, existing: { ...existing, ...(await readStock(tx, existing)) } };

      const created = await tx.offline_inventory_movements.create({
        data: {
          movement_type: "OPENING_STOCK",
          movement_date: input.movementDate,
          part_id: null,
          manual_material_name: input.name,
          manual_part_number: input.partNumber,
          ss_rec_code: input.ssRecCode,
          category: input.category,
          quantity: input.openingQuantity,
          unit: input.stockUnit,
          counterparty: input.location,
          remarks: input.remarks,
          unit_cost: input.unitCost,
          total_cost: input.totalCost,
          created_by: input.createdBy
        },
        select: { id: true }
      });

      // A settings row only when something in it was entered.
      if (itemCode || input.minimumStock !== null || input.reorderQuantity !== null || input.purchaseUnit !== null || input.estimate) {
        await upsertInventoryMaterialSettings(
          {
            partId: null,
            manualMaterialName: input.name,
            unit: input.stockUnit,
            minimumStockQuantity: input.minimumStock,
            reorderQuantity: input.reorderQuantity,
            purchaseUnit: input.purchaseUnit,
            conversionQuantity: input.conversionQuantity,
            itemCode,
            createdBy: input.createdBy
          },
          tx
        );
      }
      if (input.estimate) {
        await insertAddMaterialEstimate(tx, {
          submissionId: input.estimate.submissionId,
          key,
          name: input.name,
          unit: input.stockUnit,
          purchaseUnit: input.purchaseUnit,
          conversion: input.conversionQuantity,
          cost: input.estimate.cost,
          enteredBy: input.createdBy
        });
      }
      return { ok: true as const, movementId: created.id, key };
    });
  } catch (error) {
    // Two different materials saved with the same Item Code at once: the
    // unique index refused this one and nothing of it was saved.
    if (itemCode && isItemCodeConflict(error)) {
      const taken = await withBackendTransaction(input.createdBy, async (tx) => {
        const match = await findByItemCode(tx, itemCode);
        return match ? { ...match, ...(await readStock(tx, match)) } : null;
      });
      if (taken) return { ok: false, existing: taken };
    }
    throw error;
  }
}

export type OpeningStockTarget = { key: string; name: string; unit: string; itemCode: string | null; balance: number; openingStock: number };

// The material shown on Add Opening Stock when it was opened for an existing
// one; null when the key no longer resolves or the material is archived.
export async function getOpeningStockTarget(context: CurrentUserContext, key: string): Promise<OpeningStockTarget | null> {
  if (!canAddOpeningStock(context)) return null;
  return withBackendTransaction(context.userId, async (tx) => {
    const found = await readExisting(tx, key);
    if (!found || found.existing.archived) return null;
    const { name, unit, itemCode, balance, openingStock } = found.existing;
    return { key: found.existing.key, name, unit, itemCode, balance, openingStock };
  });
}

// The material behind a key as it is now: stored identity, codes and stock.
async function readExisting(db: BackendTransaction, key: string) {
  const material = await getOfflineInventoryMaterialByKey(key, db);
  if (!material) return null;
  const settings = await db.inventory_material_settings.findMany({
    where: material.part_id
      ? { part_id: material.part_id }
      : { part_id: null, manual_material_name: { equals: literalText(material.manual_material_name ?? ""), mode: "insensitive" } },
    select: { part_id: true, manual_material_name: true, unit: true, item_code: true, archived_at: true }
  });
  const own = settings.find((s) => buildBalanceKey(s) === material.key);
  const { key: ownKey, unit } = material;
  const existing: ExistingMaterial = {
    key: ownKey,
    name: material.display_name,
    unit,
    itemCode: own?.item_code ?? null,
    archived: Boolean(own?.archived_at),
    matchedBy: "name",
    ...(await readStock(db, { key: ownKey, name: material.manual_material_name ?? "", unit }))
  };
  return { material, existing };
}

const lockMaterial = (tx: BackendTransaction, key: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;

// Same name, stored in the other counting unit (PCS / Nos): one material by
// the opening stock import's rule, but only a person can confirm it.
async function findInOtherCountingUnit(db: BackendTransaction, name: string, unit: string): Promise<string | null> {
  const rows = await db.offline_inventory_movements.findMany({
    where: { part_id: null, deleted_at: null, manual_material_name: { not: null } },
    distinct: ["manual_material_name", "unit"],
    select: { part_id: true, manual_material_name: true, unit: true }
  });
  const match = rows.find(
    (r) => normalizeMaterialKey(r.manual_material_name) === normalizeMaterialKey(name) && unitCompatibility(unit, r.unit) === "counting_equivalent"
  );
  return match ? buildBalanceKey(match) : null;
}

export type OpeningStockInput = {
  // key: opened for an existing material. typed: entered on the page itself.
  material: { key: string } | { typed: { name: string; unit: string; category: string; partNumber: string | null; ssRecCode: string | null } };
  quantity: number;
  movementDate: Date;
  location: string | null;
  reference: string | null;
  remarks: string | null;
};

export type OpeningStockResult =
  | { ok: true; movementId: string }
  | { ok: false; reason: "recorded" | "archived" | "other_unit"; existing: ExistingMaterial };

// The only writer behind Add Opening Stock, whichever way the page was
// opened. The material is resolved again inside the transaction, under its
// lock, so opening stock (a quantity above zero) is posted at most once.
// Name, unit and category of an existing material come from the material.
export async function recordOpeningStock(context: CurrentUserContext, input: OpeningStockInput): Promise<OpeningStockResult> {
  const typed = "typed" in input.material ? { ...input.material.typed, name: normalizeDescription(input.material.typed.name) } : null;

  return withBackendTransaction(context.userId, async (tx) => {
    await requireOpeningStockRightNow(tx, context.userId);
    let key: string | null;
    if (typed) {
      // By name first, so two new entries differing only in PCS / Nos wait too.
      await lockMaterial(tx, `opening-stock-name:${normalizeMaterialKey(typed.name)}`);
      await lockMaterial(tx, buildBalanceKey({ part_id: null, manual_material_name: typed.name, unit: typed.unit }));
      key = (await findByName(tx, typed.name, typed.unit))?.key ?? null;
      if (!key) {
        const otherKey = await findInOtherCountingUnit(tx, typed.name, typed.unit);
        const other = otherKey ? await readExisting(tx, otherKey) : null;
        if (other) return { ok: false as const, reason: "other_unit" as const, existing: other.existing };
      }
    } else {
      key = (await getOfflineInventoryMaterialByKey("key" in input.material ? input.material.key : null, tx))?.key ?? null;
    }

    if (key) await lockMaterial(tx, key);
    const found = key ? await readExisting(tx, key) : null;
    if (!found && (key || !typed)) throw new AppError("Material not found in Inventory. Search for it again.", { code: "NOT_FOUND" });
    if (found) {
      const { existing } = found;
      if (existing.archived) return { ok: false as const, reason: "archived" as const, existing };
      if (existing.openingStock > 0) return { ok: false as const, reason: "recorded" as const, existing };
    }

    const identity = found
      ? {
          part_id: found.material.part_id,
          manual_material_name: found.material.manual_material_name,
          manual_part_number: found.material.manual_part_number ?? typed?.partNumber ?? null,
          ss_rec_code: found.material.ss_rec_code ?? typed?.ssRecCode ?? null,
          category: found.material.category,
          unit: found.material.unit
        }
      : {
          part_id: null,
          manual_material_name: typed!.name,
          manual_part_number: typed!.partNumber,
          ss_rec_code: typed!.ssRecCode,
          category: typed!.category,
          unit: typed!.unit
        };
    const created = await tx.offline_inventory_movements.create({
      data: {
        ...identity,
        movement_type: "OPENING_STOCK",
        movement_date: input.movementDate,
        quantity: input.quantity,
        counterparty: input.location,
        reference_number: input.reference,
        remarks: input.remarks,
        created_by: context.userId
      },
      select: { id: true }
    });
    return { ok: true as const, movementId: created.id };
  });
}
