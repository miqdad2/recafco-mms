import "server-only";

import { redirect } from "next/navigation";
import type { Prisma } from "@prisma/client";

import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { prisma } from "@/lib/db/prisma";
import { requireUser, type CurrentUserContext } from "@/lib/auth/context";
import type { KnownUnitCost } from "@/lib/store/known-cost";
import type { StockCostCorrection } from "@/lib/work-orders/closed-card-stock-price";
import { normalizeMaterialKey } from "@/lib/materials/normalize-material";
import { JOB_CARD_FINAL_STATUSES } from "@/lib/work-orders/job-card-edit";
import {
  normalizeCategory,
  OTHER_CATEGORY,
  MATERIAL_CATEGORIES,
  type BalanceItem,
  type RecentMovementRow,
  type WorkOrderOption,
  type StockStatus,
  type CategoryCostSummary,
  type TopIssuedMaterial,
  type InventorySpendingSummary,
} from "@/components/store/offline-inventory-types";

// Offline Inventory Control's own "can manage" gate — deliberately separate
// from broader work_orders/parts_requests permissions.
//
// Offline Inventory canManage Fix: the role-slug-only removal below this
// comment previously left this gate checking `store.issue` alone. On the
// deployed environment, Maintenance Manager was granted the dedicated
// `offline_inventory.issue` permission (seeded in migration
// 20260720130100_workflow_redesign_unit3_roles_permissions) instead of/in
// addition to `store.issue` — a permission this function never checked — so
// canManage came back false even though the DB grant was correct. Mirrors
// the same explicit role-slug + permission-fallback pattern already used by
// `canReceiveIssueMaterials()` in lib/parts-requests/visibility.ts: System
// Administrator (super_admin), Maintenance Manager, and Maintenance Data
// Entry are always allowed regardless of which permission key their grant
// happens to use; anyone else still needs the real `offline_inventory.issue`
// or `store.issue` permission. Viewer/read-only roles remain excluded.
export function canManageOfflineInventory(context: CurrentUserContext): boolean {
  return (
    context.role?.slug === "super_admin" ||
    context.role?.slug === "maintenance_manager" ||
    context.role?.slug === "maintenance_data_entry" ||
    context.permissions.includes("offline_inventory.issue") ||
    context.permissions.includes("store.issue")
  );
}

export async function requireOfflineInventoryManage() {
  const context = await requireUser();
  if (!canManageOfflineInventory(context)) {
    redirect("/store/offline-inventory?error=permission-denied");
  }
  return context;
}

// Store Materials Issue Page Simplification Unit Task 2: read-only, purely
// informational — the balance this returns is never used to block a send
// (issueMaterials has no balance check at all). It only drives a soft
// "no store balance recorded" helper note so Store isn't left wondering why
// the number here doesn't match what's physically on the shelf.
//
// Performance Optimization Unit 3, Task 1: previously ran one unaggregated
// findMany per requested item (loading every matching movement row and
// summing in JS) — now a single SQL-side groupBy covering every requested
// item at once, summing quantities in Postgres instead of pulling full rows.
// Matches the original per-item semantics exactly: manual-name matching is
// case-insensitive and NOT scoped by unit (this function never filtered by
// unit, unlike buildBalanceKey() elsewhere), so quantities across different
// units for the same manual name are still summed together, same as before.
export async function getMaterialBalancesForItems(
  items: { part_id: string | null; description: string }[]
): Promise<Map<string, number>> {
  const results = new Map<string, number>();
  if (items.length === 0) return results;

  const partIds = [...new Set(items.filter((i) => i.part_id).map((i) => i.part_id!))];
  const manualNames = [...new Set(items.filter((i) => !i.part_id).map((i) => i.description))];

  const orConditions: Array<Record<string, unknown>> = [];
  if (partIds.length) orConditions.push({ part_id: { in: partIds }, deleted_at: null });
  if (manualNames.length) {
    orConditions.push({
      part_id: null,
      deleted_at: null,
      OR: manualNames.map((name) => ({ manual_material_name: { equals: name, mode: "insensitive" } })),
    });
  }
  if (orConditions.length === 0) return results;

  const grouped = await prisma.offline_inventory_movements.groupBy({
    by: ["part_id", "manual_material_name", "movement_type"],
    where: { OR: orConditions },
    _sum: { quantity: true },
  });

  const balanceByPartId = new Map<string, number>();
  const balanceByManualNameLower = new Map<string, number>();
  for (const g of grouped) {
    const qty = Number(g._sum.quantity ?? 0);
    const delta = g.movement_type === "ISSUED" ? -qty : g.movement_type === "RECEIVED" || g.movement_type === "OPENING_STOCK" ? qty : 0;
    if (g.part_id) {
      balanceByPartId.set(g.part_id, (balanceByPartId.get(g.part_id) ?? 0) + delta);
    } else if (g.manual_material_name) {
      const nameKey = g.manual_material_name.toLowerCase();
      balanceByManualNameLower.set(nameKey, (balanceByManualNameLower.get(nameKey) ?? 0) + delta);
    }
  }

  for (const item of items) {
    const key = item.part_id ?? item.description;
    const bal = item.part_id
      ? balanceByPartId.get(item.part_id) ?? 0
      : balanceByManualNameLower.get(item.description.toLowerCase()) ?? 0;
    results.set(key, bal);
  }
  return results;
}

// Exported so app/actions/offline-inventory.ts can derive the same per-material
// identity key for its advisory-lock-based concurrency guard on Issue Material
// (Backend Reliability Fix Unit 1, Task 1) — the lock key must match this
// function exactly, or two different code paths could compute different keys
// for the same physical material and fail to serialize against each other.
export function buildBalanceKey(m: {
  part_id: string | null;
  manual_material_name: string | null;
  unit: string;
}): string {
  if (m.part_id) return `part:${m.part_id}`;
  return `manual:${(m.manual_material_name ?? "").toLowerCase().trim()}|${m.unit.toLowerCase().trim()}`;
}

export type OfflineInventoryBalance = {
  balanceItems: BalanceItem[];
  totalOpeningStock: number;
  totalReceived: number;
  totalIssued: number;
  balance: number;
  // Inventory Cost and Stock Value Foundation Unit 10G.61, Task 6 — sums of
  // the per-item values below, for the page's cost summary card(s). Callers
  // without cost permission simply never read these (the UI gates on
  // canViewCosts before rendering anything cost-related), so there's no
  // separate "stripped" variant of this function.
  totalStockValue: number;
  totalReceivedValue: number;
  totalIssuedValue: number;
  // Inventory Dashboard Spending and Simple Low Stock Rules Unit 10G.63,
  // Task 2 — "Low Stock / Needs Attention": count of items whose
  // stock_status is Low Stock, Out of Stock, Negative Stock, OR Review
  // Required (Unit 10G.62 excluded Review Required here; this unit
  // explicitly folds it back in, per the task's own redefinition).
  lowStockCount: number;
  // Archived materials with a zero balance — kept out of balanceItems (and
  // so out of every list, count and selection built from it) and listed
  // only in the Super Admin Archived Materials view. The movement totals
  // above still cover every movement, archived materials included, so
  // ledger-wide figures never change because something was archived. An
  // archived material that somehow has stock again stays in balanceItems,
  // flagged as a review issue, so stock is never hidden.
  archivedItems: BalanceItem[];
};

