import "server-only";

import { createHash } from "node:crypto";

import { Prisma } from "@prisma/client";

import type { CurrentUserContext } from "@/lib/auth/context";
import { lockGeneralInventoryRequest } from "@/lib/backend/general-inventory-requests/price-verification";
import { lockPartsRequestForUpdate } from "@/lib/backend/parts-requests/repository";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { isSubmissionId } from "@/lib/backend/store/cost-estimates";
import { MATERIAL_MASTER_IMPORT_LOCK_KEY, isInventorySuperAdmin, lockMaterial, parseMaterialKey } from "@/lib/backend/store/material-master";
import { currentRoleSlug } from "@/lib/backend/store/register-material";
import { lockJobCardActivity } from "@/lib/backend/work-orders/repository";
import { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors/app-error";
import { emitJobCardRealtimeEvent, emitMaterialsRequestRealtimeEvent, emitOfflineInventoryRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import {
  CORRECTION_AUDIT_ACTION,
  CORRECTION_CHANGED,
  CORRECTION_FORBIDDEN,
  CORRECTION_LABEL,
  coverageAfter,
  parseAmount,
  reasonProblem,
  sameText,
  type CorrectionFigures,
  type CorrectionInput,
  type CorrectionKind,
  type CorrectionPreview,
  type CorrectionResult,
  type MaterialFigures,
  type UnitBasis,
} from "@/lib/store/inventory-correction-rules";
import { importUnitProblem, normalizeImportUnit } from "@/lib/store/material-master-import";
import { buildBalanceKey, literalText } from "@/lib/store/offline-inventory-data";
import { parseCorrectedUnitCost } from "@/lib/store/unit-cost-correction";
import { getIssuedMovementsForWorkOrders, getJobCardPricesForWorkOrders, getStockPriceMapsForWorkOrders, priceJobCardMaterials } from "@/lib/work-orders/job-card-cost-summary";
import { getMaterialFulfillmentForWorkOrders } from "@/lib/work-orders/material-fulfillment";

// Correct Inventory — Super Admin only, no Manager approval.
//
// Every correction is ONE transaction: role read again, every linked Job Card,
// request and material locked, figures read, records changed, figures read
// again. The preview runs exactly the same transaction and rolls it back, so
// what is shown is what a save does. Saving needs the token of the figures
// that were shown.
//
// Rules that hold for every kind:
//   - no stock movement is ever created to balance something out;
//   - an undone receipt keeps its row and values (deleted_at only);
//   - the original values of every changed row are in the audit record, whose
//     id is the form's submission id, so one form can only be saved once;
//   - the inventory material cost of a CLOSED Job Card never changes: a
//     correction that would change one is refused.

type Db = typeof prisma | BackendTransaction;
type D = Prisma.Decimal;
const dec = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const insensitive = (v: string) => ({ equals: literalText(v), mode: "insensitive" as const });
const fail = (message: string, code: "VALIDATION_ERROR" | "CONFLICT" | "NOT_FOUND" | "FORBIDDEN" = "CONFLICT"): never => {
  throw new AppError(message, { code });
};
const day = (d: Date) => d.toISOString().slice(0, 10);
const qty = (v: unknown) => Number(v).toLocaleString("en-US", { maximumFractionDigits: 3 });
const kwd = (v: number | null) => (v === null ? "unknown" : `${v.toFixed(3)} KWD`);
const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;

// ── The material and everything that names it ───────────────────────────────

type Material = { key: string; partId: string | null; name: string; unit: string };

function movementsOf(m: Pick<Material, "partId" | "name" | "unit">): Prisma.offline_inventory_movementsWhereInput {
  return m.partId ? { part_id: m.partId } : { part_id: null, manual_material_name: insensitive(m.name), unit: insensitive(m.unit) };
}
function settingsOf(m: Pick<Material, "partId" | "name" | "unit">): Prisma.inventory_material_settingsWhereInput {
  return m.partId ? { part_id: m.partId } : { part_id: null, manual_material_name: insensitive(m.name), unit: insensitive(m.unit) };
}

async function findMaterial(db: Db, key: string): Promise<Material> {
  const id = parseMaterialKey(key);
  const latest = id
    ? await db.offline_inventory_movements.findFirst({
        where: { ...movementsOf({ partId: id.part_id, name: id.manual_material_name ?? "", unit: id.unit }), deleted_at: null },
        orderBy: [{ movement_date: "desc" }, { created_at: "desc" }],
        select: { part_id: true, manual_material_name: true, unit: true, parts: { select: { part_name: true } } },
      })
    : null;
  if (!latest) throw new AppError("Material not found in Inventory. It may have been corrected already.", { code: "NOT_FOUND" });
  return { key: buildBalanceKey(latest), partId: latest.part_id, name: latest.parts?.part_name ?? latest.manual_material_name ?? "", unit: latest.unit };
}

/** Rows that name this material: by its saved link, or, when they have none, by its name and unit. */
async function linkedRows(db: Db, m: Material) {
  const byKey = { inventory_material_key: insensitive(m.key) };
  const [jobLines, requestLines, generalLines, movements] = await Promise.all([
    db.workOrderRequiredPart.findMany({
      where: {
        entry_type: "inventory",
        OR: [byKey, m.partId ? { part_id: m.partId } : { part_id: null, description: insensitive(m.name), unit_of_measure: insensitive(m.unit) }],
      },
      orderBy: { id: "asc" },
    }),
    db.parts_request_items.findMany({
      where: {
        OR: [byKey, m.partId ? { part_id: m.partId } : { part_id: null, inventory_material_key: null, description: insensitive(m.name), OR: [{ unit: null }, { unit: insensitive(m.unit) }] }],
      },
      orderBy: { id: "asc" },
    }),
    db.general_inventory_request_items.findMany({
      where: {
        OR: [
          byKey,
          m.partId
            ? { inventory_part_id: m.partId }
            : { inventory_material_key: null, inventory_part_id: null, material_name: insensitive(m.name), OR: [{ inventory_unit: insensitive(m.unit) }, { inventory_unit: null, unit: insensitive(m.unit) }] },
        ],
      },
      include: { request: { select: { status: true } } },
      orderBy: { id: "asc" },
    }),
    db.offline_inventory_movements.findMany({ where: { ...movementsOf(m), deleted_at: null }, select: { related_work_order_id: true, parts_request_id: true } }),
  ]);
  return { jobLines, requestLines, generalLines, movements };
}
type Linked = Awaited<ReturnType<typeof linkedRows>>;

type Scope = { workOrders: string[]; requests: string[]; generals: string[] };
const sortedIds = (ids: Array<string | null>) => [...new Set(ids.filter((v): v is string => v !== null))].sort();
function scopeOf(all: Linked[]): Scope {
  return {
    workOrders: sortedIds(all.flatMap((l) => [...l.jobLines.map((r) => r.work_order_id), ...l.movements.map((r) => r.related_work_order_id)])),
    requests: sortedIds(all.flatMap((l) => [...l.requestLines.map((r) => r.parts_request_id), ...l.movements.map((r) => r.parts_request_id)])),
    generals: sortedIds(all.flatMap((l) => l.generalLines.map((r) => r.request_id))),
  };
}

// ── Figures before and after ─────────────────────────────────────────────────

type Tracked = { jobLines: Set<string>; requestLines: Set<string>; generalLines: Set<string> };

async function materialFigures(db: Db, m: Material): Promise<MaterialFigures | null> {
  const [rows, settings] = await Promise.all([
    db.offline_inventory_movements.findMany({
      where: { ...movementsOf(m), deleted_at: null },
      orderBy: [{ movement_date: "desc" }, { created_at: "desc" }],
      select: { movement_type: true, quantity: true, unit: true, unit_cost: true, total_cost: true, manual_material_name: true },
    }),
    db.inventory_material_settings.findFirst({ where: settingsOf(m), select: { item_code: true } }),
  ]);
  if (rows.length === 0) return null;
  const total = (type: string, field: "quantity" | "total_cost") => Number(rows.filter((r) => r.movement_type === type).reduce((n, r) => n.add(r[field] ?? 0), dec(0)));
  const [opening, received, issued] = [total("OPENING_STOCK", "quantity"), total("RECEIVED", "quantity"), total("ISSUED", "quantity")];
  const balance = round3(opening + received - issued);
  const lastUnitCost = num(rows.find((r) => r.movement_type !== "ISSUED" && r.unit_cost !== null)?.unit_cost);
  return {
    key: m.key,
    name: rows[0].manual_material_name ?? m.name,
    itemCode: settings?.item_code ?? null,
    unit: rows[0].unit,
    opening,
    received,
    issued,
    balance,
    lastUnitCost,
    // Same rule as getOfflineInventoryBalance.
    stockValue: balance > 0 && lastUnitCost !== null ? round3(balance * lastUnitCost) : 0,
    receivedValue: total("RECEIVED", "total_cost"),
    issuedValue: total("ISSUED", "total_cost"),
  };
}

async function readFigures(db: Db, materials: Material[], scope: Scope, tracked: Tracked): Promise<CorrectionFigures & { allLineKeys: Map<string, string[]> }> {
  const orders = await db.work_orders.findMany({ where: { id: { in: scope.workOrders } }, select: { id: true, work_order_number: true, status: true }, orderBy: [{ work_order_number: "asc" }, { id: "asc" }] });
  const ids = orders.map((o) => o.id);
  const [fulfillment, issued, prices] = await Promise.all([getMaterialFulfillmentForWorkOrders(db as BackendTransaction, ids), getIssuedMovementsForWorkOrders(ids, db), getJobCardPricesForWorkOrders(ids, db)]);
  const identity = (f: { part_id: string | null; description: string; unit: string }) => ({ part_id: f.part_id, manual_material_name: f.part_id ? null : f.description, unit: f.unit });
  const stock = await getStockPriceMapsForWorkOrders(new Map(ids.map((id) => [id, (fulfillment.get(id) ?? []).map(identity)])), db);
  const allLineKeys = new Map<string, string[]>();
  const jobCards = orders.map((o) => {
    const lines = fulfillment.get(o.id) ?? [];
    allLineKeys.set(o.id, lines.map((l) => buildBalanceKey(identity(l))));
    const priced = priceJobCardMaterials(lines, stock.get(o.id) ?? new Map(), issued.get(o.id) ?? [], [], prices);
    return {
      id: o.id,
      number: o.work_order_number ?? "Job Card",
      status: o.status,
      closed: o.status === "Closed",
      lines: lines.filter((l) => tracked.jobLines.has(l.id)).map((l) => {
        const p = priced.materialLineById.get(l.id)!;
        return { id: l.id, description: l.description, unit: l.unit, required: l.required_qty, issued: l.issued_qty, cost: p.totalCost, missingPrice: p.isUnpriced };
      }),
      materialCost: priced.materialCostTotal,
      missingPrice: priced.hasUnpricedMaterial,
    };
  });

  const [requests, generals, receipts] = await Promise.all([
    db.parts_requests.findMany({ where: { id: { in: scope.requests } }, include: { parts_request_items: { orderBy: { id: "asc" } } }, orderBy: { id: "asc" } }),
    db.general_inventory_requests.findMany({ where: { id: { in: scope.generals } }, include: { items: { orderBy: { id: "asc" } } }, orderBy: { id: "asc" } }),
    db.offline_inventory_movements.findMany({ where: { deleted_at: null, movement_type: "RECEIVED", parts_request_id: { in: scope.requests }, OR: materials.map(movementsOf) }, select: { parts_request_id: true, quantity: true } }),
  ]);
  const requestFigures = [
    ...requests.map((r) => ({
      id: r.id,
      number: r.parts_request_number ?? "Materials Request",
      status: r.status,
      lines: r.parts_request_items.filter((i) => tracked.requestLines.has(i.id)).map((i) => ({ id: i.id, description: i.description, unit: i.unit, requested: Number(i.quantity_requested), received: Number(i.issued_quantity) })),
      receivedInStock: Number(receipts.filter((x) => x.parts_request_id === r.id).reduce((n, x) => n.add(x.quantity), dec(0))),
    })),
    ...generals.map((r) => ({
      id: r.id,
      number: r.request_number ?? "Materials Request",
      status: r.status,
      lines: r.items.filter((i) => tracked.generalLines.has(i.id)).map((i) => ({
        id: i.id,
        description: i.material_name,
        unit: i.inventory_unit ? `${i.unit} (1 = ${qty(i.conversion_quantity ?? 1)} ${i.inventory_unit})` : i.unit,
        requested: Number(i.quantity_requested),
        received: Number(i.received_quantity),
      })),
      receivedInStock: null,
    })),
  ];
  const figures = (await Promise.all(materials.map((m) => materialFigures(db, m)))).filter((f): f is MaterialFigures => f !== null);
  return { materials: figures, jobCards, requests: requestFigures, allLineKeys };
}

async function receivedValueThisMonth(db: Db, materials: Material[]): Promise<number> {
  const now = new Date();
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const rows = await db.offline_inventory_movements.findMany({
    where: { deleted_at: null, movement_type: "RECEIVED", movement_date: { gte: from }, OR: materials.map(movementsOf) },
    select: { quantity: true, unit_cost: true, total_cost: true },
  });
  return round3(rows.reduce((n, r) => n + (r.total_cost !== null ? Number(r.total_cost) : r.unit_cost !== null ? Number(r.quantity) * Number(r.unit_cost) : 0), 0));
}

// ── Work shared by the corrections ───────────────────────────────────────────

type Outcome = {
  summary: string;
  /** The material to show afterwards. */
  result: Material;
  notes: string[];
  discrepancies: string[];
  /** Original rows of everything changed, by table. */
  originals: Record<string, unknown[]>;
  entityId: string | null;
};
type Work = { tx: BackendTransaction; context: CurrentUserContext; now: Date; submissionId: string; reason: string; material: Material; linked: Linked };

/** `value` in at most `decimals` decimals, or a refusal: a quantity is never rounded silently. */
function exact(value: D, decimals: number, what: string): D {
  if (value.decimalPlaces() > decimals) fail(`${what} would become ${value.toString()}, which cannot be stored exactly. Check the conversion. Nothing was saved.`, "VALIDATION_ERROR");
  return value;
}

function unitFactor(basis: UnitBasis | null, factor: string, from: string, to: string): D {
  if (basis === "same_quantity") return dec(1);
  if (basis !== "convert") return fail(`Say what the saved ${from} quantities mean in ${to}. They are never assumed to be equal.`, "VALIDATION_ERROR");
  const parsed = parseAmount(factor, 4);
  if (!parsed) return fail(`Enter how many ${to} are in 1 ${from} (more than 0, up to 4 decimals).`, "VALIDATION_ERROR");
  return dec(parsed);
}

/**
 * Moves every record of `from` to the identity `to` (same material, new unit;
 * or the material it is combined into). Quantities × factor, unit costs ÷
 * factor, total costs untouched. No row is added or removed.
 */
async function moveIdentity(w: Work, from: Material, to: Material, factor: D): Promise<Pick<Outcome, "originals" | "notes" | "discrepancies">> {
  const { tx, now } = w;
  const same = factor.eq(1);
  const notes: string[] = [];
  const discrepancies: string[] = [];
  const perUnit = (v: D | null) => (v === null ? null : v.div(factor).toDecimalPlaces(6));
  const setup = (purchaseUnit: string | null, conversion: D | null, what: string) => {
    if (purchaseUnit === null || conversion === null) return { purchase_unit: purchaseUnit, conversion_quantity: conversion };
    const next = conversion.mul(factor);
    if (sameText(purchaseUnit, to.unit)) {
      if (!next.eq(1)) fail(`${what} says 1 ${purchaseUnit} = ${conversion.toString()} ${from.unit}. That cannot be right once the stock unit is ${to.unit}. Correct that purchase setup or the conversion first. Nothing was saved.`);
      return { purchase_unit: null, conversion_quantity: null };
    }
    return { purchase_unit: purchaseUnit, conversion_quantity: exact(next, 4, `${what}: the purchase conversion`) };
  };

  // Undone and deleted rows move too: a closed Job Card may be priced from a
  // receipt that was undone after its closure.
  const movements = await tx.offline_inventory_movements.findMany({ where: movementsOf(from), orderBy: { created_at: "asc" } });
  const identity = { manual_material_name: to.name, unit: to.unit, updated_at: now };
  if (same) await tx.offline_inventory_movements.updateMany({ where: { id: { in: movements.map((m) => m.id) } }, data: identity });
  else
    for (const m of movements) {
      const quantity = m.quantity.mul(factor);
      await tx.offline_inventory_movements.update({
        where: { id: m.id },
        data: { ...identity, quantity: m.deleted_at ? quantity.toDecimalPlaces(3) : exact(quantity, 3, `The ${qty(m.quantity)} ${from.unit} of ${day(m.movement_date)}`), unit_cost: perUnit(m.unit_cost) },
      });
    }

  const renamed = !sameText(from.name, to.name);
  for (const l of w.linked.jobLines) {
    const inOldUnit = sameText(l.unit_of_measure, from.unit);
    await tx.workOrderRequiredPart.update({
      where: { id: l.id },
      data: {
        ...(l.inventory_material_key !== null ? { inventory_material_key: to.key } : {}),
        ...(renamed && sameText(l.description, from.name) ? { description: to.name } : {}),
        ...(inOldUnit
          ? {
              unit_of_measure: to.unit,
              quantity_required: exact(l.quantity_required.mul(factor), 2, "The quantity on a Job Card line"),
              estimated_unit_cost: perUnit(l.estimated_unit_cost),
              ...setup(l.purchase_unit, l.conversion_quantity, "A Job Card line"),
              ...(sameText(l.entered_unit, from.unit) ? { entered_unit: to.unit, entered_quantity: l.entered_quantity ? exact(l.entered_quantity.mul(factor), 2, "The quantity on a Job Card line") : null } : {}),
            }
          : {}),
        updated_at: now,
      },
    });
  }

  for (const l of w.linked.requestLines) {
    const inOldUnit = sameText(l.unit, from.unit) || (l.unit === null && !same);
    const price = perUnit(l.unit_price);
    if (inOldUnit && price && price.decimalPlaces() > 3) notes.push("An estimated price on a Materials Request is rounded to 3 decimals. It is not used as a cost.");
    await tx.parts_request_items.update({
      where: { id: l.id },
      data: {
        ...(l.inventory_material_key !== null ? { inventory_material_key: to.key } : {}),
        ...(renamed && sameText(l.description, from.name) ? { description: to.name } : {}),
        ...(inOldUnit
          ? {
              unit: to.unit,
              quantity_requested: exact(l.quantity_requested.mul(factor), 2, "The quantity on a Materials Request"),
              issued_quantity: exact(l.issued_quantity.mul(factor), 2, "The received quantity on a Materials Request"),
              unit_price: price?.toDecimalPlaces(3) ?? null,
              ...setup(l.purchase_unit, l.conversion_quantity, "A Materials Request line"),
            }
          : {}),
      },
    });
  }

  for (const l of w.linked.generalLines) {
    const completed = l.request.status !== "Pending";
    let units: Prisma.general_inventory_request_itemsUpdateInput = {};
    if (l.inventory_unit !== null && sameText(l.inventory_unit, from.unit)) {
      const next = setup(l.unit, l.conversion_quantity ?? dec(1), "A standalone request");
      units = next.purchase_unit === null ? { unit: to.unit, inventory_unit: null, conversion_quantity: null } : { inventory_unit: to.unit, conversion_quantity: next.conversion_quantity };
    } else if (l.inventory_unit === null && sameText(l.unit, from.unit)) {
      units = same ? { unit: to.unit } : { inventory_unit: to.unit, conversion_quantity: factor };
    }
    if (sameText(l.request_unit, from.unit)) units = { ...units, request_unit: to.unit, request_quantity: l.request_quantity ? exact(l.request_quantity.mul(factor), 4, "The quantity on a standalone request") : null };
    await tx.general_inventory_request_items.update({ where: { id: l.id }, data: { inventory_material_key: to.key, ...units } });
    // A database trigger clears the price approval and printed total when a
    // unit changes. The printed total stays true; the approval of a received
    // request is history. A pending one must be verified again.
    await tx.general_inventory_request_items.update({
      where: { id: l.id },
      data: {
        printed_total: l.printed_total,
        amount_choice: l.amount_choice,
        ...(completed ? { authorized_unit_price: l.authorized_unit_price, price_authorized_by: l.price_authorized_by, price_authorized_at: l.price_authorized_at } : {}),
      },
    });
    if (!completed && l.unit_price !== null && Object.keys(units).length > 0) notes.push("A pending standalone request uses this unit. Its price must be verified again before it is received.");
  }

  const importRows = await tx.opening_stock_import_rows.findMany({ where: { OR: [{ material_key: insensitive(from.key) }, { proposed_material_key: insensitive(from.key) }] } });
  for (const r of importRows) {
    await tx.opening_stock_import_rows.update({
      where: { id: r.id },
      data: {
        ...(sameText(r.material_key, from.key) ? { material_key: to.key, material_name: to.name, material_unit: to.unit, quantity: r.quantity ? exact(r.quantity.mul(factor), 3, "An imported opening quantity") : null } : {}),
        ...(sameText(r.proposed_material_key, from.key) ? { proposed_material_key: to.key } : {}),
        updated_at: now,
      },
    });
  }
  const held = await tx.$queryRaw<{ id: string; candidate_keys: unknown }[]>`
    SELECT id, candidate_keys FROM opening_stock_import_rows WHERE outcome = 'held' AND candidate_keys @> to_jsonb(ARRAY[${from.key}::text])`;
  for (const h of held) {
    const keys = [...new Set((h.candidate_keys as string[]).map((k) => (k === from.key ? to.key : k)))];
    await tx.opening_stock_import_rows.update({ where: { id: h.id }, data: { candidate_keys: keys, updated_at: now } });
  }

  return { notes: [...new Set(notes)], discrepancies, originals: { movements, jobCardLines: w.linked.jobLines, requestLines: w.linked.requestLines, standaloneRequestLines: w.linked.generalLines, importRows, heldRows: held } };
}

// ── The four corrections ─────────────────────────────────────────────────────

const RECEIPT_REQUEST = /^REC\/MAT\/GEN\/\d+/;

async function undoReceipt(w: Work, input: Extract<CorrectionInput, { kind: "undo_receipt" }>): Promise<Outcome> {
  const { tx, now, material } = w;
  const rows = await tx.offline_inventory_movements.findMany({ where: { ...movementsOf(material), deleted_at: null } });
  const receipt = rows.find((r) => r.id === input.movementId && r.movement_type === "RECEIVED");
  if (!receipt) return fail("This receipt is not in stock any more. It may have been undone already. Nothing was saved.", "NOT_FOUND");

  const coverage = coverageAfter(rows.map((r) => ({ id: r.id, type: r.movement_type, day: day(r.movement_date), quantity: Number(r.quantity) })), receipt.id);
  if (coverage.balance < 0) {
    fail(`This receipt cannot be undone: without its ${qty(receipt.quantity)} ${receipt.unit}, the other stock is ${qty(-coverage.balance)} ${receipt.unit} short of what was issued. Choose another receipt, or correct the issue first.`);
  }
  await tx.offline_inventory_movements.update({ where: { id: receipt.id }, data: { deleted_at: now, updated_at: now } });

  const notes: string[] = [];
  const discrepancies: string[] = [];
  const originals: Record<string, unknown[]> = { movements: [receipt] };
  if (coverage.earlyIssues.length > 0) {
    discrepancies.push(`The quantities are covered, but ${coverage.earlyIssues.length === 1 ? "an issue is" : `${coverage.earlyIssues.length} issues are`} dated before the remaining stock arrived. Check that the right receipt was chosen.`);
  }

  if (receipt.parts_request_id) {
    const request = await tx.parts_requests.findUniqueOrThrow({ where: { id: receipt.parts_request_id } });
    const lines = w.linked.requestLines.filter((l) => l.parts_request_id === request.id);
    const left = rows.filter((r) => r.id !== receipt.id && r.movement_type === "RECEIVED" && r.parts_request_id === request.id).reduce((n, r) => n.add(r.quantity), dec(0));
    if (lines.length !== 1) {
      discrepancies.push(`${request.parts_request_number ?? "The Materials Request"} has ${lines.length} lines for this material, so its received quantity is not changed. Check it.`);
    } else if (lines[0].issued_quantity.gt(left)) {
      // The request counted this receipt.
      originals.requestLines = [lines[0]];
      originals.requests = [{ id: request.id, status: request.status }];
      await tx.parts_request_items.update({ where: { id: lines[0].id }, data: { issued_quantity: left.toDecimalPlaces(2), stock_availability: left.gt(0) ? "Partial" : "Unchecked" } });
      const job = await tx.work_orders.findUnique({ where: { id: request.work_order_id }, select: { status: true } });
      const needs = ((await getMaterialFulfillmentForWorkOrders(tx, [request.work_order_id])).get(request.work_order_id) ?? []).some((f) => f.remaining_qty > 1e-9);
      if (["Issued", "Partially Issued"].includes(request.status) && job?.status !== "Closed" && needs) {
        const any = (await tx.parts_request_items.aggregate({ where: { parts_request_id: request.id }, _sum: { issued_quantity: true } }))._sum.issued_quantity;
        await tx.parts_requests.update({ where: { id: request.id }, data: { status: any?.gt(0) ? "Partially Issued" : "Approved", updated_by: w.context.userId } });
      }
    }
  }

  const number = !receipt.parts_request_id ? receipt.reference_number?.match(RECEIPT_REQUEST)?.[0] : undefined;
  if (number) {
    const lines = await tx.general_inventory_request_items.findMany({ where: { id: { in: w.linked.generalLines.map((l) => l.id) }, request: { request_number: number } } });
    const matches = lines.filter((l) => l.received_quantity.mul(l.conversion_quantity ?? 1).sub(receipt.quantity).abs().lt(0.0005) && l.received_quantity.gt(0));
    if (matches.length === 1) {
      originals.standaloneRequestLines = matches;
      await tx.general_inventory_request_items.update({ where: { id: matches[0].id }, data: { received_quantity: 0, received_unit_price: null } });
      notes.push(`${number} stays Completed and will show 0 received for this material. If the goods still arrive, make a new request.`);
    } else discrepancies.push(`The line of ${number} for this receipt could not be identified, so that request still shows it as received. Check it.`);
  }

  if (day(receipt.movement_date).slice(0, 7) !== day(now).slice(0, 7) && receipt.total_cost !== null) {
    notes.push(`This receipt is from an earlier month. MMS reports show the corrected Received Value; the FMP feed only sends the current month.`);
  }
  return { summary: `Undid the receipt of ${qty(receipt.quantity)} ${receipt.unit} of ${day(receipt.movement_date)} (${receipt.id.slice(0, 8)})`, result: material, notes, discrepancies, originals, entityId: receipt.id };
}

function requireManual(m: Material) {
  if (m.partId) fail(`${m.name} comes from the parts catalogue. Its name and unit are kept there and cannot be corrected here.`);
}

async function correctUnit(w: Work, input: Extract<CorrectionInput, { kind: "correct_unit" }>, to: Material): Promise<Outcome> {
  const { tx, now, material: from } = w;
  requireManual(from);
  if (sameText(from.unit, to.unit)) fail(`The stock unit is already ${from.unit}.`, "VALIDATION_ERROR");
  if (await tx.offline_inventory_movements.findFirst({ where: { ...movementsOf(to), deleted_at: null }, select: { id: true } })) {
    fail(`${to.name} already has another record in ${to.unit}. If both are the same item, use Combine Duplicate Materials instead.`);
  }
  const factor = unitFactor(input.basis, input.factor, from.unit, to.unit);

  // Settings left behind by a record that no longer exists.
  const stale = await tx.inventory_material_settings.findFirst({ where: settingsOf(to) });
  if (stale?.item_code) fail(`Item Code ${stale.item_code} is already saved for ${to.name} in ${to.unit}. Resolve that record first.`);
  if (stale) await tx.inventory_material_settings.delete({ where: { id: stale.id } });

  const settings = await tx.inventory_material_settings.findFirst({ where: settingsOf(from) });
  const moved = await moveIdentity(w, from, to, factor);
  if (settings) {
    const conversion = settings.conversion_quantity?.mul(factor) ?? null;
    const replacesSetup = sameText(settings.purchase_unit, to.unit);
    if (replacesSetup) moved.notes.push(`The purchase setup "1 ${settings.purchase_unit} = ${qty(settings.conversion_quantity ?? 1)} ${from.unit}" is removed: future purchases are in ${to.unit}, the stock unit.`);
    const price = settings.default_job_card_price?.div(factor) ?? null;
    if (price && price.decimalPlaces() > 3) moved.notes.push("The Default Job Card Price is rounded to 3 decimals. It is only a suggestion for new Job Cards.");
    await tx.inventory_material_settings.update({
      where: { id: settings.id },
      data: {
        unit: to.unit,
        purchase_unit: replacesSetup ? null : settings.purchase_unit,
        conversion_quantity: replacesSetup || conversion === null ? null : exact(conversion, 4, "The purchase conversion"),
        minimum_stock_quantity: settings.minimum_stock_quantity ? exact(settings.minimum_stock_quantity.mul(factor), 3, "The minimum stock level") : settings.minimum_stock_quantity,
        reorder_quantity: settings.reorder_quantity ? exact(settings.reorder_quantity.mul(factor), 3, "The reorder quantity") : settings.reorder_quantity,
        default_job_card_price: price?.toDecimalPlaces(3) ?? null,
        updated_at: now,
      },
    });
    if (await tx.inventory_cost_estimates.findFirst({ where: { settings_id: settings.id }, select: { id: true } })) moved.notes.push(`The estimated cost was entered per ${from.unit} and is no longer used.`);
  }
  return {
    ...moved,
    summary: input.basis === "same_quantity" ? `Changed the stock unit from ${from.unit} to ${to.unit}; the quantities were already in ${to.unit}` : `Converted the stock unit: 1 ${from.unit} = ${factor.toString()} ${to.unit}`,
    result: to,
    originals: { ...moved.originals, settings: [settings, stale].filter(Boolean) },
    entityId: null,
  };
}

async function combine(w: Work, input: Extract<CorrectionInput, { kind: "combine" }>, to: Material): Promise<Outcome> {
  const { tx, material: from } = w;
  requireManual(from);
  requireManual(to);
  if (from.key === to.key) fail("Choose two different records.", "VALIDATION_ERROR");
  if (!input.sameItem) fail("Confirm that both records are the same physical item. A matching name is not enough.", "VALIDATION_ERROR");
  const factor = sameText(from.unit, to.unit) ? dec(1) : unitFactor(input.basis, input.factor, from.unit, to.unit);
  const [source, target] = await Promise.all([tx.inventory_material_settings.findFirst({ where: settingsOf(from) }), tx.inventory_material_settings.findFirst({ where: settingsOf(to) })]);
  if (target?.archived_at) fail(`${to.name} (${to.unit}) is archived. Restore it first.`);
  if (source?.item_code && !target?.item_code) {
    fail(`Item Code ${source.item_code} belongs to the record that would be removed. Keep the record with the Item Code instead.`);
  }
  const posted = await tx.opening_stock_import_rows.count({ where: { OR: [{ material_key: insensitive(from.key) }, { material_key: insensitive(to.key) }], outcome: { in: ["posted_existing", "registered_new"] }, reversed_at: null } });
  if (posted > 1) fail("Both records have imported opening stock, and one material can only have it once. First set the wrong one to 0 with Correct Opening Stock.");

  const moved = await moveIdentity(w, from, to, factor);
  if (source) {
    await tx.inventory_material_settings.delete({ where: { id: source.id } });
    if (source.item_code) moved.discrepancies.push(`Item Code ${source.item_code} is retired. The material keeps ${target!.item_code}.`);
    if (source.purchase_unit) moved.notes.push(`The purchase setup of the removed record (1 ${source.purchase_unit} = ${qty(source.conversion_quantity ?? 1)} ${from.unit}) is not carried over. The kept record's setup applies.`);
    if (source.default_job_card_price !== null || source.minimum_stock_quantity !== null || source.reorder_quantity !== null) moved.notes.push("The stock alerts and Default Job Card Price of the kept record apply. Those of the removed record are kept in the correction history only.");
  }
  return {
    ...moved,
    summary: `Combined ${from.name} (${from.unit}) into ${to.name} (${to.unit}${target?.item_code ? `, ${target.item_code}` : ""})${input.basis === "convert" && !factor.eq(1) ? `; 1 ${from.unit} = ${factor.toString()} ${to.unit}` : ""}`,
    result: to,
    originals: { ...moved.originals, settings: source ? [source] : [] },
    entityId: null,
  };
}

async function correctOpeningStock(w: Work, input: Extract<CorrectionInput, { kind: "opening_stock" }>): Promise<Outcome> {
  const { tx, now, material } = w;
  const rows = await tx.offline_inventory_movements.findMany({ where: { ...movementsOf(material), deleted_at: null } });
  const record = rows.find((r) => r.id === input.movementId && r.movement_type === "OPENING_STOCK" && r.quantity.gt(0));
  if (!record) return fail("This opening stock record was not found. If the material was only registered at zero, use Add Opening Stock.", "NOT_FOUND");
  const parsed = parseAmount(input.quantity, 3, true);
  if (parsed === null) return fail("Enter the correct opening quantity (0 or more, up to 3 decimals).", "VALIDATION_ERROR");
  const quantity = dec(parsed);
  let cost = record.unit_cost;
  if (input.unitCost.trim() !== "") {
    const c = parseCorrectedUnitCost(input.unitCost);
    if (!c.ok) return fail(c.error, "VALIDATION_ERROR");
    cost = dec(c.value);
  }
  const costChanged = !(cost === record.unit_cost || (cost !== null && record.unit_cost !== null && cost.eq(record.unit_cost)));
  if (quantity.eq(record.quantity) && !costChanged) fail("This is already the recorded opening stock.", "VALIDATION_ERROR");

  const others = rows.filter((r) => r.id !== record.id);
  const balance = others.reduce((n, r) => (r.movement_type === "ISSUED" ? n.sub(r.quantity) : ["RECEIVED", "OPENING_STOCK"].includes(r.movement_type) ? n.add(r.quantity) : n), quantity);
  if (balance.lt(0)) fail(`The opening stock cannot be ${qty(quantity)} ${material.unit}: ${qty(balance.neg())} ${material.unit} more was already issued.`);

  const importRow = await tx.opening_stock_import_rows.findFirst({ where: { movement_id: record.id } });
  const originals = { movements: [record], importRows: importRow ? [importRow] : [] };
  const notes: string[] = [];
  if (quantity.eq(0)) {
    // Reversed, as an import reversal is: the movement is soft-deleted, and the
    // material stays registered at zero if nothing else is recorded for it.
    await tx.offline_inventory_movements.update({ where: { id: record.id }, data: { deleted_at: now, updated_at: now } });
    if (importRow && !importRow.reversed_at) await tx.opening_stock_import_rows.update({ where: { id: importRow.id }, data: { reversed_at: now, reversed_by: w.context.userId, reversal_note: w.reason, updated_at: now } });
    if (others.length === 0) {
      await tx.offline_inventory_movements.create({
        data: { movement_type: "OPENING_STOCK", movement_date: record.movement_date, part_id: record.part_id, manual_material_name: record.manual_material_name, manual_part_number: record.manual_part_number, ss_rec_code: record.ss_rec_code, category: record.category, counterparty: record.counterparty, quantity: 0, unit: record.unit, remarks: "Registered at zero: opening stock reversed", created_by: w.context.userId },
      });
    }
    notes.push("The opening stock is reversed. A correct one can be added once later.");
  } else {
    const total = cost === null ? null : quantity.mul(cost).toDecimalPlaces(3);
    await tx.offline_inventory_movements.update({ where: { id: record.id }, data: { quantity, unit_cost: cost, total_cost: total, updated_at: now } });
    if (importRow) await tx.opening_stock_import_rows.update({ where: { id: importRow.id }, data: { quantity, updated_at: now } });
    if (costChanged) {
      // The same history Correct Unit Cost writes: closed Job Cards read it to keep the cost they had.
      await tx.inventory_unit_cost_corrections.create({
        data: {
          client_submission_id: w.submissionId, movement_id: record.id, material_key: material.key, material_name: material.name, unit: record.unit, movement_type: record.movement_type,
          movement_date: record.movement_date, quantity, previous_unit_cost: record.unit_cost, previous_total_cost: record.total_cost, new_unit_cost: cost!, new_total_cost: total!, reason: w.reason, corrected_by: w.context.userId,
        },
      });
    }
  }
  return {
    summary: `Corrected the opening stock from ${qty(record.quantity)} to ${qty(quantity)} ${record.unit}${costChanged && !quantity.eq(0) ? `, unit cost from ${record.unit_cost === null ? "unknown" : record.unit_cost.toFixed(3)} to ${cost!.toFixed(3)} KWD` : ""}`,
    result: material,
    notes,
    discrepancies: [],
    originals,
    entityId: record.id,
  };
}

// ── One transaction: check, change, compare ──────────────────────────────────

class RolledBack extends Error {
  readonly preview: CorrectionPreview;
  constructor(preview: CorrectionPreview) {
    super("Correction preview rolled back");
    this.preview = preview;
  }
}

const KINDS = Object.keys(CORRECTION_LABEL) as CorrectionKind[];

/** Rebuilds the input from what the browser sent: only known fields, as text. */
export function readCorrectionInput(raw: unknown): CorrectionInput {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const text = (k: string) => (typeof r[k] === "string" ? (r[k] as string).trim() : "");
  const kind = KINDS.find((k) => k === r.kind);
  const base = { key: text("key"), reason: text("reason") };
  const basis = r.basis === "same_quantity" || r.basis === "convert" ? r.basis : null;
  if (kind === "undo_receipt") return { kind, ...base, movementId: text("movementId") };
  if (kind === "correct_unit") return { kind, ...base, newUnit: text("newUnit"), basis, factor: text("factor") };
  if (kind === "opening_stock") return { kind, ...base, movementId: text("movementId"), quantity: text("quantity"), unitCost: text("unitCost") };
  if (kind === "combine") return { kind, ...base, targetKey: text("targetKey"), sameItem: r.sameItem === true, basis, factor: text("factor") };
  return fail("Choose what to correct.", "VALIDATION_ERROR");
}

type SaveOptions = { submissionId: string; token: string; acknowledged: boolean } | null;
type Saved = { status: "saved"; key: string; summary: string; scope: Scope | null };

async function run(tx: BackendTransaction, context: CurrentUserContext, input: CorrectionInput, save: SaveOptions): Promise<Saved> {
  // The role as it is now, held until the transaction ends.
  if ((await currentRoleSlug(tx, context.userId)) !== "super_admin") throw new AppError(CORRECTION_FORBIDDEN, { code: "FORBIDDEN" });

  const alreadySaved = async (): Promise<Saved | null> => {
    const done = save ? await tx.audit_logs.findUnique({ where: { id: save.submissionId } }) : null;
    if (!done) return null;
    const meta = done.metadata as { resultKey?: string; request?: unknown };
    if (done.action !== CORRECTION_AUDIT_ACTION || done.actor_id !== context.userId || JSON.stringify(sortKeys(meta.request)) !== JSON.stringify(sortKeys(input))) fail("This form was already used. Refresh and try again.");
    return { status: "saved", key: meta.resultKey!, summary: done.summary, scope: null };
  };
  const earlier = await alreadySaved();
  if (earlier) return earlier;

  let material = await findMaterial(tx, input.key);
  let target: Material | null = null;
  if (input.kind === "combine") target = await findMaterial(tx, input.targetKey);
  if (input.kind === "correct_unit") {
    const unit = normalizeImportUnit(input.newUnit);
    const problem = unit ? importUnitProblem(unit) : "Choose the correct stock unit";
    if (problem) fail(`${problem}.`, "VALIDATION_ERROR");
    target = { ...material, unit, key: buildBalanceKey({ part_id: null, manual_material_name: material.name, unit }) };
  }
  const existing = () => (input.kind === "combine" ? [material, target!] : [material]);

  // Lock order used everywhere: Job Cards, request rows, then materials.
  const scope = scopeOf(await Promise.all(existing().map((m) => linkedRows(tx, m))));
  for (const id of scope.workOrders) await lockJobCardActivity(tx, id);
  for (const id of scope.requests) await lockPartsRequestForUpdate(tx, id);
  for (const id of scope.generals) await lockGeneralInventoryRequest(tx, id);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${MATERIAL_MASTER_IMPORT_LOCK_KEY}, 0))`;
  const keys = [...new Set([material.key, ...(target ? [target.key] : [])])].sort();
  for (const key of keys) await lockMaterial(tx, key);

  // The same form may have been saved while this one waited for the locks.
  const meanwhile = await alreadySaved();
  if (meanwhile) return meanwhile;
  material = await findMaterial(tx, input.key);
  if (input.kind === "combine") target = await findMaterial(tx, input.targetKey);
  const linked = await Promise.all(existing().map((m) => linkedRows(tx, m)));
  if (JSON.stringify(scopeOf(linked)) !== JSON.stringify(scope)) fail("A linked Job Card or request changed just now. Nothing was saved. Try again.");

  const tracked: Tracked = {
    jobLines: new Set(linked.flatMap((l) => l.jobLines.map((r) => r.id))),
    requestLines: new Set(linked.flatMap((l) => l.requestLines.map((r) => r.id))),
    generalLines: new Set(linked.flatMap((l) => l.generalLines.map((r) => r.id))),
  };
  const watched = target && target.key !== material.key ? [material, target] : [material];
  const before = await readFigures(tx, watched, scope, tracked);
  const receivedBefore = await receivedValueThisMonth(tx, watched);

  const w: Work = { tx, context, now: new Date(), submissionId: save?.submissionId ?? crypto.randomUUID(), reason: input.reason || "Preview", material, linked: linked[0] };
  const outcome =
    input.kind === "undo_receipt" ? await undoReceipt(w, input)
    : input.kind === "correct_unit" ? await correctUnit(w, input, target!)
    : input.kind === "combine" ? await combine(w, input, target!)
    : await correctOpeningStock(w, input);

  const after = await readFigures(tx, watched, scope, tracked);
  const receivedAfter = await receivedValueThisMonth(tx, watched);
  const discrepancies = [...outcome.discrepancies];
  for (const a of after.jobCards) {
    const b = before.jobCards.find((j) => j.id === a.id)!;
    const cost = (j: typeof a) => (j.missingPrice ? `${kwd(j.materialCost)} with a missing price` : kwd(j.materialCost));
    const changed = a.materialCost !== b.materialCost || a.missingPrice !== b.missingPrice;
    if (changed && a.closed) {
      fail(`Job Card ${a.number} is Closed and its material cost would change from ${cost(b)} to ${cost(a)}. The cost of a closed Job Card is never changed here. Nothing was saved.`);
    }
    if (changed) discrepancies.push(`Job Card ${a.number}: the material cost changes from ${cost(b)} to ${cost(a)}.`);
    const duplicates = (k: string[]) => k.length - new Set(k).size;
    if (duplicates(after.allLineKeys.get(a.id) ?? []) > duplicates(before.allLineKeys.get(a.id) ?? [])) {
      fail(`Job Card ${a.number} lists both records on separate lines, so one issue would be counted twice. Remove one of the lines first. Nothing was saved.`);
    }
    for (const line of a.lines) if (!a.closed && line.issued + 1e-9 < line.required && line.issued < (b.lines.find((l) => l.id === line.id)?.issued ?? 0)) discrepancies.push(`Job Card ${a.number}: ${qty(line.required - line.issued)} ${line.unit} is no longer covered by an issue.`);
  }
  for (const r of after.requests) {
    const received = round3(r.lines.reduce((n, l) => n + l.received, 0));
    if (r.receivedInStock !== null && r.lines.length > 0 && Math.abs(received - r.receivedInStock) > 1e-9) {
      discrepancies.push(`${r.number} shows ${qty(received)} received, but Inventory has receipts of ${qty(r.receivedInStock)} for it. This correction does not change that.`);
    }
  }

  const strip = (f: typeof before): CorrectionFigures => ({ materials: f.materials, jobCards: f.jobCards, requests: f.requests });
  const shown = { kind: input.kind, summary: outcome.summary, before: strip(before), after: strip(after), receivedThisMonth: { before: receivedBefore, after: receivedAfter }, notes: outcome.notes, discrepancies };
  // The reason may still be edited after the check; everything else may not.
  const token = createHash("sha256").update(JSON.stringify([{ ...input, reason: "" }, shown])).digest("hex");
  const preview: CorrectionPreview = { ...shown, token };
  if (!save || save.token !== token) throw new RolledBack(preview);
  if (discrepancies.length > 0 && !save.acknowledged) fail("Confirm the listed differences before saving.", "VALIDATION_ERROR");

  await tx.audit_logs.create({
    data: {
      id: save.submissionId,
      actor_id: context.userId,
      action: CORRECTION_AUDIT_ACTION,
      entity_type: outcome.entityId ? "offline_inventory_movement" : "inventory_material",
      entity_id: outcome.entityId,
      summary: outcome.summary.slice(0, 500),
      metadata: plain({ ...shown, request: input, reason: input.reason, correctedByName: context.profile.full_name, sourceKey: material.key, resultKey: outcome.result.key, originals: outcome.originals }),
    },
  });
  // Named on every linked record too, without amounts.
  const mention = (entity_type: string, ids: string[]) => ids.map((entity_id) => ({ actor_id: context.userId, action: `${entity_type}.inventory_corrected`, entity_type, entity_id, summary: `Inventory corrected: ${outcome.summary}`.slice(0, 500), metadata: { correctionId: save.submissionId } }));
  await tx.audit_logs.createMany({ data: [...mention("work_order", scope.workOrders), ...mention("parts_request", scope.requests), ...mention("general_inventory_request", scope.generals)] });
  return { status: "saved", key: outcome.result.key, summary: outcome.summary, scope };
}

// jsonb does not keep the order of object keys.
function sortKeys(v: unknown): unknown {
  return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v;
}

function friendly(error: unknown): never {
  if (error instanceof Error && error.message.includes("opening_stock_import_rows_material_posted_unique")) fail("One material can only have imported opening stock once. Nothing was saved.");
  if (error instanceof Error && /numeric field overflow/.test(error.message)) fail("The corrected figures are too large. Check the conversion. Nothing was saved.", "VALIDATION_ERROR");
  throw error;
}

/** What the correction would do, on the live figures. Rolled back: writes nothing. */
export async function previewCorrection(context: CurrentUserContext, raw: unknown): Promise<CorrectionPreview> {
  if (!isInventorySuperAdmin(context)) throw new AppError(CORRECTION_FORBIDDEN, { code: "FORBIDDEN" });
  const input = readCorrectionInput(raw);
  try {
    await withBackendTransaction(context.userId, (tx) => run(tx, context, input, null));
  } catch (error) {
    if (error instanceof RolledBack) return error.preview;
    return friendly(error);
  }
  throw new Error("A correction preview must roll back.");
}

export async function applyCorrection(context: CurrentUserContext, raw: unknown, save: { submissionId: string; token: string; acknowledged: boolean }): Promise<CorrectionResult> {
  if (!isInventorySuperAdmin(context)) throw new AppError(CORRECTION_FORBIDDEN, { code: "FORBIDDEN" });
  const input = readCorrectionInput(raw);
  const problem = reasonProblem(input.reason);
  if (problem) throw new AppError(problem, { code: "VALIDATION_ERROR" });
  if (!isSubmissionId(save.submissionId) || !save.token) throw new AppError("Check the result before saving.", { code: "VALIDATION_ERROR" });
  const saved = await withBackendTransaction(context.userId, (tx) => run(tx, context, input, { ...save, submissionId: save.submissionId.toLowerCase() })).catch((error: unknown) => {
    if (error instanceof RolledBack) return error;
    return friendly(error);
  });
  if (saved instanceof RolledBack) return { status: "changed", message: CORRECTION_CHANGED, preview: saved.preview };
  if (saved.scope) {
    await Promise.all([
      emitOfflineInventoryRealtimeEvent(REALTIME_EVENTS.OFFLINE_INVENTORY_MATERIAL_UPDATED, null, context.userId),
      ...saved.scope.workOrders.map((id) => emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_UPDATED, id, context.userId)),
      ...saved.scope.requests.map((id) => emitMaterialsRequestRealtimeEvent(REALTIME_EVENTS.MATERIALS_REQUEST_UPDATED, id, context.userId)),
    ]);
  }
  return { status: "saved", key: saved.key, summary: saved.summary };
}

// ── The Correct Inventory page ───────────────────────────────────────────────

export type CorrectionRecord = {
  id: string;
  type: string;
  date: string;
  enteredAt: string;
  enteredBy: string;
  quantity: number;
  unit: string;
  unitCost: number | null;
  totalCost: number | null;
  reference: string | null;
  receivedFrom: string | null;
  remarks: string | null;
  request: string | null;
  jobCard: string | null;
  /** How a request receipt was entered, from the audit log; null when unknown. */
  enteredThrough: string | null;
};
export type CorrectionHistoryRow = { id: string; label: string; summary: string; reason: string; by: string; at: string; originals: string[] };
export type CorrectionPageData = {
  material: MaterialFigures;
  isCatalogPart: boolean;
  archived: boolean;
  purchaseSetup: string | null;
  records: CorrectionRecord[];
  /** Records with exactly this name, for attention only. */
  sameName: MaterialFigures[];
  history: CorrectionHistoryRow[];
};

type HistoryMeta = { kind: CorrectionKind; reason: string; correctedByName?: string; sourceKey: string; resultKey: string; originals?: { movements?: Array<{ id: string; movement_type: string; movement_date: string; quantity: string; unit: string; unit_cost: string | null }> } };

/** Corrections of this record, and of the records it came from, newest first. */
async function correctionHistory(key: string): Promise<CorrectionHistoryRow[]> {
  const found = new Map<string, CorrectionHistoryRow>();
  let frontier: Array<{ key: string; until: Date }> = [{ key, until: new Date(8.64e15) }];
  for (let step = 0; step < 20 && frontier.length > 0; step++) {
    const next: typeof frontier = [];
    for (const f of frontier) {
      const rows = await prisma.audit_logs.findMany({
        where: { action: CORRECTION_AUDIT_ACTION, metadata: { path: ["resultKey"], equals: f.key }, ...(f.until.getTime() < 8e15 ? { created_at: { lt: f.until } } : {}) },
        orderBy: { created_at: "desc" },
        take: 50,
      });
      for (const r of rows) {
        if (found.has(r.id)) continue;
        const meta = r.metadata as unknown as HistoryMeta;
        found.set(r.id, {
          id: r.id,
          label: CORRECTION_LABEL[meta.kind] ?? "Correction",
          summary: r.summary,
          reason: meta.reason,
          by: meta.correctedByName ?? "Unknown",
          at: r.created_at.toISOString(),
          originals: (meta.originals?.movements ?? []).filter((m) => Number(m.quantity) !== 0).map((m) => `${m.movement_type === "RECEIVED" ? "Received" : m.movement_type === "ISSUED" ? "Issued" : "Opening stock"} ${qty(m.quantity)} ${m.unit} on ${m.movement_date.slice(0, 10)}, ${m.unit_cost === null ? "no cost" : `${Number(m.unit_cost).toFixed(3)} KWD each`} (${m.id})`),
        });
        if (meta.sourceKey !== f.key) next.push({ key: meta.sourceKey, until: r.created_at });
      }
    }
    frontier = next;
  }
  return [...found.values()].sort((a, b) => b.at.localeCompare(a.at));
}

export async function getCorrectionPage(context: CurrentUserContext, key: string): Promise<CorrectionPageData | null> {
  if (!isInventorySuperAdmin(context)) throw new AppError(CORRECTION_FORBIDDEN, { code: "FORBIDDEN" });
  const material = await findMaterial(prisma, key).catch(() => null);
  if (!material) return null;
  const [figures, settings, rows, names, history] = await Promise.all([
    materialFigures(prisma, material),
    prisma.inventory_material_settings.findFirst({ where: settingsOf(material) }),
    prisma.offline_inventory_movements.findMany({
      where: { ...movementsOf(material), deleted_at: null, NOT: { movement_type: "OPENING_STOCK", quantity: 0 } },
      orderBy: [{ created_at: "asc" }],
      include: { profiles: { select: { full_name: true } }, parts_requests: { select: { parts_request_number: true } }, work_orders: { select: { work_order_number: true } } },
    }),
    material.partId
      ? Promise.resolve([])
      : prisma.offline_inventory_movements.findMany({ where: { part_id: null, manual_material_name: insensitive(material.name), deleted_at: null }, distinct: ["unit"], select: { part_id: true, manual_material_name: true, unit: true } }),
    correctionHistory(material.key),
  ]);
  const others = new Map(names.map((n) => [buildBalanceKey(n), n]));
  others.delete(material.key);
  const requestIds = sortedIds(rows.map((r) => r.parts_request_id));
  const entries = requestIds.length ? await prisma.audit_logs.findMany({ where: { action: { in: ["parts_request.receive", "parts_request.issue"] }, entity_id: { in: requestIds } }, select: { action: true, entity_id: true, created_at: true } }) : [];
  return {
    material: figures!,
    isCatalogPart: material.partId !== null,
    archived: settings?.archived_at != null,
    purchaseSetup: settings?.purchase_unit && settings.conversion_quantity ? `1 ${settings.purchase_unit} = ${qty(settings.conversion_quantity)} ${material.unit}` : null,
    records: rows.map((r) => {
      const entry = entries.find((e) => r.movement_type === "RECEIVED" && e.entity_id === r.parts_request_id && Math.abs(e.created_at.getTime() - r.created_at.getTime()) < 20_000);
      return {
        id: r.id,
        type: r.movement_type,
        date: day(r.movement_date),
        enteredAt: r.created_at.toISOString(),
        enteredBy: r.profiles.full_name,
        quantity: Number(r.quantity),
        unit: r.unit,
        unitCost: num(r.unit_cost),
        totalCost: num(r.total_cost),
        reference: r.reference_number,
        receivedFrom: r.counterparty,
        remarks: r.remarks,
        request: r.parts_requests?.parts_request_number ?? null,
        jobCard: r.work_orders?.work_order_number ?? null,
        enteredThrough: entry ? (entry.action === "parts_request.issue" ? "Receive Materials button, list or request page (counted on the request)" : "Store Keeper typed form on the request page (not counted on the request)") : null,
      };
    }),
    sameName: (await Promise.all([...others.entries()].map(([k, n]) => materialFigures(prisma, { key: k, partId: null, name: n.manual_material_name!, unit: n.unit })))).filter((f): f is MaterialFigures => f !== null),
    history,
  };
}
