import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { hasPriceRightNow, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { lockMaterial, movementWhere, parseMaterialKey, settingsWhere } from "@/lib/backend/store/material-master";
import { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors/app-error";
import type { PurchaseCost } from "@/lib/materials/purchase-cost";
import { emitRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import { canCorrectInventoryCosts } from "@/lib/security/permissions";
import { buildBalanceKey } from "@/lib/store/offline-inventory-data";
import { isCorrectableStockRecord, parseCorrectedUnitCost } from "@/lib/store/unit-cost-correction";

// Estimated unit cost of a material that has no stock yet (migration
// 20270102000000). The newest row is the current estimate; rows are never
// changed. An estimate is shown as such and may start a Job Card line, but it
// is never stock value, never closes a Job Card and never reaches a report.
// Once stock is received, the cost belongs to that stock record
// (unit-cost-corrections.ts).

type Db = typeof prisma | BackendTransaction;
type SettingsRow = { id: string; part_id: string | null; manual_material_name: string | null; unit: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isSubmissionId = (v: string) => UUID_RE.test(v);

async function currentBySettings(db: Db, settings: SettingsRow[]): Promise<Map<string, number>> {
  if (settings.length === 0) return new Map();
  const rows = await db.inventory_cost_estimates.findMany({
    where: { settings_id: { in: settings.map((s) => s.id) } },
    orderBy: [{ settings_id: "asc" }, { entered_at: "desc" }],
    distinct: ["settings_id"],
    select: { settings_id: true, unit: true, unit_cost: true },
  });
  const byId = new Map(settings.map((s) => [s.id, s]));
  return new Map(
    rows.flatMap((r) => {
      const s = byId.get(r.settings_id!)!;
      // An estimate per LITER says nothing about the material once it is kept in another unit.
      return s.unit.trim().toLowerCase() === r.unit.trim().toLowerCase() ? [[buildBalanceKey(s), Number(r.unit_cost)] as const] : [];
    })
  );
}

const settingsSelect = { id: true, part_id: true, manual_material_name: true, unit: true } as const;

/** Current estimate of every material that has one, by material key. */
export async function getAllCostEstimates(): Promise<Map<string, number>> {
  const ids = await prisma.inventory_cost_estimates.findMany({ where: { settings_id: { not: null } }, distinct: ["settings_id"], select: { settings_id: true } });
  if (ids.length === 0) return new Map();
  return currentBySettings(prisma, await prisma.inventory_material_settings.findMany({ where: { id: { in: ids.map((r) => r.settings_id!) } }, select: settingsSelect }));
}

/** Current estimates of some materials, by canonical material key. */
export async function getCostEstimates(db: Db, keys: string[]): Promise<Map<string, number>> {
  const identities = [...new Set(keys)].flatMap((k) => parseMaterialKey(k) ?? []);
  if (identities.length === 0) return new Map();
  return currentBySettings(db, await db.inventory_material_settings.findMany({ where: { OR: identities.map(settingsWhere) }, select: settingsSelect }));
}

/** The estimate typed on Add New Material, inside its saving transaction. The right was checked by the caller. */
export async function insertAddMaterialEstimate(
  tx: BackendTransaction,
  input: { submissionId: string; key: string; name: string; unit: string; purchaseUnit: string | null; conversion: number | null; cost: PurchaseCost; enteredBy: string }
): Promise<void> {
  const settings = await tx.inventory_material_settings.findFirst({ where: settingsWhere(parseMaterialKey(input.key)!), select: { id: true } });
  await tx.inventory_cost_estimates.create({
    data: {
      client_submission_id: input.submissionId,
      settings_id: settings!.id,
      material_key: input.key,
      material_name: input.name,
      unit: input.unit,
      purchase_unit: input.purchaseUnit ?? input.unit,
      conversion_quantity: input.conversion,
      ordered_quantity: input.cost.quantity,
      unit_price: input.cost.unitPrice,
      calculated_total: input.cost.calculatedTotal,
      printed_total: input.cost.printedTotal,
      amount_choice: input.cost.choice,
      unit_cost: input.cost.unitCost!,
      source: "add_material",
      entered_by: input.enteredBy,
    },
  });
}

export type CostEstimateHistoryRow = {
  id: string;
  previous: number | null;
  next: number;
  /** What was copied from the purchase document; null when only the unit cost was entered. */
  purchase: { quantity: number; unit: string; total: number } | null;
  by: string;
  at: string;
};

export async function getCostEstimateHistory(db: Db, key: string): Promise<CostEstimateHistoryRow[]> {
  const identity = parseMaterialKey(key);
  const settings = identity ? await db.inventory_material_settings.findFirst({ where: settingsWhere(identity), select: { id: true } }) : null;
  if (!settings) return [];
  const rows = await db.inventory_cost_estimates.findMany({ where: { settings_id: settings.id }, orderBy: { entered_at: "desc" }, take: 20 });
  const people = await db.profiles.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.entered_by))] } }, select: { id: true, full_name: true } });
  return rows.map((r) => {
    const total = r.amount_choice === "printed" ? r.printed_total : r.calculated_total;
    return {
      id: r.id,
      previous: r.previous_unit_cost === null ? null : Number(r.previous_unit_cost),
      next: Number(r.unit_cost),
      purchase: r.ordered_quantity !== null && total !== null ? { quantity: Number(r.ordered_quantity), unit: r.purchase_unit ?? r.unit, total: Number(total) } : null,
      by: people.find((p) => p.id === r.entered_by)?.full_name ?? "Unknown",
      at: r.entered_at.toISOString(),
    };
  });
}