// A master value set through Edit Material wins over the value read from
// movements: null = never edited, "" = deliberately cleared.
function masterValue(edited: string | null | undefined, fromMovements: string | null): string | null {
  if (edited === null || edited === undefined) return fromMovements;
  return edited === "" ? null : edited;
}

export const ARCHIVED_WITH_STOCK_ISSUE = "Archived material has stock — restore it or issue the stock";

// Hidden from Inventory Control: archived and nothing left in stock.
export function isHiddenArchivedMaterial(item: Pick<BalanceItem, "archived_at" | "balance">): boolean {
  return item.archived_at !== null && item.balance === 0;
}

// Performance Optimization Unit 3, Task 1: previously loaded every non-deleted
// movement row (unbounded — grows forever with history) and aggregated
// balances in JS. Now does the summing in Postgres via groupBy, and fetches
// only ONE metadata row per material identity (via distinct+orderBy, which
// Prisma/Postgres implement as `DISTINCT ON`) instead of every row — so this
// query's cost scales with the number of distinct materials, not the number
// of movements ever recorded. Returns the exact same BalanceItem[] shape the
// UI already expects; the client-side search/filter behavior in
// store-balance-view.tsx (material name, part number, SS Rec. Code, category,
// location/bin) is unaffected since it already operated on one row per
// material, not raw movements.
//
// Known, accepted behavior difference from the old JS-aggregation version:
// grouping/distinct is by exact (part_id, manual_material_name, unit), not
// the case-normalized key buildBalanceKey() uses. In practice this never
// differs — Receive/Issue always reuse an existing material's exact stored
// casing via a <select> (see receive-material-form.tsx); free-typed manual
// names only happen once, at first creation. If two movements for "the same"
// material genuinely used different casing (a pre-existing data-entry
// mistake, not something this change introduces), their balances still merge
// correctly under the same normalized key below, but which movement's
// category/location "wins" for display is no longer strictly guaranteed to
// be the single most-recent one across both variants.
// Staff-Friendly Default View — a material counts as "recent" when it was
// added, moved or edited within this many days (see last_updated_at).
const RECENT_MATERIAL_DAYS = 30;

