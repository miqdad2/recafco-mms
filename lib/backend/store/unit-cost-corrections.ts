import "server-only";

import { createHash } from "node:crypto";

import type { CurrentUserContext } from "@/lib/auth/context";
import { hasPriceRightNow, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { getCostEstimateHistory, type CostEstimateHistoryRow } from "@/lib/backend/store/cost-estimates";
import { lockMaterial, movementWhere, parseMaterialKey } from "@/lib/backend/store/material-master";
import { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors/app-error";
import { isMaterialPriceRole } from "@/lib/permissions/material-prices";
import { emitRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import { canCorrectInventoryCosts, canViewCosts } from "@/lib/security/permissions";
import { issueTotalCost } from "@/lib/store/issue-price";
import { buildBalanceKey } from "@/lib/store/offline-inventory-data";
import { COST_CHANGED_MESSAGE, isCorrectableStockRecord, parseCorrectedUnitCost, stockRecordReference } from "@/lib/store/unit-cost-correction";
import { getIssuedMovementsForWorkOrders, getJobCardPricesForWorkOrders, priceJobCardMaterials } from "@/lib/work-orders/job-card-cost-summary";
import { getMaterialFulfillmentForWorkOrders } from "@/lib/work-orders/material-fulfillment";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";

// Correct Unit Cost / Add Missing Cost (Inventory Control > Material Details).
//
// Changes unit_cost and total_cost of ONE existing receipt or opening-stock
// record and writes what they were to inventory_unit_cost_corrections, in one
// transaction. Nothing else is written: no quantity, no new movement, no issue
// price, no Job Card price, no default price, no request or import record.
// Closed Job Cards keep the cost in force at their closure
// (closed-card-stock-price.ts). The preview is recalculated inside the saving
// transaction, under the material lock; if anything it showed is different,
// nothing is saved and the user sees the new figures.

type Db = typeof prisma | BackendTransaction;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const monthOf = (d: Date) => d.toISOString().slice(0, 7);

export type StockCostRecord = {
  id: string;
  movementType: string;
  date: string;
  reference: string | null;
  /** Reference as shown: the movement ID when there is none or it is shared (stockRecordReference). */
  shownReference: string;
  quantity: number;
  unit: string;
  unitCost: number | null;
  totalCost: number | null;
  /** The record Last Unit Cost comes from now. */
  isSource: boolean;
};
export type UnitCostHistoryRow = { id: string; movementId: string; date: string; movementType: string; reference: string | null; shownReference: string; previous: number | null; next: number; reason: string | null; by: string; at: string };
export type UnitCostReview = {
  key: string;
  name: string;
  unit: string;
  balance: number;
  lastUnitCost: number | null;
  stockValue: number;
  /** Records whose cost can be corrected or added, newest first. Empty = no stock received yet. */
  records: StockCostRecord[];
  history: UnitCostHistoryRow[];
  /** Estimates entered before any stock was received, newest first. */
  estimates: CostEstimateHistoryRow[];
};

export type UnitCostJob = {
  id: string;
  number: string;
  status: string;
  quantity: number;
  /** Material cost of this material on the Job Card; null for a user without cost access, or when unknown. */
  before: number | null;
  after: number | null;
};
export type UnitCostUnchangedJob = { id: string; number: string; status: string; reason: "saved_automatically" | "entered" | "job_card_price"; unitCost: number | null };
export type UnitCostPreview = {
  recordId: string;
  unitCost: { before: number | null; after: number };
  recordTotal: { before: number | null; after: number };
  lastUnitCost: { before: number | null; after: number | null };
  stockValue: { before: number; after: number };
  balance: number;
  /** null for opening stock: it is never part of Received Value. */
  received: { month: string; before: number; after: number } | null;
  /** The FMP feed sends this month's Received Value and the current stock value only. */
  fmp: { month: string; receivedChange: number; stockValueChange: number };
  changingJobs: UnitCostJob[];
  unchangedJobs: UnitCostUnchangedJob[];
  /** Jobs counted but not listed (not visible to this user). */
  hiddenChanging: number;
  hiddenUnchanged: number;
  token: string;
};

function assertMayCorrect(context: CurrentUserContext) {
  if (canCorrectInventoryCosts(context)) return;
  // Manager / Data Entry whose switch is off (perhaps since the page opened).
  if (isMaterialPriceRole(context.role?.slug)) throw new PricePermissionChangedError();
  throw new AppError("You do not have permission to correct unit costs.", { code: "FORBIDDEN" });
}

async function loadMaterial(db: Db, key: string) {
  const identity = parseMaterialKey(key);
  if (!identity) throw new AppError("Material not found in Inventory.", { code: "NOT_FOUND" });
  const rows = await db.offline_inventory_movements.findMany({
    where: movementWhere(identity),
    orderBy: [{ movement_date: "desc" }, { created_at: "desc" }],
    select: {
      id: true, movement_type: true, movement_date: true, quantity: true, unit: true, unit_cost: true, total_cost: true, reference_number: true,
      related_work_order_id: true, part_id: true, manual_material_name: true, parts: { select: { part_name: true } },
    },
  });
  if (rows.length === 0) throw new AppError("Material not found in Inventory.", { code: "NOT_FOUND" });
  const source = rows.find((r) => r.movement_type !== "ISSUED" && r.unit_cost !== null) ?? null;
  // Same sum as getOfflineInventoryBalance.
  const balance = round3(rows.reduce((n, r) => n + (r.movement_type === "ISSUED" ? -1 : r.movement_type === "RECEIVED" || r.movement_type === "OPENING_STOCK" ? 1 : 0) * Number(r.quantity), 0));
  return { identity, canonicalKey: buildBalanceKey(rows[0]), rows, source, balance, name: rows[0].parts?.part_name ?? rows[0].manual_material_name ?? "Material", unit: rows[0].unit };
}
type Loaded = Awaited<ReturnType<typeof loadMaterial>>;
type Row = Loaded["rows"][number];

const correctable = (r: Row) => isCorrectableStockRecord({ movementType: r.movement_type, quantity: Number(r.quantity), unitCost: num(r.unit_cost) });
const stockValueOf = (balance: number, cost: number | null) => (balance > 0 && cost !== null ? round3(balance * cost) : 0);
// total_cost, else quantity × unit_cost, else nothing — the same rule as Received Value and the FMP feed.
const valueOf = (r: Pick<Row, "quantity" | "unit_cost" | "total_cost">) => (r.total_cost !== null ? Number(r.total_cost) : r.unit_cost !== null ? Number(r.quantity) * Number(r.unit_cost) : 0);

/** Opens the correction panel of one material. */
export async function getUnitCostReview(context: CurrentUserContext, key: string): Promise<UnitCostReview> {
  assertMayCorrect(context);
  const m = await loadMaterial(prisma, key);
  const stock = new Map(m.rows.filter((r) => r.movement_type !== "ISSUED").map((r) => [r.id, r]));
  const shownReference = (id: string) => stockRecordReference(stock.get(id)!, [...stock.values()]);
  const history = await prisma.inventory_unit_cost_corrections.findMany({
    where: { movement_id: { in: [...stock.keys()] } },
    orderBy: { corrected_at: "desc" },
    take: 20,
  });
  const estimates = await getCostEstimateHistory(prisma, m.canonicalKey);
  const people = await prisma.profiles.findMany({ where: { id: { in: [...new Set(history.map((h) => h.corrected_by))] } }, select: { id: true, full_name: true } });
  const lastUnitCost = num(m.source?.unit_cost);
  return {
    key: m.canonicalKey,
    name: m.name,
    unit: m.unit,
    balance: m.balance,
    lastUnitCost,
    stockValue: stockValueOf(m.balance, lastUnitCost),
    records: m.rows.filter(correctable).map((r) => ({
      id: r.id,
      movementType: r.movement_type,
      date: r.movement_date.toISOString().slice(0, 10),
      reference: r.reference_number,
      shownReference: shownReference(r.id),
      quantity: Number(r.quantity),
      unit: r.unit,
      unitCost: num(r.unit_cost),
      totalCost: num(r.total_cost),
      isSource: r.id === m.source?.id,
    })),
    history: history.map((h) => ({
      id: h.id,
      movementId: h.movement_id,
      reference: stock.get(h.movement_id)!.reference_number,
      shownReference: shownReference(h.movement_id),
      date: h.movement_date.toISOString().slice(0, 10),
      movementType: h.movement_type,
      previous: num(h.previous_unit_cost),
      next: Number(h.new_unit_cost),
      reason: h.reason,
      by: people.find((p) => p.id === h.corrected_by)?.full_name ?? "Unknown",
      at: h.corrected_at.toISOString(),
    })),
    estimates,
  };
}

// Job Cards that are not Closed and were issued this material, priced by the
// one Job Card pricing rule before and after.
async function jobEffects(db: Db, m: Loaded, before: number | null, after: number | null) {
  const ids = [...new Set(m.rows.flatMap((r) => (r.movement_type === "ISSUED" && r.related_work_order_id ? [r.related_work_order_id] : [])))];
  const changing: UnitCostJob[] = [];
  const unchanged: UnitCostUnchangedJob[] = [];
  if (ids.length === 0) return { changing, unchanged };
  const orders = await db.work_orders.findMany({
    where: { id: { in: ids }, deleted_at: null, status: { not: "Closed" } },
    select: { id: true, work_order_number: true, status: true },
    orderBy: [{ work_order_number: "asc" }, { id: "asc" }],
  });
  const open = orders.map((o) => o.id);
  const [fulfillment, issued, jobPrices] = await Promise.all([getMaterialFulfillmentForWorkOrders(db, open), getIssuedMovementsForWorkOrders(open, db), getJobCardPricesForWorkOrders(open, db)]);
  for (const o of orders) {
    const lines = (fulfillment.get(o.id) ?? []).filter((f) => buildBalanceKey({ part_id: f.part_id, manual_material_name: f.part_id ? null : f.description, unit: f.unit }) === m.canonicalKey);
    if (lines.length === 0) continue; // issued, but not a line of the Job Card: not in its cost
    const price = (cost: number | null) => priceJobCardMaterials(lines, new Map([[m.canonicalKey, cost]]), issued.get(o.id) ?? [], [], jobPrices);
    const [was, now] = [price(before), price(after)];
    const job = { id: o.id, number: o.work_order_number ?? "Job Card", status: o.status };
    const issues = [...now.materialLineById.values()].flatMap((l) => l.issues);
    if (was.materialCostTotal !== now.materialCostTotal || was.hasUnpricedMaterial !== now.hasUnpricedMaterial) {
      changing.push({ ...job, quantity: issues.filter((i) => i.priceStatus === "last_stock_price").reduce((n, i) => n + i.quantity, 0), before: was.hasUnpricedMaterial && was.materialCostTotal === 0 ? null : was.materialCostTotal, after: now.materialCostTotal });
    }
    for (const [status, reason] of [["stock_price", "saved_automatically"], ["entered", "entered"], ["job_card_price", "job_card_price"]] as const) {
      const same = issues.filter((i) => i.priceStatus === status);
      if (same.length > 0) unchanged.push({ ...job, reason, unitCost: same.every((i) => i.unitCost === same[0].unitCost) ? same[0].unitCost : null });
    }
  }
  return { changing, unchanged };
}

async function buildPreview(db: Db, context: CurrentUserContext, m: Loaded, recordId: string, newCost: number): Promise<UnitCostPreview> {
  const record = m.rows.find((r) => r.id === recordId);
  if (!record || !correctable(record)) throw new AppError("This stock record was not found. Refresh and choose it again.", { code: "NOT_FOUND" });
  const quantity = Number(record.quantity);
  const newTotal = issueTotalCost(quantity, newCost);
  if (newTotal > 99_999_999_999) throw new AppError("The total cost is too large. Check the unit cost.", { code: "VALIDATION_ERROR" });
  const beforeCost = num(m.source?.unit_cost);
  // The rows are newest first, so the first priced one (this record now has a cost) is the source.
  const sourceAfter = m.rows.find((r) => r.movement_type !== "ISSUED" && (r.unit_cost !== null || r.id === recordId))!;
  const afterCost = sourceAfter.id === recordId ? newCost : num(sourceAfter.unit_cost);
  const stockValue = { before: stockValueOf(m.balance, beforeCost), after: stockValueOf(m.balance, afterCost) };

  const month = monthOf(record.movement_date);
  const thisMonth = monthOf(new Date());
  const isReceipt = record.movement_type === "RECEIVED";
  const change = round3(newTotal - valueOf(record));
  const receivedBefore = round3(m.rows.filter((r) => r.movement_type === "RECEIVED" && monthOf(r.movement_date) === month).reduce((n, r) => n + valueOf(r), 0));
  const jobs = await jobEffects(db, m, beforeCost, afterCost);

  const full = {
    recordId,
    unitCost: { before: num(record.unit_cost), after: newCost },
    recordTotal: { before: num(record.total_cost), after: newTotal },
    lastUnitCost: { before: beforeCost, after: afterCost },
    stockValue,
    balance: m.balance,
    received: isReceipt ? { month, before: receivedBefore, after: round3(receivedBefore + change) } : null,
    fmp: { month: thisMonth, receivedChange: isReceipt && month === thisMonth ? change : 0, stockValueChange: round3(stockValue.after - stockValue.before) },
    changingJobs: jobs.changing,
    unchangedJobs: jobs.unchanged,
  };
  const token = createHash("sha256").update(JSON.stringify(full)).digest("hex");

  // The token covers everything; the user gets only the Job Cards they may open,
  // and Job Card amounts only with cost access.
  const jobIds = [...new Set([...jobs.changing, ...jobs.unchanged].map((j) => j.id))];
  const visible = new Set(jobIds.length ? (await db.work_orders.findMany({ where: { id: { in: jobIds }, AND: [getWorkOrderVisibilityFilter(context)] }, select: { id: true } })).map((w) => w.id) : []);
  const amounts = canViewCosts(context);
  const changingJobs = jobs.changing.filter((j) => visible.has(j.id)).map((j) => (amounts ? j : { ...j, before: null, after: null }));
  const unchangedJobs = jobs.unchanged.filter((j) => visible.has(j.id)).map((j) => (amounts ? j : { ...j, unitCost: null }));
  return { ...full, changingJobs, unchangedJobs, hiddenChanging: jobs.changing.length - changingJobs.length, hiddenUnchanged: jobs.unchanged.length - unchangedJobs.length, token };
}

function parseCost(raw: unknown): number {
  const parsed = parseCorrectedUnitCost(raw);
  if (!parsed.ok) throw new AppError(parsed.error, { code: "VALIDATION_ERROR" });
  return parsed.value;
}

/** What would change. Writes nothing. */
export async function previewUnitCostCorrection(context: CurrentUserContext, input: { key: string; recordId: string; unitCost: unknown }): Promise<UnitCostPreview> {
  assertMayCorrect(context);
  const cost = parseCost(input.unitCost);
  const preview = await buildPreview(prisma, context, await loadMaterial(prisma, input.key), input.recordId, cost);
  if (preview.unitCost.before === cost) throw new AppError("This is already the recorded unit cost.", { code: "VALIDATION_ERROR" });
  return preview;
}

export type UnitCostCorrectionResult = { status: "saved"; unitCost: number } | { status: "changed"; message: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function confirmUnitCostCorrection(
  context: CurrentUserContext,
  input: { key: string; recordId: string; unitCost: unknown; token: string; submissionId: string }
): Promise<UnitCostCorrectionResult> {
  assertMayCorrect(context);
  const cost = parseCost(input.unitCost);
  if (!UUID_RE.test(input.submissionId) || !input.token) throw new AppError("Review the changes before saving.", { code: "VALIDATION_ERROR" });
  const identity = parseMaterialKey(input.key);
  if (!identity) throw new AppError("Material not found in Inventory.", { code: "NOT_FOUND" });

  const result = await withBackendTransaction(context.userId, async (tx): Promise<UnitCostCorrectionResult & { movementId?: string }> => {
    if (!(await hasPriceRightNow(tx, context, "inventory_cost"))) throw new PricePermissionChangedError();
    await lockMaterial(tx, buildBalanceKey(identity));
    // The same confirmation sent twice (double click, retry): already saved.
    const repeated = await tx.inventory_unit_cost_corrections.findUnique({ where: { client_submission_id: input.submissionId } });
    if (repeated) {
      if (repeated.movement_id !== input.recordId || repeated.corrected_by !== context.userId || Number(repeated.new_unit_cost) !== cost) throw new AppError("Review the changes before saving.", { code: "CONFLICT" });
      return { status: "saved", unitCost: cost };
    }

    const m = await loadMaterial(tx, input.key);
    const record = m.rows.find((r) => r.id === input.recordId);
    if (!record || !correctable(record)) return { status: "changed", message: COST_CHANGED_MESSAGE };
    const preview = await buildPreview(tx, context, m, record.id, cost);
    if (preview.token !== input.token) return { status: "changed", message: COST_CHANGED_MESSAGE };

    const updated = await tx.offline_inventory_movements.updateMany({
      where: { id: record.id, deleted_at: null, unit_cost: record.unit_cost, quantity: record.quantity },
      data: { unit_cost: cost, total_cost: preview.recordTotal.after, updated_at: new Date() },
    });
    if (updated.count !== 1) return { status: "changed", message: COST_CHANGED_MESSAGE };
    const saved = await tx.inventory_unit_cost_corrections.create({
      data: {
        client_submission_id: input.submissionId,
        movement_id: record.id,
        material_key: m.canonicalKey,
        material_name: m.name,
        unit: record.unit,
        movement_type: record.movement_type,
        movement_date: record.movement_date,
        quantity: record.quantity,
        previous_unit_cost: record.unit_cost,
        previous_total_cost: record.total_cost,
        new_unit_cost: cost,
        new_total_cost: preview.recordTotal.after,
        corrected_by: context.userId,
      },
      select: { id: true },
    });
    await tx.audit_logs.create({
      data: {
        actor_id: context.userId,
        action: "offline_inventory.unit_cost_corrected",
        entity_type: "offline_inventory_movement",
        entity_id: record.id,
        summary: `Unit cost ${record.unit_cost === null ? "added" : "corrected"} for ${m.name}`.slice(0, 500),
        metadata: { correctionId: saved.id, materialKey: m.canonicalKey, previousUnitCost: num(record.unit_cost), newUnitCost: cost },
      },
    });
    return { status: "saved", unitCost: cost, movementId: record.id };
  });

  if (result.status === "changed") return result;
  if (result.movementId) {
    await emitRealtimeEvent({ eventType: REALTIME_EVENTS.OFFLINE_INVENTORY_COST_CORRECTED, entityType: "offline_inventory_movement", entityId: result.movementId, actorProfileId: context.userId });
  }
  return { status: "saved", unitCost: result.unitCost };
}
