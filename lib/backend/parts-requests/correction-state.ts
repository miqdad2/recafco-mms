import "server-only";

import { getActiveRequest, getCorrectedSinceReturn, getRequestActivity, getReturnedRequests, isRequestCorrected, sameRequestMaterial } from "@/lib/backend/parts-requests/correction";
import { ACTIVE_MATERIALS_REQUEST_STATUSES } from "@/lib/backend/parts-requests/repository";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import type { prisma } from "@/lib/db/prisma";
import { awaitsApproval } from "@/lib/parts-requests/approval-rule";
import { askManagerToReturn, materialsLockFor, requestedLinesHelp, returnBlockedReason } from "@/lib/parts-requests/request-correction";
import type { RequestLock } from "@/lib/work-orders/job-card-edit-materials";
import { getMaterialFulfillmentForWorkOrders } from "@/lib/work-orders/material-fulfillment";

// Read-only facts for the correction screens (Job Card, Edit Job Card,
// Materials Request, Daily Activity). The actions check everything again.

type DbClient = typeof prisma | BackendTransaction;

export type RequestItemFact = {
  id: string;
  description: string;
  quantity: number;
  unit: string;
  /** Stock on hand for the same material, per unit — units are never converted here. */
  onHand: Array<{ unit: string; quantity: number }>;
  /** In stock, but only in another unit (e.g. requested in PCS, kept in LITER). */
  otherUnitOnly: boolean;
};

export type RequestFacts = {
  id: string;
  number: string | null;
  status: string;
  /** Sent back with Approve, so a screen opened before a later change cannot approve it. */
  version: string;
  returned: { reason: string | null; byName: string | null; at: string } | null;
  /** Data Entry corrected it after the return and it asks for what the Job Card needs. */
  corrected: boolean;
  /** Returned, not corrected, but already equal to the Job Card: the Manager may still approve it as it is. */
  approvableAsIs: boolean;
  items: RequestItemFact[];
  coveredByStock: boolean;
  /** Made for an open Job Card and not approved yet: nothing may be received. */
  needsApproval: boolean;
};

const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

export async function getRequestFacts(db: DbClient, requestIds: string[]): Promise<Map<string, RequestFacts>> {
  const result = new Map<string, RequestFacts>();
  if (requestIds.length === 0) return result;
  const [requests, returned] = await Promise.all([
    db.parts_requests.findMany({
      where: { id: { in: requestIds } },
      select: {
        id: true, parts_request_number: true, status: true, approved_by: true, updated_at: true, work_order_id: true,
        parts_request_items: {
          orderBy: [{ created_at: "asc" }, { id: "asc" }],
          select: { id: true, part_id: true, description: true, quantity_requested: true, issued_quantity: true, unit: true },
        },
      },
    }),
    getReturnedRequests(db, requestIds),
  ]);
  const active = requests.filter((r) => (ACTIVE_MATERIALS_REQUEST_STATUSES as readonly string[]).includes(r.status));
  const items = active.flatMap((r) => r.parts_request_items);
  const partIds = [...new Set(items.flatMap((i) => (i.part_id ? [i.part_id] : [])))];
  const names = [...new Set(items.filter((i) => !i.part_id).map((i) => i.description))];
  const [grouped, people] = await Promise.all([
    items.length
      ? db.offline_inventory_movements.groupBy({
          by: ["part_id", "manual_material_name", "unit", "movement_type"],
          where: {
            deleted_at: null,
            OR: [
              ...(partIds.length ? [{ part_id: { in: partIds } }] : []),
              ...(names.length ? [{ part_id: null, manual_material_name: { in: names, mode: "insensitive" as const } }] : []),
            ],
          },
          _sum: { quantity: true },
        })
      : Promise.resolve([]),
    db.profiles.findMany({ where: { id: { in: [...returned.values()].flatMap((r) => (r.byId ? [r.byId] : [])) } }, select: { id: true, full_name: true } }),
  ]);
  const correctedSince = await getCorrectedSinceReturn(db, returned);
  const nameOf = new Map(people.map((p) => [p.id, p.full_name]));
  // material -> unit -> on hand
  const stock = new Map<string, Map<string, { unit: string; quantity: number }>>();
  for (const g of grouped) {
    const key = g.part_id ? `part:${g.part_id}` : norm(g.manual_material_name);
    const qty = Number(g._sum.quantity ?? 0);
    const delta = g.movement_type === "ISSUED" ? -qty : g.movement_type === "RECEIVED" || g.movement_type === "OPENING_STOCK" ? qty : 0;
    const units = stock.get(key) ?? new Map<string, { unit: string; quantity: number }>();
    const entry = units.get(norm(g.unit)) ?? { unit: g.unit, quantity: 0 };
    entry.quantity += delta;
    units.set(norm(g.unit), entry);
    stock.set(key, units);
  }

  const jobCards = await getMaterialFulfillmentForWorkOrders(db, [...new Set(active.flatMap((r) => (r.work_order_id ? [r.work_order_id] : [])))]);
  const stillNeeded = (workOrderId: string | null, item: { description: string; unit: string }) =>
    (jobCards.get(workOrderId ?? "") ?? []).find((f) => norm(f.description) === norm(item.description) && norm(f.unit) === norm(item.unit))?.remaining_qty ?? 0;

  await Promise.all(
    requests.map(async (r) => {
      const facts = r.parts_request_items.map<RequestItemFact>((i) => {
        const onHand = [...(stock.get(i.part_id ? `part:${i.part_id}` : norm(i.description))?.values() ?? [])].filter((u) => u.quantity > 1e-9);
        return {
          id: i.id, description: i.description, quantity: Number(i.quantity_requested), unit: i.unit ?? "", onHand,
          otherUnitOnly: onHand.length > 0 && !onHand.some((u) => norm(u.unit) === norm(i.unit)),
        };
      });
      const back = returned.get(r.id) ?? null;
      const matchesJobCard = back ? await isRequestCorrected(db, r.id, r.work_order_id) : false;
      const nothingReceived = r.parts_request_items.every((i) => Number(i.issued_quantity) === 0);
      result.set(r.id, {
        id: r.id,
        number: r.parts_request_number,
        status: r.status,
        version: r.updated_at.toISOString(),
        returned: back ? { reason: back.reason, byName: back.byId ? nameOf.get(back.byId) ?? null : null, at: back.at.toISOString() } : null,
        corrected: matchesJobCard && correctedSince.has(r.id),
        approvableAsIs: matchesJobCard && !correctedSince.has(r.id),
        items: facts,
        // A shortage request asks for less than the Job Card needs: stock on
        // hand covers it only when it covers everything still to be issued.
        coveredByStock:
          nothingReceived && facts.length > 0 &&
          facts.every((i) => i.otherUnitOnly || i.onHand.some((u) => norm(u.unit) === norm(i.unit) && u.quantity >= Math.max(i.quantity, stillNeeded(r.work_order_id, i)) - 1e-9)),
        needsApproval: !back && awaitsApproval(r),
      });
    })
  );
  return result;
}