export function recentMaterialsSince(): string {
  return new Date(Date.now() - RECENT_MATERIAL_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

export async function getOfflineInventoryBalance(): Promise<OfflineInventoryBalance> {
  const distinctOrderBy = [
    { part_id: "asc" as const },
    { manual_material_name: "asc" as const },
    { unit: "asc" as const },
    { movement_date: "desc" as const },
    { created_at: "desc" as const },
  ];

  const [grouped, latestPerMaterial, latestOpeningStock, latestCostPerMaterial, settingsRows] = await Promise.all([
    // One row per (material identity, movement_type) — summed in SQL.
    // Inventory Cost and Stock Value Foundation Unit 10G.61, Task 2: also
    // sums total_cost per (identity, movement_type) — null-safe (Prisma/SQL
    // SUM ignores nulls), so a mix of priced and unpriced movements for the
    // same material still yields a meaningful partial total rather than null.
    prisma.offline_inventory_movements.groupBy({
      by: ["part_id", "manual_material_name", "unit", "movement_type"],
      where: { deleted_at: null },
      _sum: { quantity: true, total_cost: true },
      // Newest touch of any movement of this identity (last_updated_at).
      _max: { created_at: true, updated_at: true },
    }),
    // One row per material identity — its single most recent movement, for
    // display_name/part_number/ss_rec_code/category/last_movement_date.
    prisma.offline_inventory_movements.findMany({
      where: { deleted_at: null },
      distinct: ["part_id", "manual_material_name", "unit"],
      orderBy: distinctOrderBy,
      select: {
        part_id: true,
        manual_material_name: true,
        manual_part_number: true,
        ss_rec_code: true,
        unit: true,
        category: true,
        movement_date: true,
        parts: { select: { part_name: true, part_number: true } },
      },
    }),
    // Location / Bin is only ever captured on Opening Stock movements —
    // one row per material identity, its most recent Opening Stock entry.
    prisma.offline_inventory_movements.findMany({
      where: { deleted_at: null, movement_type: "OPENING_STOCK", counterparty: { not: null } },
      distinct: ["part_id", "manual_material_name", "unit"],
      orderBy: distinctOrderBy,
      select: { part_id: true, manual_material_name: true, unit: true, counterparty: true },
    }),
    // Inventory Cost and Stock Value Foundation Unit 10G.61, Task 9 — the
    // "simple last unit cost method": one row per material identity, its
    // single most recent movement AMONG THOSE THAT RECORDED A unit_cost
    // (any movement type — Received, Opening Stock, or a future priced
    // Adjustment). A material with no priced movement at all simply isn't
    // in this list, so last_unit_cost stays null for it below.
    // Issues are excluded: since 20261223 an ISSUED movement stores the price
    // it was issued at (possibly typed by hand), which must never become the
    // material's stock cost.
    prisma.offline_inventory_movements.findMany({
      where: { deleted_at: null, unit_cost: { not: null }, movement_type: { not: "ISSUED" } },
      distinct: ["part_id", "manual_material_name", "unit"],
      orderBy: distinctOrderBy,
      select: { part_id: true, manual_material_name: true, unit: true, unit_cost: true },
    }),
    // Inventory Clarity, Low Stock, and Bulk Unit Balance Unit 10G.62, Task
    // 2 — every configured minimum-stock/reorder-quantity row; the table is
    // one row per material identity (no distinct/orderBy needed).
    prisma.inventory_material_settings.findMany({
      select: {
        part_id: true,
        manual_material_name: true,
        unit: true,
        minimum_stock_quantity: true,
        reorder_quantity: true,
        purchase_unit: true,
        conversion_quantity: true,
        updated_at: true,
        item_code: true,
        archived_at: true,
        category: true,
        part_number: true,
        ss_rec_code: true,
        location: true,
        remarks: true,
      },
    }),
  ]);

  const metaByKey = new Map(latestPerMaterial.map((m) => [buildBalanceKey(m), m]));
  const locationByKey = new Map(latestOpeningStock.map((m) => [buildBalanceKey(m), m.counterparty]));
  const lastUnitCostByKey = new Map(
    latestCostPerMaterial.map((m) => [buildBalanceKey(m), m.unit_cost !== null ? Number(m.unit_cost) : null])
  );
  const settingsByKey = new Map(settingsRows.map((s) => [buildBalanceKey(s), s]));

  let totalOpeningStock = 0;
  let totalReceived     = 0;
  let totalIssued       = 0;
  let totalReceivedValue = 0;
  let totalIssuedValue   = 0;

  const balanceAccum = new Map<string, BalanceItem>();

  for (const g of grouped) {
    const key = buildBalanceKey(g);
    const qty = Number(g._sum.quantity ?? 0);
    const costSum = g._sum.total_cost !== null ? Number(g._sum.total_cost) : 0;

    if (!balanceAccum.has(key)) {
      const meta = metaByKey.get(key);
      if (!meta) continue; // every grouped key has at least one movement, so a meta row must exist
      const settings = settingsByKey.get(key);
      balanceAccum.set(key, {
        key,
        part_id:              meta.part_id,
        display_name:         meta.parts?.part_name ?? meta.manual_material_name ?? "Unknown",
        part_number:          masterValue(settings?.part_number, meta.parts?.part_number ?? meta.manual_part_number ?? null),
        ss_rec_code:          masterValue(settings?.ss_rec_code, meta.ss_rec_code),
        category:             settings?.category || (meta.category ? normalizeCategory(meta.category) : OTHER_CATEGORY),
        location:             masterValue(settings?.location, locationByKey.get(key) ?? null),
        manual_material_name: meta.manual_material_name,
        unit:                 meta.unit,
        total_opening_stock:  0,
        total_received:       0,
        total_issued:         0,
        balance:              0,
        last_movement_date:   meta.movement_date.toISOString(),
        // Starts at the settings row's last edit (or the last movement
        // date); raised below by each movement group's newest timestamp.
        last_updated_at:      (settings?.updated_at ?? meta.movement_date).toISOString(),
        last_unit_cost:       lastUnitCostByKey.get(key) ?? null,
        stock_value:          0,
        received_value:       0,
        issued_value:         0,
        minimum_stock_quantity: settings?.minimum_stock_quantity !== undefined && settings?.minimum_stock_quantity !== null ? Number(settings.minimum_stock_quantity) : null,
        reorder_quantity:       settings?.reorder_quantity !== undefined && settings?.reorder_quantity !== null ? Number(settings.reorder_quantity) : null,
        ...(settings ? unitSetupFromSettings(settings) : { purchase_unit: null, conversion_quantity: null }),
        stock_status:           "ok", // finalized below, once every movement has been summed
        unit_issue:
          !meta.unit.trim()
            ? "Missing unit"
            : settings && (settings.purchase_unit !== null) !== (settings.conversion_quantity !== null)
              ? "Purchase unit setup is incomplete"
              : null, // the cross-unit name check is added below
        item_code:   settings?.item_code ?? null,
        archived_at: settings?.archived_at?.toISOString() ?? null,
        notes:       settings?.remarks ?? null,
      });
    }

    const touched = [g._max.created_at, g._max.updated_at].filter((d): d is Date => d !== null);
    const accum = balanceAccum.get(key)!;
    for (const d of touched) {
      if (d.toISOString() > accum.last_updated_at) accum.last_updated_at = d.toISOString();
    }

    const item = balanceAccum.get(key)!;
    if (g.movement_type === "OPENING_STOCK") {
      totalOpeningStock  += qty;
      item.total_opening_stock += qty;
      item.balance        += qty;
      // Opening Stock's own cost counts toward stock value via
      // last_unit_cost below, not as a separate "received value" bucket —
      // it isn't a receipt from a supplier, it's the starting balance.
    } else if (g.movement_type === "RECEIVED") {
      totalReceived       += qty;
      item.total_received += qty;
      item.balance        += qty;
      item.received_value += costSum;
      totalReceivedValue  += costSum;
    } else if (g.movement_type === "ISSUED") {
      totalIssued          += qty;
      item.total_issued    += qty;
      item.balance         -= qty;
      item.issued_value    += costSum;
      totalIssuedValue     += costSum;
    }
  }

  // Inventory Clarity, Low Stock, and Bulk Unit Balance Unit 10G.62, Task 4
  // — a manual (non-catalog) material identity is flagged for review when
  // the SAME material name (case-insensitive) also appears under a
  // DIFFERENT unit elsewhere in Offline Inventory — a real, computable
  // "unit mismatch detected" signal (e.g. "Engine Oil" once entered as
  // LITER and once as LTR would otherwise silently sit as two unrelated
  // balances with no indication anything is off).
  const unitsByManualNameLower = new Map<string, Set<string>>();
  for (const item of balanceAccum.values()) {
    if (item.part_id) continue;
    // An archived, empty material is no longer "another unit in use".
    if (isHiddenArchivedMaterial(item)) continue;
    const nameKey = (item.manual_material_name ?? "").toLowerCase().trim();
    if (!nameKey) continue;
    if (!unitsByManualNameLower.has(nameKey)) unitsByManualNameLower.set(nameKey, new Set());
    unitsByManualNameLower.get(nameKey)!.add(item.unit.toLowerCase().trim());
  }

  // Task 9/10 — stock value = balance * last unit cost, except a negative
  // (or zero-with-unknown-cost) balance always shows as 0 rather than a
  // negative or fabricated amount; the UI shows a "Review required" note
  // for the negative case instead of hiding it.
  let totalStockValue = 0;
  let lowStockCount = 0;
  const archivedItems: BalanceItem[] = [];
  for (const item of balanceAccum.values()) {
    item.stock_value = item.balance > 0 && item.last_unit_cost !== null ? item.balance * item.last_unit_cost : 0;
    if (isHiddenArchivedMaterial(item)) {
      item.stock_status = "out_of_stock";
      archivedItems.push(item);
      continue;
    }
    totalStockValue += item.stock_value;
    if (item.archived_at !== null && item.unit_issue === null) item.unit_issue = ARCHIVED_WITH_STOCK_ISSUE;

    // Inventory Dashboard Spending and Simple Low Stock Rules Unit 10G.63,
    // Task 1 — priority: Negative Stock, then Out of Stock, then Low Stock,
    // THEN Review Required, then OK. Unit 10G.62 had Review Required
    // ahead of Out of Stock/Low Stock, which could silently replace a more
    // basic, actionable "this is low/out" reading with a vaguer "review
    // this" one — moving it to just above OK means a genuinely low/out/
    // negative item always shows that plain meaning first, and Review
    // Required only ever shows for an item that would otherwise look "OK"
    // but has a real, separate data-quality concern (a unit mismatch)
    // worth a second look.
    //
    // Low Stock itself: a configured minimum_stock_quantity always wins
    // when present (balance <= minimum). With NO minimum configured, Task
    // 1's simple default rule applies instead of the old "any balance > 0
    // is fine" behavior — balance === 1 is Low Stock, balance >= 2 is OK.
    const nameKey = (item.manual_material_name ?? "").toLowerCase().trim();
    const hasUnitMismatch = !item.part_id && (unitsByManualNameLower.get(nameKey)?.size ?? 0) > 1;
    const isLowStock =
      item.minimum_stock_quantity !== null ? item.balance <= item.minimum_stock_quantity : item.balance === 1;
    const status: StockStatus =
      item.balance < 0
        ? "negative"
        : item.balance === 0
          ? "out_of_stock"
          : isLowStock
            ? "low_stock"
            : hasUnitMismatch
              ? "review_required"
              : "ok";
    item.stock_status = status;
    // Kept separately from the status: a low/out/negative row still shows
    // its plain status, and Review Issues can list the unit problem too.
    if (hasUnitMismatch && item.unit_issue === null) {
      item.unit_issue = "Same material is also recorded with another unit";
    }
    // Task 2 — "Low Stock Items" (Needs Attention) now also counts Review
    // Required, matching the task's explicit redefinition of that card/
    // filter (Unit 10G.62 deliberately excluded it; this unit reverses
    // that call at the task's own request).
    if (status === "low_stock" || status === "out_of_stock" || status === "negative" || status === "review_required") {
      lowStockCount += 1;
    }
  }

  const balance      = totalOpeningStock + totalReceived - totalIssued;
  const balanceItems = Array.from(balanceAccum.values())
    .filter((item) => !isHiddenArchivedMaterial(item))
    .sort((a, b) => a.display_name.localeCompare(b.display_name));
  archivedItems.sort((a, b) => a.display_name.localeCompare(b.display_name));

  return {
    balanceItems,
    totalOpeningStock,
    totalReceived,
    totalIssued,
    balance,
    totalStockValue,
    totalReceivedValue,
    totalIssuedValue,
    lowStockCount,
    archivedItems,
  };
}

// Closure Review Work and Material Cost Unit 10G.72, Task 5 — the exact same
// "last unit cost" method Unit 10G.61 established (getOfflineInventoryBalance's
// own latestCostPerMaterial query above: the single most recent movement,
// of any type, AMONG THOSE THAT RECORDED a unit_cost, per material
// identity), scoped to only the identities the caller needs rather than a
// full store-wide balance sweep. Returns null (never 0) for any identity
// with no priced movement recorded at all — callers must show "Unpriced"
// for those, never invent a cost.
export async function getLastUnitCostsForIdentities(
  identities: { part_id: string | null; manual_material_name: string | null; unit: string }[],
  db: typeof prisma | BackendTransaction = prisma
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  for (const id of identities) result.set(buildBalanceKey(id), null);
  if (identities.length === 0) return result;

  const identityOr: Prisma.offline_inventory_movementsWhereInput[] = identities.map((id) =>
    id.part_id
      ? { part_id: id.part_id, deleted_at: null }
      : {
          part_id: null,
          manual_material_name: { equals: id.manual_material_name ?? "", mode: "insensitive" as const },
          unit: { equals: id.unit, mode: "insensitive" as const },
          deleted_at: null,
        }
  );

  const rows = await db.offline_inventory_movements.findMany({
    // Not ISSUED: an issue's stored price is never the material's last cost.
    where: { OR: identityOr, unit_cost: { not: null }, movement_type: { not: "ISSUED" } },
    distinct: ["part_id", "manual_material_name", "unit"],
    orderBy: [
      { part_id: "asc" as const },
      { manual_material_name: "asc" as const },
      { unit: "asc" as const },
      { movement_date: "desc" as const },
      { created_at: "desc" as const },
    ],
    select: { part_id: true, manual_material_name: true, unit: true, unit_cost: true },
  });

  for (const r of rows) result.set(buildBalanceKey(r), r.unit_cost !== null ? Number(r.unit_cost) : null);
  return result;
}

// Closed Job Cards (lib/work-orders/closed-card-stock-price.ts): every priced
// non-ISSUED movement of these materials that could have been the stock price
// at some closure between `oldestCutoff` and `newestCutoff` — recorded by the
// newest cutoff, and not deleted before the oldest one — each with its unit
// cost corrections, so the cost in force at a past moment is known. The caller
// picks the price per Job Card in memory (stockPricesAsOf). Read-only.
export async function getPricedStockHistoryForIdentities(
  identities: { part_id: string | null; manual_material_name: string | null; unit: string }[],
  oldestCutoff: Date,
  newestCutoff: Date,
  db: typeof prisma | BackendTransaction = prisma
) {
  if (identities.length === 0) return [];
  const identityOr: Prisma.offline_inventory_movementsWhereInput[] = identities.map((id) =>
    id.part_id
      ? { part_id: id.part_id }
      : {
          part_id: null,
          manual_material_name: { equals: id.manual_material_name ?? "", mode: "insensitive" as const },
          unit: { equals: id.unit, mode: "insensitive" as const },
        }
  );
  const rows = await db.offline_inventory_movements.findMany({
    where: {
      AND: [
        { OR: identityOr },
        { OR: [{ deleted_at: null }, { deleted_at: { gt: oldestCutoff } }] },
      ],
      unit_cost: { not: null },
      movement_type: { not: "ISSUED" },
      created_at: { lte: newestCutoff },
    },
    select: { id: true, part_id: true, manual_material_name: true, unit: true, unit_cost: true, movement_date: true, created_at: true, deleted_at: true },
  });
  const corrections = await getUnitCostCorrectionsFor(rows.map((r) => r.id), db);
  return rows.map((r) => ({
    key: buildBalanceKey(r),
    unitCost: Number(r.unit_cost),
    movementDate: r.movement_date,
    createdAt: r.created_at,
    deletedAt: r.deleted_at,
    corrections: corrections.get(r.id) ?? [],
  }));
}

/** Every correction of these stock records, oldest first (inventory_unit_cost_corrections). */
export async function getUnitCostCorrectionsFor(
  movementIds: string[],
  db: typeof prisma | BackendTransaction = prisma
): Promise<Map<string, StockCostCorrection[]>> {
  const result = new Map<string, StockCostCorrection[]>();
  if (movementIds.length === 0) return result;
  const rows = await db.inventory_unit_cost_corrections.findMany({
    where: { movement_id: { in: movementIds } },
    orderBy: { corrected_at: "asc" },
    select: { movement_id: true, corrected_at: true, previous_unit_cost: true },
  });
  for (const r of rows) {
    const list = result.get(r.movement_id) ?? [];
    list.push({ correctedAt: r.corrected_at, previousUnitCost: r.previous_unit_cost !== null ? Number(r.previous_unit_cost) : null });
    result.set(r.movement_id, list);
  }
  return result;
}

// Inventory Clarity, Low Stock, and Bulk Unit Balance Unit 10G.62, Task 2/3
// — called only from addNewMaterialAction, and only when the user actually
// entered a minimum stock and/or reorder quantity (never creates an empty
// settings row just because a material was added). find-then-create/update
// rather than a DB-level upsert — this table has no single Prisma-visible
// unique constraint to upsert against (its real uniqueness is two partial,
// case-insensitive indexes the migration created directly in SQL), and
// Add New Material's own pre-existing duplicate-material guard already
// prevents two rows from ever being created for the same identity through
// this one call site.
//
// Inventory-First Material Request Workflow: also stores the material's
// unit setup (purchaseUnit/conversionQuantity — both null = bought in the
// stock unit). Every value field is optional: undefined leaves that column
// as it is, so saving the unit setup never wipes a minimum stock level and
// vice versa.
export async function upsertInventoryMaterialSettings(opts: {
  itemCode?: string | null;
  partId: string | null;
  manualMaterialName: string | null;
  unit: string;
  minimumStockQuantity?: number | null;
  reorderQuantity?: number | null;
  purchaseUnit?: string | null;
  conversionQuantity?: number | null;
  createdBy: string;
}, db: Prisma.TransactionClient = prisma): Promise<void> {
  const values = {
    ...(opts.itemCode !== undefined ? { item_code: opts.itemCode } : {}),
    ...(opts.minimumStockQuantity !== undefined ? { minimum_stock_quantity: opts.minimumStockQuantity } : {}),
    ...(opts.reorderQuantity !== undefined ? { reorder_quantity: opts.reorderQuantity } : {}),
    ...(opts.purchaseUnit !== undefined ? { purchase_unit: opts.purchaseUnit } : {}),
    ...(opts.conversionQuantity !== undefined ? { conversion_quantity: opts.conversionQuantity } : {}),
  };
  const where = opts.partId
    ? { part_id: opts.partId }
    : {
        part_id: null,
        manual_material_name: { equals: opts.manualMaterialName ?? "", mode: "insensitive" as const },
        unit: { equals: opts.unit, mode: "insensitive" as const },
      };

  const existing = await db.inventory_material_settings.findFirst({ where });
  if (existing) {
    await db.inventory_material_settings.update({
      where: { id: existing.id },
      data: { ...values, updated_at: new Date() },
    });
  } else {
    await db.inventory_material_settings.create({
      data: {
        part_id: opts.partId,
        manual_material_name: opts.manualMaterialName,
        unit: opts.unit,
        ...values,
        created_by: opts.createdBy,
      },
    });
  }
}

// Inventory Dashboard Spending and Simple Low Stock Rules Unit 10G.63,
// Task 4/5/6/7 — one bounded query (every RECEIVED/ISSUED movement in the
// current calendar year — a reasonable bound for a first version, same
// "good enough for now" scope as the rest of this ledger's dashboard-style
// reads) does all the bucketing in JS: issued value this week/month/year,
// received value this month, cost-by-category (month/year issued, month
// received, plus current stock value folded in from the already-computed
// balanceItems so this needs no second stock-value calculation), and top
// issued materials this month. "This Week" = the rolling last 7 days
// (today back 6 days); "This Month"/"This Year" = calendar month/year to
// date — simple, predictable definitions for a first version.
//
// Every value here is cost data — the caller (the page) is responsible
// for stripping/zeroing this entire summary for a viewer without cost
// permission before it reaches a client component, exactly like
// balanceItemsForClient does for BalanceItem's cost fields.
export async function getInventorySpendingSummary(balanceItems: BalanceItem[]): Promise<InventorySpendingSummary> {
  const now = new Date();
  const startOfYear = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const startOfWeek = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6));

  const currentStockValueByCategory = new Map<string, number>();
  for (const item of balanceItems) {
    currentStockValueByCategory.set(item.category, (currentStockValueByCategory.get(item.category) ?? 0) + item.stock_value);
  }

  const rows = await prisma.offline_inventory_movements.findMany({
    where: { deleted_at: null, movement_type: { in: ["ISSUED", "RECEIVED"] }, movement_date: { gte: startOfYear } },
    select: {
      part_id: true,
      manual_material_name: true,
      unit: true,
      category: true,
      movement_type: true,
      movement_date: true,
      quantity: true,
      unit_cost: true,
      total_cost: true,
      parts: { select: { part_name: true } },
    },
  });

  let issuedValueThisWeek = 0;
  let issuedValueThisMonth = 0;
  let issuedValueThisYear = 0;
  let receivedValueThisMonth = 0;
  let unpricedIssuedCount = 0;
  const categoryMap = new Map<string, { issuedThisMonth: number; issuedThisYear: number; receivedThisMonth: number }>();
  const materialMap = new Map<string, TopIssuedMaterial>();

  for (const r of rows) {
    const qty = Number(r.quantity);
    // Task 4 — total_cost where available; quantity * unit_cost when only
    // that's present; excluded from every value sum when neither exists.
    const effectiveCost =
      r.total_cost !== null ? Number(r.total_cost) : r.unit_cost !== null ? qty * Number(r.unit_cost) : null;
    const category = normalizeCategory(r.category);
    const cat = categoryMap.get(category) ?? { issuedThisMonth: 0, issuedThisYear: 0, receivedThisMonth: 0 };
    categoryMap.set(category, cat);

    if (r.movement_type === "ISSUED") {
      if (effectiveCost === null) unpricedIssuedCount += 1;
      const cost = effectiveCost ?? 0;
      if (r.movement_date >= startOfYear) {
        issuedValueThisYear += cost;
        cat.issuedThisYear += cost;
      }
      if (r.movement_date >= startOfMonth) {
        issuedValueThisMonth += cost;
        cat.issuedThisMonth += cost;

        const key = buildBalanceKey(r);
        const existing = materialMap.get(key);
        if (existing) {
          existing.issuedQuantity += qty;
          existing.issuedValue += cost;
          if (r.movement_date.toISOString() > existing.lastIssuedDate) existing.lastIssuedDate = r.movement_date.toISOString();
        } else {
          materialMap.set(key, {
            key,
            display_name: r.parts?.part_name ?? r.manual_material_name ?? "Unknown",
            unit: r.unit,
            issuedQuantity: qty,
            issuedValue: cost,
            lastIssuedDate: r.movement_date.toISOString(),
          });
        }
      }
      if (r.movement_date >= startOfWeek) issuedValueThisWeek += cost;
    } else if (r.movement_type === "RECEIVED") {
      const cost = effectiveCost ?? 0;
      if (r.movement_date >= startOfMonth) {
        receivedValueThisMonth += cost;
        cat.receivedThisMonth += cost;
      }
    }
  }

  const categoryCostSummary: CategoryCostSummary[] = Array.from(categoryMap.entries())
    .map(([category, v]) => ({ category, ...v, currentStockValue: currentStockValueByCategory.get(category) ?? 0 }))
    .sort((a, b) => b.issuedThisMonth - a.issuedThisMonth);

  const topIssuedMaterials = Array.from(materialMap.values())
    .sort((a, b) => b.issuedValue - a.issuedValue)
    .slice(0, 10);

  return {
    issuedValueThisWeek,
    issuedValueThisMonth,
    issuedValueThisYear,
    receivedValueThisMonth,
    unpricedIssuedCount,
    categoryCostSummary,
    topIssuedMaterials,
  };
}

