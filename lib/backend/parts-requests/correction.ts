import "server-only";

import { Prisma } from "@prisma/client";

import type { CurrentUserContext } from "@/lib/auth/context";
import { dedupeRecipients, notifyWorkflowEvent, resolveRecipientsSafely } from "@/lib/backend/notifications/safe-notifications";
import { ACTIVE_MATERIALS_REQUEST_STATUSES, getJobCardNumber, lockPartsRequestForUpdate, updatePartsRequestStatus } from "@/lib/backend/parts-requests/repository";
import { assertBackendPermission } from "@/lib/backend/security/guards";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { getActiveUserIdsByRoleSlugs, lockJobCardActivity } from "@/lib/backend/work-orders/repository";
import type { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors/app-error";
import {
  checkReturnReason,
  coversShortage,
  REQUEST_CHANGED_ACTION,
  REQUEST_CORRECTED_ACTION,
  REQUEST_RETURNED_ACTION,
  returnBlockedReason,
  sameRequestLines,
  shortRequestNumber,
  type ComparableLine,
  type RequestActivity,
} from "@/lib/parts-requests/request-correction";
import { CHANGED_JOB_CARD_REQUEST_REMARKS, isNewJobCardRequest } from "@/lib/parts-requests/approval-rule";
import { getPartsRequestVisibilityFilter } from "@/lib/parts-requests/visibility";
import { emitJobCardRealtimeEvent, emitMaterialsRequestRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import { isJobCardEditable } from "@/lib/work-orders/job-card-edit";
import { getMaterialFulfillmentForWorkOrder } from "@/lib/work-orders/material-fulfillment";
import { canTransition, transitionError } from "@/lib/workflows/status-rules";

// Return Request for Correction (rules: lib/parts-requests/request-correction.ts).
// Lock order everywhere: Job Card activity, then the request row. Nothing here
// creates, changes or removes a stock movement.

type DbClient = typeof prisma | BackendTransaction;

export type RequestReturn = { reason: string | null; byId: string | null; at: Date };

/** Requests that are sent back and not approved again yet: status Requested + a recorded return. */
export async function getReturnedRequests(db: DbClient, requestIds: string[]): Promise<Map<string, RequestReturn>> {
  if (requestIds.length === 0) return new Map();
  const [open, logs] = await Promise.all([
    db.parts_requests.findMany({ where: { id: { in: requestIds }, status: "Requested" }, select: { id: true } }),
    db.audit_logs.findMany({
      where: { entity_type: "parts_request", entity_id: { in: requestIds }, action: REQUEST_RETURNED_ACTION },
      orderBy: { created_at: "desc" },
      select: { entity_id: true, actor_id: true, created_at: true, metadata: true },
    }),
  ]);
  const requested = new Set(open.map((r) => r.id));
  const result = new Map<string, RequestReturn>();
  for (const log of logs) {
    if (!log.entity_id || !requested.has(log.entity_id) || result.has(log.entity_id)) continue;
    const reason = (log.metadata as { reason?: unknown } | null)?.reason;
    result.set(log.entity_id, { reason: typeof reason === "string" ? reason : null, byId: log.actor_id, at: log.created_at });
  }
  return result;
}

export async function getActiveRequest(db: DbClient, workOrderId: string) {
  return db.parts_requests.findFirst({
    where: { work_order_id: workOrderId, status: { in: [...ACTIVE_MATERIALS_REQUEST_STATUSES] } },
    orderBy: { created_at: "desc" },
    select: { id: true, parts_request_number: true, status: true },
  });
}

const RETURNED_STOCK_MESSAGE = (number: string | null) =>
  `Request ${shortRequestNumber(number)} was returned for correction. Materials can be issued or received after the Manager approves the corrected request.`;

/** No stock moves for a request that waits for correction or a new approval. Call under the Job Card (or request row) lock. */
export async function assertRequestNotReturned(db: DbClient, request: { id: string; parts_request_number: string | null }) {
  if ((await getReturnedRequests(db, [request.id])).has(request.id)) {
    throw new AppError(RETURNED_STOCK_MESSAGE(request.parts_request_number), { code: "WORKFLOW_ERROR" });
  }
}

export async function assertJobCardRequestNotReturned(tx: BackendTransaction, workOrderId: string) {
  const active = await getActiveRequest(tx, workOrderId);
  if (active) await assertRequestNotReturned(tx, active);
}

/** What already happened for a request. Its materials are matched on the Job Card by part or name, in any unit. */
export async function getRequestActivity(
  db: DbClient,
  request: { id: string; work_order_id: string | null; created_at: Date }
): Promise<RequestActivity> {
  const [items, purchase] = await Promise.all([
    db.parts_request_items.findMany({ where: { parts_request_id: request.id }, select: { part_id: true, description: true, issued_quantity: true } }),
    db.purchase_requests.findFirst({
      where: { parts_request_id: request.id, status: { notIn: ["Cancelled", "Rejected"] } },
      select: { purchase_request_number: true },
    }),
  ]);
  const sameMaterial: Prisma.offline_inventory_movementsWhereInput[] = items.map((i) =>
    i.part_id ? { part_id: i.part_id } : { manual_material_name: { equals: i.description, mode: "insensitive" as const } }
  );
  const movements = await db.offline_inventory_movements.count({
    where: {
      deleted_at: null,
      OR: [
        { parts_request_id: request.id },
        ...(request.work_order_id && sameMaterial.length
          ? [{ related_work_order_id: request.work_order_id, created_at: { gte: request.created_at }, OR: sameMaterial }]
          : []),
      ],
    },
  });
  return {
    received: items.reduce((n, i) => n + Number(i.issued_quantity), 0),
    movements,
    purchaseNumber: purchase ? purchase.purchase_request_number ?? "" : null,
  };
}

/** The Job Card's Inventory lines still to be issued, with what of it is not in stock now. */
async function remainingLines(db: DbClient, workOrderId: string) {
  const open = (await getMaterialFulfillmentForWorkOrder(db, workOrderId)).filter((f) => f.remaining_qty > 1e-9);
  if (open.length === 0) return [];
  const rows = await db.workOrderRequiredPart.findMany({
    where: { id: { in: open.map((f) => f.id) } },
    select: { id: true, inventory_material_key: true, ss_rec_code: true, estimated_unit_cost: true, notes: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return open.map((f) => {
    const r = byId.get(f.id);
    return {
      id: f.id,
      part_id: f.part_id,
      description: f.description,
      part_number: f.part_number,
      ss_rec_code: r?.ss_rec_code ?? null,
      quantity: round2(f.remaining_qty),
      shortage: round2(f.shortage_qty),
      unit: f.unit,
      inventory_material_key: r?.inventory_material_key ?? null,
      unit_price: r?.estimated_unit_cost != null ? Number(r.estimated_unit_cost) : null,
      remarks: r?.notes ?? null,
    };
  });
}

const round2 = (n: number) => Math.round(n * 100) / 100;

type JobCardLines = Awaited<ReturnType<typeof remainingLines>>;

/**
 * What a corrected request asks for. The request made with a New Job Card asks
 * for everything still to be issued. A later one asks for the shortage only;
 * when nothing is short (the material was in stock all along) it follows the
 * Job Card's lines, so the Manager can still approve it and it can be closed.
 */
function wantedLines(lines: JobCardLines, remarks: string | null): JobCardLines {
  const short = isNewJobCardRequest(remarks) ? [] : lines.filter((l) => l.shortage > 0);
  return short.length > 0 ? short.map((l) => ({ ...l, quantity: l.shortage })) : lines;
}

const remarksOf = async (db: DbClient, requestId: string) => (await db.parts_requests.findUnique({ where: { id: requestId }, select: { remarks: true } }))?.remarks ?? null;

async function requestLines(db: DbClient, requestId: string) {
  return db.parts_request_items.findMany({ where: { parts_request_id: requestId }, orderBy: [{ created_at: "asc" }, { id: "asc" }] });
}
const comparable = (i: { description: string; unit: string | null; quantity_requested: unknown }): ComparableLine => ({
  description: i.description,
  unit: i.unit,
  quantity: Number(i.quantity_requested),
});

/** The returned request now asks for what the Job Card still needs, so the Manager may approve it. */
export async function isRequestCorrected(db: DbClient, requestId: string, workOrderId: string | null): Promise<boolean> {
  if (!workOrderId) return false;
  const [lines, items, remarks] = await Promise.all([remainingLines(db, workOrderId), requestLines(db, requestId), remarksOf(db, requestId)]);
  if (lines.length === 0) return false;
  const asked = items.map(comparable);
  if (sameRequestLines(asked, lines)) return true;
  // Stock moves between the correction and the approval, so a later request is
  // right as long as it covers every shortage and asks for no more than is needed.
  return !isNewJobCardRequest(remarks) && coversShortage(asked, lines);
}

const snapshot = (i: Awaited<ReturnType<typeof requestLines>>[number]) => ({
  description: i.description,
  part_number: i.part_number,
  quantity: Number(i.quantity_requested),
  unit: i.unit,
  purchase_unit: i.purchase_unit,
  conversion_quantity: i.conversion_quantity !== null ? Number(i.conversion_quantity) : null,
});

export type ReturnRequestResult = { partsRequestId: string; partsRequestNumber: string | null; workOrderId: string | null; replayed: boolean };

/** Manager: send a mistaken request back to Data Entry. Same number, history kept, approval needed again. */
export async function returnRequestForCorrection(
  context: CurrentUserContext,
  input: { partsRequestId: string; reason: string }
): Promise<ReturnRequestResult> {
  assertBackendPermission(context, "parts_requests.approve");
  const reason = input.reason.trim();
  const problem = checkReturnReason(reason);
  if (problem) throw new AppError(problem, { code: "VALIDATION_ERROR" });

  const result = await withBackendTransaction(context.userId, async (tx) => {
    const found = await tx.parts_requests.findFirst({
      where: { AND: [{ id: input.partsRequestId }, getPartsRequestVisibilityFilter(context)] },
      select: { work_order_id: true, created_at: true },
    });
    if (!found) throw new AppError("Materials Request not found.", { code: "NOT_FOUND" });
    await lockJobCardActivity(tx, found.work_order_id);
    const request = await lockPartsRequestForUpdate(tx, input.partsRequestId);
    if (!request) throw new AppError("Materials Request not found.", { code: "NOT_FOUND" });
    const base = { partsRequestId: request.id, partsRequestNumber: request.parts_request_number, workOrderId: found.work_order_id, requestedBy: request.requested_by };

    // Second click / second tab: already returned, nothing more to do.
    if ((await getReturnedRequests(tx, [request.id])).has(request.id)) return { ...base, replayed: true, jobCardNumber: null };

    const jobCard = await tx.work_orders.findUnique({ where: { id: found.work_order_id }, select: { status: true, deleted_at: true } });
    if (!jobCard || jobCard.deleted_at) throw new AppError("The Job Card of this request was not found.", { code: "NOT_FOUND" });
    if (!isJobCardEditable(jobCard.status)) {
      throw new AppError("The Job Card is closed or waiting for closure approval, so its request cannot be returned now.", { code: "WORKFLOW_ERROR" });
    }

    // Checked again here, under the locks: nothing received, issued or purchased.
    const activity = await getRequestActivity(tx, { id: request.id, work_order_id: found.work_order_id, created_at: found.created_at });
    const blocked = returnBlockedReason(request.parts_request_number, request.status, activity);
    if (blocked) throw new AppError(blocked, { code: "WORKFLOW_ERROR" });
    if (!canTransition("parts_request", request.status, "Requested")) {
      throw new AppError(transitionError("parts_request", request.status, "Requested"), { code: "WORKFLOW_ERROR" });
    }

    const [items, before] = await Promise.all([
      requestLines(tx, request.id),
      tx.parts_requests.findUniqueOrThrow({ where: { id: request.id }, select: { approved_by: true, approval_comments: true } }),
    ]);
    // The approval itself stays in the approvals table; only "approved now" is cleared.
    await updatePartsRequestStatus(tx, request.id, "Requested", context.userId, { approved_by: null, approval_comments: null });
    await tx.audit_logs.create({
      data: {
        actor_id: context.userId,
        action: REQUEST_RETURNED_ACTION,
        entity_type: "parts_request",
        entity_id: request.id,
        summary: `Returned ${request.parts_request_number ?? "Materials Request"} for correction`,
        metadata: {
          reason,
          work_order_id: found.work_order_id,
          previous_status: request.status,
          previous_approved_by: before.approved_by,
          previous_approval_comments: before.approval_comments,
          items: items.map(snapshot),
        },
      },
    });
    return { ...base, replayed: false, jobCardNumber: await getJobCardNumber(tx, found.work_order_id) };
  });

  const { requestedBy, jobCardNumber, ...outcome } = result;
  if (outcome.replayed) return outcome;
  const creator = await resolveRecipientsSafely("partsRequest.return.recipients", () =>
    withBackendTransaction(context.userId, async (tx) => {
      const wo = outcome.workOrderId ? await tx.work_orders.findUnique({ where: { id: outcome.workOrderId }, select: { created_by: true } }) : null;
      return wo?.created_by ? [wo.created_by] : [];
    })
  );
  await Promise.all([
    notifyWorkflowEvent({
      eventKey: "material_request.returned",
      entityType: "parts_request",
      entityId: outcome.partsRequestId,
      actorId: context.userId,
      recipientUserIds: dedupeRecipients([requestedBy, ...creator], context.userId),
      category: "Parts Requests",
      priority: "high",
      title: "Materials Request returned for correction",
      message: `${outcome.partsRequestNumber ?? "A Materials Request"} for ${jobCardNumber ?? "a Job Card"} was returned by the Manager: ${reason}`,
      metadata: { job_card_number: jobCardNumber ?? "the Job Card", reason },
      actionUrl: `/maintenance/work-orders/${outcome.workOrderId}/edit?tab=materials`,
      actionLabel: "Correct Job Card",
    }),
    emitMaterialsRequestRealtimeEvent(REALTIME_EVENTS.MATERIAL_LEDGER_UPDATED, outcome.partsRequestId, context.userId),
    outcome.workOrderId ? emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_UPDATED, outcome.workOrderId, context.userId) : Promise.resolve(),
  ]);
  return outcome;
}

/** returned: corrected after the Manager's return; otherwise changed while waiting. */
export type SyncedRequest = { id: string; number: string | null; returned: boolean };

/** What Edit Job Card changed on the Inventory list (applyInventoryLineEdits). */
export type MaterialListChange = {
  /** Existing lines with a new quantity, and added lines. */
  touchedLineIds: string[];
  removed: Array<{ description: string; unit: string; part_id: string | null; materialKey: string | null }>;
};

/** A line the request should ask for; existing: the request item it replaces. */
type WantedItem = { line: JobCardLines[number]; existing: RequestLine | null };
type RequestLine = Awaited<ReturnType<typeof requestLines>>[number];
type Identity = { description: string; unit: string | null; part_id: string | null; inventory_material_key: string | null };

const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
export const sameRequestMaterial = (a: Identity, b: Identity) =>
  (a.part_id !== null && a.part_id === b.part_id) ||
  (a.inventory_material_key !== null && norm(a.inventory_material_key) === norm(b.inventory_material_key)) ||
  norm(a.description) === norm(b.description);

/**
 * The request item for a material: the same unit first, else the same material in another unit.
 * Items are matched by material, never by position: an item keeps its id only for the same
 * material, so a receiving screen opened earlier can never record a delivery on another one.
 */
function findItem(items: RequestLine[], material: Identity, taken: Set<string>): RequestLine | null {
  const same = items.filter((i) => !taken.has(i.id) && sameRequestMaterial(i, material));
  const item = same.find((i) => norm(i.unit) === norm(material.unit)) ?? same[0] ?? null;
  if (item) taken.add(item.id);
  return item;
}

/** Not approved yet: only the materials changed in this save are changed on the request. */
function pendingRequestItems(items: RequestLine[], open: JobCardLines, change: MaterialListChange, withNewJobCard: boolean): { wanted: WantedItem[]; drop: RequestLine[]; needsApproval: boolean } {
  const taken = new Set<string>();
  const touched = new Set(change.touchedLineIds);
  // Lines nobody changed keep their item exactly as it is.
  for (const line of open) if (!touched.has(line.id)) findItem(items, line, taken);
  const wanted: WantedItem[] = [];
  const drop: RequestLine[] = [];
  let needsApproval = false;
  for (const line of open.filter((l) => touched.has(l.id))) {
    const existing = findItem(items, line, taken);
    // The request made with the New Job Card asks for everything still to be
    // issued; anything added later is asked for only as far as stock is short.
    const quantity = withNewJobCard && existing ? line.quantity : line.shortage;
    if (quantity > 0) {
      wanted.push({ line: { ...line, quantity }, existing });
      if (line.shortage > 0 && (!existing || quantity > Number(existing.quantity_requested) + 1e-9)) needsApproval = true;
    } else if (existing) drop.push(existing);
  }
  // Removed lines, and changed lines that are now fully issued.
  for (const r of change.removed) {
    const item = findItem(items, { ...r, inventory_material_key: r.materialKey }, taken);
    if (item) drop.push(item);
  }
  // Everything the request asked for is gone or on hand: it follows what the
  // Job Card still needs, so it is completed when that is issued.
  if (drop.length > 0 && drop.length === items.length && wanted.length === 0) for (const line of open) wanted.push({ line, existing: null });
  return { wanted, drop, needsApproval };
}

/**
 * After Edit Job Card saved the materials, in the same transaction (Job Card and
 * request row already locked): the open request follows the Job Card.
 *   * returned for correction: asks for what the Job Card still needs;
 *   * not approved yet: the changed materials only, and it stays waiting. More
 *     material on the request made with the New Job Card turns it into a later
 *     request, which needs the Manager's approval (approval-rule.ts).
 * An approved, received or purchased request is never changed here. The items
 * before and after are kept in the audit row. Returns the request when it
 * changed and the Manager has to approve it.
 */
export async function syncRequestWithJobCardInTx(
  tx: BackendTransaction,
  context: CurrentUserContext,
  workOrderId: string,
  change: MaterialListChange | null
): Promise<SyncedRequest | null> {
  const active = await getActiveRequest(tx, workOrderId);
  if (!active || active.status !== "Requested") return null;
  const returned = (await getReturnedRequests(tx, [active.id])).has(active.id);
  if (!returned && !change) return null;
  const [open, items, remarks, jobCard] = await Promise.all([
    remainingLines(tx, workOrderId),
    requestLines(tx, active.id),
    remarksOf(tx, active.id),
    tx.work_orders.findUniqueOrThrow({ where: { id: workOrderId }, select: { status: true } }),
  ]);
  const withNewJobCard = isNewJobCardRequest(remarks);

  let wanted: WantedItem[];
  let drop: RequestLine[];
  let becomesLaterRequest = false;
  if (returned) {
    const lines = wantedLines(open, remarks);
    // Nothing to ask for: the request is left as it was; the Job Card says what is still open.
    if (lines.length === 0) return null;
    // The list was corrected and the request already asks for that: recorded, so the Manager is asked.
    if (sameRequestLines(items.map(comparable), lines) && !change) return null;
    const taken = new Set<string>();
    wanted = lines.map((line) => ({ line, existing: findItem(items, line, taken) }));
    drop = items.filter((i) => !taken.has(i.id));
  } else {
    const pending = pendingRequestItems(items, open, change!, withNewJobCard);
    ({ wanted, drop } = pending);
    // A Job Card still under review is approved together with its request.
    becomesLaterRequest = withNewJobCard && pending.needsApproval && !["Created", "Under Review"].includes(jobCard.status);
  }
  const differs = (w: WantedItem) => !w.existing || !sameRequestLines([comparable(w.existing)], [w.line]);
  const write = returned ? wanted : wanted.filter(differs);
  if (write.length === 0 && drop.length === 0 && !returned) return null;

  if (drop.length) await tx.parts_request_items.deleteMany({ where: { id: { in: drop.map((i) => i.id) } } });
  for (const { line, existing } of write) {
    // Only the quantity changed: the item keeps its own price and unit setup.
    if (!returned && existing && norm(existing.unit) === norm(line.unit)) {
      await tx.parts_request_items.update({ where: { id: existing.id }, data: { quantity_requested: line.quantity } });
      continue;
    }
    const data = {
      part_id: line.part_id,
      description: line.description,
      part_number: line.part_number,
      ss_rec_code: line.ss_rec_code,
      quantity_requested: line.quantity,
      unit: line.unit,
      inventory_material_key: line.inventory_material_key,
      unit_price: line.unit_price,
      remarks: line.remarks,
      // The Job Card counts in the Stock Unit: no purchase unit, no conversion.
      purchase_unit: null,
      conversion_quantity: null,
      entered_unit_price: null,
      price_basis: null,
    };
    if (existing) await tx.parts_request_items.update({ where: { id: existing.id }, data });
    else await tx.parts_request_items.create({ data: { parts_request_id: active.id, ...data } });
  }
  const after = await requestLines(tx, active.id);
  const total = after.reduce((sum, i) => sum + Number(i.quantity_requested) * Number(i.unit_price ?? 0), 0);
  // The row's updated_at is the version the Manager approves (approvePartsRequest).
  await tx.parts_requests.update({
    where: { id: active.id },
    data: { total_price: Math.round(total * 1000) / 1000, updated_by: context.userId, ...(becomesLaterRequest ? { remarks: CHANGED_JOB_CARD_REQUEST_REMARKS } : {}) },
  });
  await tx.audit_logs.create({
    data: {
      actor_id: context.userId,
      action: returned ? REQUEST_CORRECTED_ACTION : REQUEST_CHANGED_ACTION,
      entity_type: "parts_request",
      entity_id: active.id,
      summary: `${returned ? "Corrected" : "Changed"} ${active.parts_request_number ?? "Materials Request"} from the Job Card`,
      metadata: {
        work_order_id: workOrderId,
        before: items.map(snapshot),
        after: after.map(snapshot),
        ...(becomesLaterRequest ? { needs_approval: true } : {}),
      },
    },
  });
  const needsApproval = returned || becomesLaterRequest || !withNewJobCard;
  return needsApproval ? { id: active.id, number: active.parts_request_number, returned } : null;
}

/** Returned requests that Data Entry corrected after the last return. */
export async function getCorrectedSinceReturn(db: DbClient, returned: Map<string, RequestReturn>): Promise<Set<string>> {
  if (returned.size === 0) return new Set();
  const logs = await db.audit_logs.findMany({
    where: { entity_type: "parts_request", entity_id: { in: [...returned.keys()] }, action: REQUEST_CORRECTED_ACTION },
    select: { entity_id: true, created_at: true },
  });
  return new Set(logs.flatMap((l) => (l.entity_id && l.created_at > returned.get(l.entity_id)!.at ? [l.entity_id] : [])));
}

/** A request the Job Card changed after it was made: approving it needs the version the approver has seen. */
export async function requestChangedFromJobCard(db: DbClient, requestId: string): Promise<boolean> {
  return (await db.audit_logs.count({ where: { entity_type: "parts_request", entity_id: requestId, action: { in: [REQUEST_CHANGED_ACTION, REQUEST_CORRECTED_ACTION] } } })) > 0;
}

/** Refuses an approval of quantities the approver has not seen. Call under the request row lock. */
export async function assertApprovalVersion(db: DbClient, requestId: string, expectedVersion: string | undefined, returned: boolean) {
  const { updated_at, parts_request_number } = await db.parts_requests.findUniqueOrThrow({ where: { id: requestId }, select: { updated_at: true, parts_request_number: true } });
  const seen = expectedVersion === updated_at.toISOString();
  if (seen || (!returned && !expectedVersion && !(await requestChangedFromJobCard(db, requestId)))) return;
  throw new AppError(`Request ${shortRequestNumber(parts_request_number)} was ${returned ? "corrected" : "changed"}. Open it, check the latest materials, then approve it.`, { code: "CONFLICT" });
}

export async function notifyRequestCorrected(context: CurrentUserContext, request: SyncedRequest, workOrderId: string, jobCardNumber: string | null) {
  const managers = await resolveRecipientsSafely("partsRequest.corrected.recipients", () =>
    withBackendTransaction(context.userId, (tx) => getActiveUserIdsByRoleSlugs(tx, ["maintenance_manager"]))
  );
  await Promise.all([
    notifyWorkflowEvent({
      eventKey: "material_request.corrected",
      entityType: "parts_request",
      entityId: request.id,
      actorId: context.userId,
      recipientUserIds: dedupeRecipients(managers, context.userId),
      category: "Parts Requests",
      priority: "high",
      title: request.returned ? "Corrected request needs your approval" : "Changed request needs your approval",
      message: `${request.number ?? "A Materials Request"} for ${jobCardNumber ?? "a Job Card"} ${request.returned ? "was corrected. Please check it and approve it again." : "was changed on the Job Card. Please check the latest quantities before you approve it."}`,
      metadata: { job_card_number: jobCardNumber ?? "the Job Card" },
      actionUrl: `/store/parts-requests/${request.id}`,
      actionLabel: "Check Request",
    }),
    emitMaterialsRequestRealtimeEvent(REALTIME_EVENTS.MATERIAL_LEDGER_UPDATED, request.id, context.userId),
    emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_UPDATED, workOrderId, context.userId),
  ]);
}