/** Why the Manager may not return this request now, or null when they may. */
export async function getReturnBlockedReason(db: DbClient, requestId: string): Promise<string | null> {
  const request = await db.parts_requests.findUnique({
    where: { id: requestId },
    select: { id: true, work_order_id: true, created_at: true, status: true, parts_request_number: true },
  });
  if (!request) return "Materials Request not found.";
  return returnBlockedReason(request.parts_request_number, request.status, await getRequestActivity(db, request));
}

/**
 * What the open request allows on the Job Card's Inventory list. The Edit
 * Materials page shows it and the save checks it again under its locks.
 */
export async function getMaterialsLock(db: DbClient, workOrderId: string): Promise<(RequestLock & { requestId: string; lineIds: ReadonlySet<string> }) | null> {
  const active = await getActiveRequest(db, workOrderId);
  if (!active) return null;
  const [request, returned, lines] = await Promise.all([
    db.parts_requests.findUniqueOrThrow({
      where: { id: active.id },
      select: { created_at: true, parts_request_items: { select: { description: true, unit: true, part_id: true, inventory_material_key: true, quantity_requested: true, issued_quantity: true } } },
    }),
    getReturnedRequests(db, [active.id]),
    db.workOrderRequiredPart.findMany({
      where: { work_order_id: workOrderId, entry_type: "inventory" },
      select: { id: true, description: true, unit_of_measure: true, part_id: true, inventory_material_key: true },
    }),
  ]);
  const activity = await getRequestActivity(db, { id: active.id, work_order_id: workOrderId, created_at: request.created_at });
  const lock = materialsLockFor(active.status, returned.has(active.id), activity);
  const number = active.parts_request_number;
  const items = request.parts_request_items;
  const received = items
    .filter((i) => Number(i.issued_quantity) > 0)
    .map((i) => `${i.description}: ${Number(i.issued_quantity)} of ${Number(i.quantity_requested)} ${i.unit ?? ""}`.trim())
    .join(", ");
  return {
    requestId: active.id,
    number,
    lock,
    help: lock === "requested" ? requestedLinesHelp(number, activity, received) : askManagerToReturn(number, active.status),
    lineIds: new Set(
      lock === "requested"
        ? lines.filter((l) => items.some((i) => sameRequestMaterial(i, { ...l, unit: l.unit_of_measure }))).map((l) => l.id)
        : lock === "list" ? lines.map((l) => l.id) : []
    ),
  };
}

export async function getActiveRequestFacts(db: DbClient, workOrderId: string): Promise<RequestFacts | null> {
  const active = await getActiveRequest(db, workOrderId);
  return active ? (await getRequestFacts(db, [active.id])).get(active.id) ?? null : null;
}

export type ClosureReturnFact = { remarks: string | null; byName: string | null; at: string };

/** The Manager's return remarks while the Job Card was not submitted for closure again. */
export async function getOpenClosureReturn(db: DbClient, workOrderId: string, status: string): Promise<ClosureReturnFact | null> {
  if (status === "Closed" || status === "Closure Requested") return null;
  const latest = await db.approvals.findFirst({
    where: { work_order_id: workOrderId, status: { in: ["Closure Requested", "Closure Returned"] } },
    orderBy: { decided_at: "desc" },
    select: { status: true, comments: true, decided_at: true, decided_by: true },
  });
  if (latest?.status !== "Closure Returned") return null;
  const by = latest.decided_by ? await db.profiles.findUnique({ where: { id: latest.decided_by }, select: { full_name: true } }) : null;
  return { remarks: latest.comments, byName: by?.full_name ?? null, at: latest.decided_at.toISOString() };
}