export type OfflineInventorySearchMatch = {
  key: string;
  part_id: string | null;
  manual_material_name: string | null;
  display_name: string;
  part_number: string | null;
  ss_rec_code: string | null;
  unit: string;
  category: string;
  location: string | null;
  balance: number;
  last_movement_date: string;
  // Job Card Required Materials Estimated Cost Visibility Unit 10G.73
  // (second unit of this name), Task 1/5 — the same Unit 10G.61 "last unit
  // cost" method (getLastUnitCostsForIdentities), null when the caller
  // lacks cost permission (never computed/queried at all in that case — see
  // searchOfflineInventoryMaterials's own canViewCosts parameter) or when
  // the material genuinely has no priced movement recorded.
  last_unit_cost: number | null;
  // Job Card Materials Request UX and Existing Inventory Selection Fix —
  // the same status this material would show on the main Inventory Control
  // list (getOfflineInventoryBalance's own negative/out_of_stock/low_stock/
  // ok rules, using minimum_stock_quantity when configured), so a
  // suggestion's status badge never disagrees with the real list. The list's
  // own "review_required" (cross-unit name mismatch) leg is not computed
  // here — too costly to check per keystroke for a top-N candidate set —
  // so this never returns "review_required", only the other four.
  stock_status: Exclude<StockStatus, "review_required">;
  // Inventory-First Material Request Workflow — the material's saved unit
  // setup (inventory_material_settings): how the supplier sells it and how
  // many `unit` (stock units) are inside 1 of it. Both null = bought in
  // the stock unit (1:1).
  purchase_unit: string | null;
  conversion_quantity: number | null;
  item_code: string | null;
  // Default Job Card Price (KWD per `unit`), added by the Job Card actions
  // only for viewers of Job Card prices; null = none saved.
  default_job_card_price?: number | null;
  // What a Job Card line of this material starts with (lib/store/known-cost.ts);
  // same visibility as above.
  known_cost?: KnownUnitCost | null;
};