export const ESTIMATE_CHANGED_MESSAGE = "The cost or stock of this material changed since you opened it. Nothing was saved. Check the latest figures and save again.";

/** Material Details: add or correct the estimate of a material without stock. */
export async function saveCostEstimate(
  context: CurrentUserContext,
  input: { key: string; unitCost: unknown; expected: number | null; submissionId: string }
): Promise<{ unitCost: number }> {
  if (!canCorrectInventoryCosts(context)) throw new PricePermissionChangedError();
  const parsed = parseCorrectedUnitCost(input.unitCost);
  if (!parsed.ok) throw new AppError(parsed.error, { code: "VALIDATION_ERROR" });
  if (parsed.value === 0) throw new AppError("The estimated cost must be greater than 0.", { code: "VALIDATION_ERROR" });
  const identity = parseMaterialKey(input.key);
  if (!identity || !isSubmissionId(input.submissionId)) throw new AppError("Material not found in Inventory.", { code: "NOT_FOUND" });

  const saved = await withBackendTransaction(context.userId, async (tx) => {
    if (!(await hasPriceRightNow(tx, context, "inventory_cost"))) throw new PricePermissionChangedError();
    const key = buildBalanceKey(identity);
    await lockMaterial(tx, key);
    const repeated = await tx.inventory_cost_estimates.findUnique({ where: { client_submission_id: input.submissionId } });
    if (repeated) {
      if (repeated.entered_by !== context.userId || Number(repeated.unit_cost) !== parsed.value) throw new AppError(ESTIMATE_CHANGED_MESSAGE, { code: "CONFLICT" });
      return null;
    }
    const rows = await tx.offline_inventory_movements.findMany({
      where: movementWhere(identity),
      orderBy: [{ movement_date: "desc" }, { created_at: "desc" }],
      select: { id: true, movement_type: true, quantity: true, unit: true, unit_cost: true, part_id: true, manual_material_name: true, parts: { select: { part_name: true } } },
    });
    if (rows.length === 0) throw new AppError("Material not found in Inventory.", { code: "NOT_FOUND" });
    const hasStockRecord = rows.some((r) => isCorrectableStockRecord({ movementType: r.movement_type, quantity: Number(r.quantity), unitCost: r.unit_cost === null ? null : Number(r.unit_cost) }));
    const current = (await getCostEstimates(tx, [key])).get(key) ?? null;
    if (hasStockRecord || current !== input.expected) throw new AppError(ESTIMATE_CHANGED_MESSAGE, { code: "CONFLICT" });
    if (current === parsed.value) throw new AppError("This is already the estimated unit cost.", { code: "VALIDATION_ERROR" });

    const material = rows[0];
    const settings =
      (await tx.inventory_material_settings.findFirst({ where: settingsWhere(identity), select: { id: true } })) ??
      (await tx.inventory_material_settings.create({
        data: { part_id: material.part_id, manual_material_name: material.part_id ? null : material.manual_material_name, unit: material.unit, created_by: context.userId },
        select: { id: true },
      }));
    const name = material.parts?.part_name ?? material.manual_material_name ?? "Material";
    const row = await tx.inventory_cost_estimates.create({
      data: {
        client_submission_id: input.submissionId,
        settings_id: settings.id,
        material_key: key,
        material_name: name,
        unit: material.unit,
        previous_unit_cost: current,
        unit_cost: parsed.value,
        source: "material_details",
        entered_by: context.userId,
      },
      select: { id: true },
    });
    await tx.audit_logs.create({
      data: {
        actor_id: context.userId,
        action: "offline_inventory.cost_estimate_saved",
        entity_type: "inventory_material",
        entity_id: settings.id,
        summary: `Estimated unit cost ${current === null ? "added" : "corrected"} for ${name}`.slice(0, 500),
        metadata: { estimateId: row.id, materialKey: key, previousUnitCost: current, newUnitCost: parsed.value },
      },
    });
    return settings.id;
  });
  if (saved) await emitRealtimeEvent({ eventType: REALTIME_EVENTS.OFFLINE_INVENTORY_COST_CORRECTED, entityType: "inventory_material", entityId: saved, actorProfileId: context.userId });
  return { unitCost: parsed.value };
}
