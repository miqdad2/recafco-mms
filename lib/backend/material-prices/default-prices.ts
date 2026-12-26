import "server-only";

import type { Prisma } from "@prisma/client";

import type { CurrentUserContext } from "@/lib/auth/context";
import { hasPriceRightNow, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { lockMaterial, movementWhere, parseMaterialKey, settingsWhere } from "@/lib/backend/store/material-master";
import { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors/app-error";
import { canViewJobCardPrices } from "@/lib/security/permissions";
import { samePrice, type DefaultPriceChange, type DefaultPriceConflict } from "@/lib/store/default-price";
import { buildBalanceKey } from "@/lib/store/offline-inventory-data";
import { parseMaterialUnitCost } from "@/lib/work-orders/material-cost-rules";

// Default Job Card Price (rules: lib/store/default-price.ts). Nothing here
// reads or writes a stock movement, a receipt cost or a Job Card price.

type Db = Prisma.TransactionClient | typeof prisma;
type Source = DefaultPriceChange["source"];

const toNumber = (d: Prisma.Decimal | null | undefined) => (d === null || d === undefined ? null : Number(d));

/** Every saved default, by material key (materials without one are absent). */
export async function getAllDefaultJobCardPrices(): Promise<Map<string, number>> {
  const rows = await prisma.inventory_material_settings.findMany({
    where: { default_job_card_price: { not: null } },
    select: { part_id: true, manual_material_name: true, unit: true, default_job_card_price: true },
  });
  return new Map(rows.map((r) => [buildBalanceKey(r), Number(r.default_job_card_price)]));
}

/** The defaults of some materials, looked up by the exact keys passed in; null = none. */
export async function getDefaultJobCardPrices(db: Db, keys: string[]): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  const identities = [...new Set(keys)].flatMap((key) => {
    result.set(key, null);
    const identity = parseMaterialKey(key);
    return identity ? [{ key, identity, canonical: buildBalanceKey(identity) }] : [];
  });
  if (identities.length === 0) return result;
  const rows = await db.inventory_material_settings.findMany({
    where: { default_job_card_price: { not: null }, OR: identities.map((i) => settingsWhere(i.identity)) },
    select: { part_id: true, manual_material_name: true, unit: true, default_job_card_price: true },
  });
  const byKey = new Map(rows.map((r) => [buildBalanceKey(r), Number(r.default_job_card_price)]));
  for (const i of identities) result.set(i.key, byKey.get(i.canonical) ?? null);
  return result;
}

type ChangeOutcome = { status: "saved" | "unchanged"; latest: number | null } | { status: "conflict"; conflict: DefaultPriceConflict };

// Changes one default under the material's lock, and records it. `expected`
// is the default the user was looking at: if it is no longer the saved one,
// nothing is written and the newest value is returned for confirmation.
// The caller has already checked the user's live right.
async function changeDefaultInTx(
  tx: BackendTransaction,
  context: CurrentUserContext,
  input: { key: string; price: number | null; expected: number | null; source: Source; workOrderId?: string }
): Promise<ChangeOutcome> {
  const identity = parseMaterialKey(input.key);
  if (!identity) throw new AppError("Material not found in Inventory.", { code: "NOT_FOUND" });
  const canonicalKey = buildBalanceKey(identity);
  await lockMaterial(tx, canonicalKey);
  const material = await tx.offline_inventory_movements.findFirst({
    where: movementWhere(identity),
    orderBy: [{ movement_date: "desc" }, { created_at: "desc" }],
    select: { part_id: true, manual_material_name: true, unit: true, parts: { select: { part_name: true } } },
  });
  if (!material) throw new AppError("Material not found in Inventory.", { code: "NOT_FOUND" });
  const settings = await tx.inventory_material_settings.findFirst({
    where: settingsWhere(identity),
    select: { id: true, default_job_card_price: true },
  });
  const current = toNumber(settings?.default_job_card_price);
  const name = material.parts?.part_name ?? material.manual_material_name ?? "Material";
  if (samePrice(current, input.price)) return { status: "unchanged", latest: current };
  if (!samePrice(current, input.expected)) {
    return { status: "conflict", conflict: { key: canonicalKey, name, unit: material.unit, latest: current } };
  }

  const settingsId = settings
    ? (
        await tx.inventory_material_settings.update({
          where: { id: settings.id },
          data: { default_job_card_price: input.price, updated_at: new Date() },
          select: { id: true },
        })
      ).id
    : (
        await tx.inventory_material_settings.create({
          data: {
            part_id: material.part_id,
            manual_material_name: material.part_id ? null : material.manual_material_name,
            unit: material.unit,
            default_job_card_price: input.price,
            created_by: context.userId,
          },
          select: { id: true },
        })
      ).id;
  await tx.inventory_default_price_changes.create({
    data: {
      settings_id: settingsId,
      material_key: canonicalKey,
      material_name: name,
      unit: material.unit,
      previous_price: current,
      new_price: input.price,
      source: input.source,
      work_order_id: input.workOrderId ?? null,
      changed_by: context.userId,
    },
  });
  return { status: "saved", latest: input.price };
}

/** Inventory Control — Add Price / Edit Price (blank clears it). */
export async function setDefaultJobCardPrice(
  context: CurrentUserContext,
  input: { key: string; price: unknown; expected: number | null }
): Promise<ChangeOutcome> {
  const parsed = parseMaterialUnitCost(input.price);
  if (!parsed.ok) throw new AppError(parsed.error.replace(/^Unit cost/, "Price"), { code: "VALIDATION_ERROR" });
  return withBackendTransaction(context.userId, async (tx) => {
    if (!(await hasPriceRightNow(tx, context, "default"))) throw new PricePermissionChangedError();
    return changeDefaultInTx(tx, context, { key: input.key, price: parsed.value, expected: input.expected, source: "inventory_control" });
  });
}

/** Thrown to roll the whole Job Card save back; the form asks for confirmation and sends it again. */
export class DefaultPriceConflictError extends Error {
  readonly conflicts: DefaultPriceConflict[];
  constructor(conflicts: DefaultPriceConflict[]) {
    super("A default price changed while the form was open.");
    this.name = "DefaultPriceConflictError";
    this.conflicts = conflicts;
  }
}

export type DefaultPriceRequest = { key: string; name: string; price: number; expected: number | null };

/** "Use this price for future Job Cards" — part of the Job Card's own save, so both are saved or neither. */
export async function saveDefaultsFromJobCard(tx: BackendTransaction, context: CurrentUserContext, workOrderId: string, requests: DefaultPriceRequest[]) {
  if (requests.length === 0) return;
  if (!(await hasPriceRightNow(tx, context, "default"))) throw new PricePermissionChangedError();
  const byKey = new Map<string, DefaultPriceRequest>();
  for (const r of requests) {
    const identity = parseMaterialKey(r.key);
    const key = identity ? buildBalanceKey(identity) : r.key;
    const other = byKey.get(key);
    if (other && !samePrice(other.price, r.price)) {
      throw new AppError(`"${r.name}" is listed twice with different prices. Choose one of them as the price for future Job Cards.`, { code: "VALIDATION_ERROR" });
    }
    byKey.set(key, r);
  }
  const conflicts: DefaultPriceConflict[] = [];
  // Always in the same order, so two saves can never wait for each other.
  for (const key of [...byKey.keys()].sort()) {
    const r = byKey.get(key)!;
    const outcome = await changeDefaultInTx(tx, context, { key, price: r.price, expected: r.expected, source: "job_card", workOrderId });
    if (outcome.status === "conflict") conflicts.push(outcome.conflict);
  }
  if (conflicts.length) throw new DefaultPriceConflictError(conflicts);
}

/** Recent changes of one material's default, newest first. */
export async function getDefaultPriceHistory(context: CurrentUserContext, key: string, limit = 10): Promise<DefaultPriceChange[]> {
  if (!canViewJobCardPrices(context)) return [];
  const identity = parseMaterialKey(key);
  if (!identity) return [];
  const settings = await prisma.inventory_material_settings.findFirst({ where: settingsWhere(identity), select: { id: true } });
  if (!settings) return [];
  const rows = await prisma.inventory_default_price_changes.findMany({
    where: { settings_id: settings.id },
    orderBy: { changed_at: "desc" },
    take: limit,
  });
  const [people, cards] = await Promise.all([
    prisma.profiles.findMany({ where: { id: { in: rows.map((r) => r.changed_by) } }, select: { id: true, full_name: true } }),
    prisma.work_orders.findMany({ where: { id: { in: rows.flatMap((r) => (r.work_order_id ? [r.work_order_id] : [])) } }, select: { id: true, work_order_number: true } }),
  ]);
  const nameById = new Map(people.map((p) => [p.id, p.full_name]));
  const cardById = new Map(cards.map((c) => [c.id, c.work_order_number]));
  return rows.map((r) => ({
    id: r.id,
    previous: toNumber(r.previous_price),
    next: toNumber(r.new_price),
    source: r.source as Source,
    jobCard: r.work_order_id ? { id: r.work_order_id, number: cardById.get(r.work_order_id) ?? null } : null,
    by: nameById.get(r.changed_by) ?? "Unknown",
    at: r.changed_at.toISOString(),
  }));
}