// Settings-row identity → the same Prisma where-clause shape every
// identity-scoped movement query in this file uses.
function identityWhere(c: { part_id: string | null; manual_material_name: string | null; unit: string }) {
  return c.part_id
    ? { part_id: c.part_id, deleted_at: null }
    : {
        part_id: null,
        manual_material_name: { equals: c.manual_material_name ?? "", mode: "insensitive" as const },
        unit: { equals: c.unit, mode: "insensitive" as const },
        deleted_at: null,
      };
}

// Required Materials Inventory Matching Unit 5, Task 2: Required Materials
// autocomplete search. Same balance-aggregation shape as
// getOfflineInventoryBalance() above (groupBy in Postgres, one metadata row
// per distinct material identity via `distinct`) but scoped to a small
// top-N candidate set instead of every material, so this stays cheap enough
// to call on every keystroke (debounced client-side). Never loads raw
// movement rows — only grouped sums and one metadata row per candidate.
export async function searchOfflineInventoryMaterials(opts: {
  query: string;
  unit?: string | null;
  partNumber?: string | null;
  limit?: number;
  // Job Card Required Materials Estimated Cost Visibility Unit 10G.73
  // (second unit of this name), Task 1/5 — defaults to false so every other
  // existing caller of this function keeps its current behavior (no cost
  // query run, last_unit_cost always null) unless it explicitly opts in.
  canViewCosts?: boolean;
}): Promise<OfflineInventorySearchMatch[]> {
  const trimmed = opts.query.trim();
  if (trimmed.length < 2) return [];
  const limit = Math.min(opts.limit ?? 10, 25);

  // Item Code lives on the settings row, not on movements: materials whose
  // Item Code matches are added to the search as identities. Archived
  // materials are looked up once so they can be left out below (only while
  // their balance is 0 — the same rule as the Inventory Control list).
  const [itemCodeMatches, archivedRows] = await Promise.all([
    prisma.inventory_material_settings.findMany({
      where: {
        OR: [
          { item_code: { contains: trimmed, mode: "insensitive" } },
          { part_number: { contains: trimmed, mode: "insensitive" } },
          { ss_rec_code: { contains: trimmed, mode: "insensitive" } },
        ],
      },
      select: { part_id: true, manual_material_name: true, unit: true },
      take: limit,
    }),
    prisma.inventory_material_settings.findMany({
      where: { archived_at: { not: null } },
      select: { part_id: true, manual_material_name: true, unit: true },
    }),
  ]);
  const archivedKeys = new Set(archivedRows.map((r) => buildBalanceKey(r)));

  const filters: Prisma.offline_inventory_movementsWhereInput[] = [
    { deleted_at: null },
    {
      OR: [
        { manual_material_name: { contains: trimmed, mode: "insensitive" } },
        { manual_part_number: { contains: trimmed, mode: "insensitive" } },
        { ss_rec_code: { contains: trimmed, mode: "insensitive" } },
        { parts: { part_name: { contains: trimmed, mode: "insensitive" } } },
        { parts: { part_number: { contains: trimmed, mode: "insensitive" } } },
        ...itemCodeMatches.map(identityWhere),
      ],
    },
  ];
  if (opts.unit?.trim()) {
    filters.push({ unit: { equals: opts.unit.trim(), mode: "insensitive" } });
  }
  if (opts.partNumber?.trim()) {
    const pn = opts.partNumber.trim();
    filters.push({
      OR: [
        { manual_part_number: { contains: pn, mode: "insensitive" } },
        { parts: { part_number: { contains: pn, mode: "insensitive" } } },
      ],
    });
  }

  const distinctOrderBy = [
    { part_id: "asc" as const },
    { manual_material_name: "asc" as const },
    { unit: "asc" as const },
    { movement_date: "desc" as const },
    { created_at: "desc" as const },
  ];

  const candidates = await prisma.offline_inventory_movements.findMany({
    where: { AND: filters },
    distinct: ["part_id", "manual_material_name", "unit"],
    orderBy: distinctOrderBy,
    select: {
      part_id: true,
      manual_material_name: true,
      manual_part_number: true,
      ss_rec_code: true,
      unit: true,
      category: true,
      movement_date: true,
      parts: { select: { part_name: true, part_number: true } },
    },
    // Room for archived candidates that are dropped below.
    take: limit + Math.min(archivedKeys.size, 50),
  });

  if (candidates.length === 0) return [];

  const identityOr = candidates.map(identityWhere);

  const [grouped, locationRows, lastUnitCostByKey, settingsRows] = await Promise.all([
    prisma.offline_inventory_movements.groupBy({
      by: ["part_id", "manual_material_name", "unit", "movement_type"],
      where: { OR: identityOr },
      _sum: { quantity: true },
    }),
    prisma.offline_inventory_movements.findMany({
      where: { OR: identityOr, movement_type: "OPENING_STOCK", counterparty: { not: null }, deleted_at: null },
      distinct: ["part_id", "manual_material_name", "unit"],
      orderBy: distinctOrderBy,
      select: { part_id: true, manual_material_name: true, unit: true, counterparty: true },
    }),
    // Job Card Required Materials Estimated Cost Visibility Unit 10G.73
    // (second unit of this name), Task 1/5 — skipped entirely (never even
    // queried) for a caller without cost permission, same "no leak by
    // design" pattern this codebase already uses for every other cost read.
    opts.canViewCosts ? getLastUnitCostsForIdentities(candidates) : Promise.resolve(new Map<string, number | null>()),
    // Job Card Materials Request UX and Existing Inventory Selection Fix —
    // minimum_stock_quantity per candidate, for the same Low Stock rule
    // getOfflineInventoryBalance() uses (only a handful of rows: one
    // settings lookup per candidate identity, not the whole table).
    prisma.inventory_material_settings.findMany({
      where: {
        OR: candidates.map((c) =>
          c.part_id
            ? { part_id: c.part_id }
            : { part_id: null, manual_material_name: { equals: c.manual_material_name ?? "", mode: "insensitive" as const }, unit: { equals: c.unit, mode: "insensitive" as const } }
        ),
      },
      select: {
        part_id: true,
        manual_material_name: true,
        unit: true,
        minimum_stock_quantity: true,
        purchase_unit: true,
        conversion_quantity: true,
        item_code: true,
        category: true,
        part_number: true,
        ss_rec_code: true,
        location: true,
      },
    }),
  ]);

  const balanceByKey = new Map<string, number>();
  for (const g of grouped) {
    const key = buildBalanceKey(g);
    const qty = Number(g._sum.quantity ?? 0);
    const delta =
      g.movement_type === "ISSUED" ? -qty : g.movement_type === "RECEIVED" || g.movement_type === "OPENING_STOCK" ? qty : 0;
    balanceByKey.set(key, (balanceByKey.get(key) ?? 0) + delta);
  }
  const locationByKey = new Map(locationRows.map((r) => [buildBalanceKey(r), r.counterparty]));
  const minimumByKey = new Map(
    settingsRows.map((s) => [buildBalanceKey(s), s.minimum_stock_quantity !== null ? Number(s.minimum_stock_quantity) : null])
  );
  const unitSetupByKey = new Map(settingsRows.map((s) => [buildBalanceKey(s), unitSetupFromSettings(s)]));
  const settingsByKey = new Map(settingsRows.map((s) => [buildBalanceKey(s), s]));

  // Job Card Materials Request UX and Existing Inventory Selection Fix —
  // same priority order as getOfflineInventoryBalance(): Negative, then Out
  // of Stock, then Low Stock, else OK (review_required is never returned
  // here, see the type's own comment above).
  function stockStatusFor(balance: number, minimum: number | null): Exclude<StockStatus, "review_required"> {
    if (balance < 0) return "negative";
    if (balance === 0) return "out_of_stock";
    const isLowStock = minimum !== null ? balance <= minimum : balance === 1;
    return isLowStock ? "low_stock" : "ok";
  }

  return candidates
    .filter((c) => {
      const key = buildBalanceKey(c);
      return !(archivedKeys.has(key) && (balanceByKey.get(key) ?? 0) === 0);
    })
    .slice(0, limit)
    .map((c) => {
      const key = buildBalanceKey(c);
      const balance = balanceByKey.get(key) ?? 0;
      const master = settingsByKey.get(key);
      return {
        key,
        part_id: c.part_id,
        manual_material_name: c.manual_material_name,
        display_name: c.parts?.part_name ?? c.manual_material_name ?? "Unknown",
        part_number: masterValue(master?.part_number, c.parts?.part_number ?? c.manual_part_number ?? null),
        ss_rec_code: masterValue(master?.ss_rec_code, c.ss_rec_code),
        unit: c.unit,
        category: master?.category || (c.category ? normalizeCategory(c.category) : OTHER_CATEGORY),
        location: masterValue(master?.location, locationByKey.get(key) ?? null),
        balance,
        last_movement_date: c.movement_date.toISOString(),
        last_unit_cost: opts.canViewCosts ? lastUnitCostByKey.get(key) ?? null : null,
        stock_status: stockStatusFor(balance, minimumByKey.get(key) ?? null),
        purchase_unit: unitSetupByKey.get(key)?.purchase_unit ?? null,
        conversion_quantity: unitSetupByKey.get(key)?.conversion_quantity ?? null,
        item_code: master?.item_code ?? null,
      };
    })
    .sort((a, b) => a.display_name.localeCompare(b.display_name));
}

// Latest N movements across every material, for the Recent Movements section
// on the Offline Inventory Control main page. Same shape/ordering as the full
// Movement History page's query, just capped short — every write path
// (manual opening stock, Excel import, receive, issue, and the Materials
// Request receive/issue flows, all of which write to this same table) shows
// up here automatically with no extra wiring.
export async function getRecentOfflineInventoryMovements(limit = 15): Promise<RecentMovementRow[]> {
  const rows = await prisma.offline_inventory_movements.findMany({
    where: { deleted_at: null },
    include: {
      parts: { select: { part_name: true } },
      work_orders: { select: { work_order_number: true } },
      profiles: { select: { full_name: true } },
    },
    orderBy: [{ movement_date: "desc" }, { created_at: "desc" }],
    take: limit,
  });

  return rows.map((m) => ({
    id: m.id,
    movement_type: m.movement_type,
    movement_date: m.movement_date.toISOString(),
    material_name: m.parts?.part_name ?? m.manual_material_name ?? "Unknown",
    category: normalizeCategory(m.category),
    quantity: Number(m.quantity),
    unit: m.unit,
    related_work_order_id: m.related_work_order_id,
    work_order_number: m.work_orders?.work_order_number ?? null,
    reference_number: m.reference_number,
    created_by_name: m.profiles.full_name,
    remarks: m.remarks,
    unit_cost: m.unit_cost !== null ? Number(m.unit_cost) : null,
    total_cost: m.total_cost !== null ? Number(m.total_cost) : null,
  }));
}

export type MaterialMatchResolution = {
  matched: boolean;
  key: string | null;
  part_id: string | null;
  balance: number;
};

// Required Materials Inventory Matching Unit 5, Task 6: re-verify a
// Required Materials row's earlier-selected Offline Inventory match at
// save time — the balance may have moved since the row was picked in the
// wizard, or (rarely) every movement for that identity may have since been
// soft-deleted. Deliberately does NOT search by name: if `key` is blank
// (row was typed manually and never matched a suggestion) or the identity
// no longer resolves to any movement, this returns matched:false and the
// caller falls back to plain manual-text behavior — it can never silently
// swap in a different material than the one the user actually selected.
export async function resolveMaterialMatchByKey(key: string | null | undefined): Promise<MaterialMatchResolution> {
  const trimmedKey = (key ?? "").trim();
  if (!trimmedKey) return { matched: false, key: null, part_id: null, balance: 0 };

  const isPart = trimmedKey.startsWith("part:");
  const partId = isPart ? trimmedKey.slice("part:".length) : null;
  let manualName = "";
  let unit = "";
  if (!isPart) {
    const rest = trimmedKey.startsWith("manual:") ? trimmedKey.slice("manual:".length) : trimmedKey;
    const sepIndex = rest.lastIndexOf("|");
    manualName = sepIndex === -1 ? rest : rest.slice(0, sepIndex);
    unit = sepIndex === -1 ? "" : rest.slice(sepIndex + 1);
  }

  const where = isPart
    ? { part_id: partId, deleted_at: null }
    : {
        part_id: null,
        manual_material_name: { equals: manualName, mode: "insensitive" as const },
        unit: { equals: unit, mode: "insensitive" as const },
        deleted_at: null,
      };

  const movements = await prisma.offline_inventory_movements.findMany({
    where,
    select: { movement_type: true, quantity: true },
  });

  if (movements.length === 0) {
    return { matched: false, key: null, part_id: null, balance: 0 };
  }

  let balance = 0;
  for (const m of movements) {
    const qty = Number(m.quantity);
    if (m.movement_type === "RECEIVED" || m.movement_type === "OPENING_STOCK") balance += qty;
    else if (m.movement_type === "ISSUED") balance -= qty;
  }

  return { matched: true, key: trimmedKey, part_id: partId, balance };
}

export type OfflineInventoryMaterialIdentity = {
  key: string;
  part_id: string | null;
  manual_material_name: string | null;
  manual_part_number: string | null;
  ss_rec_code: string | null;
  display_name: string;
  unit: string;
  category: string;
};

// Prisma's case-insensitive equals is a pattern match: "_" and "%" match other
// characters and "\" is dropped. Escaped, the text matches only itself.
export function literalText(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

const MATERIAL_KEY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Materials Request Existing-vs-New Material and Unit Conversion UX Fix —
// resolves a buildBalanceKey() identity back to the material's own stored
// metadata (its most recent movement, the same "latest movement wins" rule
// getOfflineInventoryBalance() uses for display). Used when a Materials
// Request row is linked to an existing material, both at save time (to take
// the Request / Issue Unit from Inventory rather than from the form) and at
// receive time (so the RECEIVED movement lands on that exact identity with
// its part number / SS Rec. Code / category intact). Returns null when the
// key is blank, malformed, or no longer resolves to any movement — callers
// then fall back to plain typed-name behavior, never to a different
// material.
export async function getOfflineInventoryMaterialByKey(
  key: string | null | undefined,
  db: Prisma.TransactionClient = prisma
): Promise<OfflineInventoryMaterialIdentity | null> {
  const trimmedKey = (key ?? "").trim();
  if (!trimmedKey) return null;

  let where: Prisma.offline_inventory_movementsWhereInput;
  if (trimmedKey.startsWith("part:")) {
    const partId = trimmedKey.slice("part:".length);
    if (!MATERIAL_KEY_UUID_RE.test(partId)) return null;
    where = { part_id: partId, deleted_at: null };
  } else if (trimmedKey.startsWith("manual:")) {
    const rest = trimmedKey.slice("manual:".length);
    const sepIndex = rest.lastIndexOf("|");
    if (sepIndex <= 0) return null;
    where = {
      part_id: null,
      manual_material_name: { equals: literalText(rest.slice(0, sepIndex)), mode: "insensitive" },
      unit: { equals: literalText(rest.slice(sepIndex + 1)), mode: "insensitive" },
      deleted_at: null,
    };
  } else {
    return null;
  }

  const latest = await db.offline_inventory_movements.findFirst({
    where,
    orderBy: [{ movement_date: "desc" }, { created_at: "desc" }],
    select: {
      part_id: true,
      manual_material_name: true,
      manual_part_number: true,
      ss_rec_code: true,
      unit: true,
      category: true,
      parts: { select: { part_name: true } },
    },
  });
  if (!latest) return null;

  return {
    key: buildBalanceKey(latest),
    part_id: latest.part_id,
    manual_material_name: latest.manual_material_name,
    manual_part_number: latest.manual_part_number,
    ss_rec_code: latest.ss_rec_code,
    display_name: latest.parts?.part_name ?? latest.manual_material_name ?? "Unknown",
    unit: latest.unit,
    category: latest.category ? normalizeCategory(latest.category) : OTHER_CATEGORY,
  };
}

export type ExistingMaterialMatch = {
  key: string;
  display_name: string;
  unit: string;
  part_number: string | null;
};

// Required Materials Inventory Matching Unit 5, Task 8. The existing
// duplicate guard in app/actions/offline-inventory.ts's
// findDuplicateOpeningStock() already catches case-only differences
// ("OIL FILTER" vs "Oil Filter") via Postgres `mode: "insensitive"` — but
// that equality check does not collapse internal whitespace runs, so
// " oil   filter " would still slip through as "new". This is a second,
// looser pass: it loads only one row per distinct manual-material identity
// (bounded by the number of materials in Offline Inventory, never by
// movement history — same pattern as getOfflineInventoryBalance() above)
// and compares using normalizeMaterialKey() on name + unit. Only used as a
// fallback when the exact-match check finds nothing, so it never changes
// behavior for the common case.
export async function findExistingMaterialByNormalizedName(opts: {
  manualName: string;
  unit: string;
}, db: Prisma.TransactionClient = prisma): Promise<ExistingMaterialMatch | null> {
  const targetName = normalizeMaterialKey(opts.manualName);
  const targetUnit = normalizeMaterialKey(opts.unit);
  if (!targetName) return null;

  const distinct = await db.offline_inventory_movements.findMany({
    where: { deleted_at: null, part_id: null, manual_material_name: { not: null } },
    distinct: ["manual_material_name", "unit"],
    select: { manual_material_name: true, manual_part_number: true, unit: true },
  });

  const match = distinct.find(
    (d) => normalizeMaterialKey(d.manual_material_name) === targetName && normalizeMaterialKey(d.unit) === targetUnit
  );
  if (!match || !match.manual_material_name) return null;

  return {
    key: buildBalanceKey({ part_id: null, manual_material_name: match.manual_material_name, unit: match.unit }),
    display_name: match.manual_material_name,
    unit: match.unit,
    part_number: match.manual_part_number,
  };
}

// Add New Material Category Flexibility Cleanup Task 2/3: resolves a
// user-typed new category name against every category already known to the
// system — the fixed MATERIAL_CATEGORIES list plus any custom category a
// previous "+ Add New Category" already saved — case-insensitively, so
// e.g. "electrical materials" reuses the existing "Electrical Materials"
// canonical spelling instead of creating a near-duplicate. Returns null only
// when the name is genuinely new, in which case the caller saves it as-is.
export async function findExistingCategoryMatch(name: string): Promise<string | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  const knownMatch = MATERIAL_CATEGORIES.find((c) => c.toLowerCase() === lower);
  if (knownMatch) return knownMatch;

  const distinct = await prisma.offline_inventory_movements.findMany({
    where: { deleted_at: null, category: { not: null } },
    select: { category: true },
    distinct: ["category"],
  });
  const existing = distinct.find((d) => (d.category ?? "").trim().toLowerCase() === lower);
  return existing?.category ?? null;
}

export async function getWorkOrderOptions(): Promise<WorkOrderOption[]> {
  const workOrdersRaw = await prisma.work_orders.findMany({
    // Deleted and finished Job Cards are never offered for Issue / Receive
    // Material (the server refuses them too).
    where: { deleted_at: null, status: { notIn: [...JOB_CARD_FINAL_STATUSES, "Closure Requested"] } },
    select: { id: true, work_order_number: true },
    orderBy: { created_at: "desc" },
    take: 100,
  });

  return workOrdersRaw.map((wo) => ({
    id:                wo.id,
    work_order_number: wo.work_order_number,
  }));
}

// ── Inventory-First Material Request Workflow ───────────────────────────────
// A material's unit setup as stored on inventory_material_settings. A
// half-set row (one column without the other) is treated as no setup.
export type MaterialUnitSetup = { purchase_unit: string | null; conversion_quantity: number | null };

export function unitSetupFromSettings(row: {
  purchase_unit: string | null;
  conversion_quantity: Prisma.Decimal | number | null;
}): MaterialUnitSetup {
  const conversion = row.conversion_quantity !== null ? Number(row.conversion_quantity) : null;
  return row.purchase_unit && conversion !== null && conversion > 0
    ? { purchase_unit: row.purchase_unit, conversion_quantity: conversion }
    : { purchase_unit: null, conversion_quantity: null };
}

// The saved unit setup for one material identity key (buildBalanceKey
// form: "part:<id>" or "manual:<name>|<unit>"). No settings row = bought
// in the stock unit.
export async function getMaterialUnitSetupByKey(key: string | null | undefined): Promise<MaterialUnitSetup> {
  const trimmedKey = (key ?? "").trim();
  const none: MaterialUnitSetup = { purchase_unit: null, conversion_quantity: null };
  if (!trimmedKey) return none;
  let where: Prisma.inventory_material_settingsWhereInput;
  if (trimmedKey.startsWith("part:")) {
    where = { part_id: trimmedKey.slice("part:".length) };
  } else if (trimmedKey.startsWith("manual:")) {
    const body = trimmedKey.slice("manual:".length);
    const sep = body.lastIndexOf("|");
    if (sep < 0) return none;
    where = {
      part_id: null,
      manual_material_name: { equals: body.slice(0, sep), mode: "insensitive" },
      unit: { equals: body.slice(sep + 1), mode: "insensitive" },
    };
  } else {
    return none;
  }
  const row = await prisma.inventory_material_settings.findFirst({
    where,
    select: { purchase_unit: true, conversion_quantity: true },
  });
  return row ? unitSetupFromSettings(row) : none;
}
