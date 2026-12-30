import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { writeAuditLog } from "@/lib/audit/log";
import { dedupeRecipients, notifyWorkflowEvent } from "@/lib/backend/notifications/safe-notifications";
import { assertActiveUser, assertBackendPermission } from "@/lib/backend/security/guards";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { withBackendTransaction } from "@/lib/backend/shared/transaction";
import {
  assertNoActiveDuplicateMaterialsRequest,
  findPartsRequestForWorkflow,
  findWorkOrderForPartsRequest,
  getActiveMaterialsRequestForJobCard,
  getJobCardNumber,
  lockPartsRequestForUpdate,
  updatePartsRequestStatus
} from "@/lib/backend/parts-requests/repository";
import { assertApprovalVersion, assertRequestNotReturned, getReturnedRequests, isRequestCorrected } from "@/lib/backend/parts-requests/correction";
import { applyReviewedQuantities, assertQuantitiesReviewed, getReviewLines } from "@/lib/backend/parts-requests/quantity-review";
import { alreadyInStock, coveredByStock } from "@/lib/parts-requests/quantity-review";
import { RECEIVE_ITEM_SELECT, resolveReceiveTargets } from "@/lib/backend/parts-requests/receive-target";
import { finalJobCardMessage, getActiveUserIdsByRoleSlugs, lockJobCardActivity, lockJobCardForStock } from "@/lib/backend/work-orders/repository";
import { supersedeRequirementConfirmation } from "@/lib/backend/work-orders/closure-requirements";
import type {
  ApprovePartsRequestInput,
  CreatePartsRequestInput,
  EditMaterialsRequestInput,
  IssueMaterialsInput,
  RejectPartsRequestInput
} from "@/lib/backend/parts-requests/validators";
import { hasPriceRightNow, PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import { AppError } from "@/lib/errors/app-error";
import { asksForFullQuantity, awaitsApproval } from "@/lib/parts-requests/approval-rule";
import { shortRequestNumber } from "@/lib/parts-requests/request-correction";
import { canReceiveIssueMaterials } from "@/lib/parts-requests/visibility";
import { canTransition, transitionError } from "@/lib/workflows/status-rules";
import { emitMaterialsRequestRealtimeEvent, emitJobCardRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import { anyMaterialsIncomplete, getMaterialFulfillmentForWorkOrder } from "@/lib/work-orders/material-fulfillment";
import { savedStockLineTotal } from "@/lib/materials/request-pricing";
import { isJobCardEditable, isJobCardFinal } from "@/lib/work-orders/job-card-edit";
import { CLOSURE_REQUESTED_STATUS } from "@/lib/work-orders/simplified-status-display";

type PartsRequestResult = {
  partsRequestId: string;
  partsRequestNumber: string | null;
  status: string;
  workOrderId: string | null;
  requestedBy: string | null;
};

// Simplified Workflow Correction Unit: this now backs the "Receive Materials"
// action (movement_type RECEIVED, not ISSUED — see issueMaterials below), and
// the shared canReceiveIssueMaterials() role check (Data Entry, Manager,
// Super Admin, or legacy store.issue/parts_requests.issue holders) is the
// single source of truth so this backend guard and the UI never drift apart.
function assertCanIssueMaterials(context: CurrentUserContext) {
  assertActiveUser(context);
  if (canReceiveIssueMaterials(context)) return;
  throw new AppError("You do not have permission to receive materials.", { code: "FORBIDDEN" });
}

function assertCanCreatePartsRequest(context: CurrentUserContext) {
  assertActiveUser(context);
  if (context.role?.slug === "super_admin") return;
  if (context.permissions.includes("parts_requests.create")) return;
  if (context.permissions.includes("work_orders.manage")) return;
  throw new AppError("You do not have permission to create parts requests.", { code: "FORBIDDEN" });
}

// This text marks requests from before the shortage rule (approval-rule.ts), so
// it cannot be typed on any other request.
function assertNotReservedRemarks(remarks: string | null | undefined) {
  if (asksForFullQuantity(remarks)) throw new AppError("Please write different remarks on this request.", { code: "VALIDATION_ERROR" });
}

export async function createPartsRequest(
  context: CurrentUserContext,
  input: CreatePartsRequestInput,
  submissionId?: string
): Promise<PartsRequestResult> {
  assertCanCreatePartsRequest(context);
  assertNotReservedRemarks(input.remarks);

  const inner = await withBackendTransaction(context.userId, async (tx) => {
    const workOrder = await findWorkOrderForPartsRequest(tx, input.workOrderId, context);
    if (!workOrder) {
      throw new AppError("Work order not found.", { code: "NOT_FOUND" });
    }
    // The Job Card activity lock serializes creation for this parent.
    // Replay before the active-request guard, without side effects.
    if (submissionId) {
      const prior = await tx.parts_requests.findUnique({ where: { client_submission_id: submissionId } });
      if (prior) {
        if (prior.created_by !== context.userId || prior.work_order_id !== input.workOrderId) {
          throw new AppError("This submission is not available.", { code: "FORBIDDEN" });
        }
        return {
          replay: true, partsRequestId: prior.id, partsRequestNumber: prior.parts_request_number,
          status: prior.status, workOrderId: prior.work_order_id, requestedBy: prior.requested_by,
          jobCardNumber: workOrder.work_order_number, recipients: [],
        };
      }
    }
    if (isJobCardFinal(workOrder.status)) throw new AppError(finalJobCardMessage(workOrder.work_order_number, workOrder.status), { code: "WORKFLOW_ERROR" });
    if (workOrder.status === CLOSURE_REQUESTED_STATUS) {
      throw new AppError("This Job Card is waiting for closure approval. Ask the Manager to return it for correction before requesting materials.", { code: "WORKFLOW_ERROR" });
    }
    await assertNoActiveDuplicateMaterialsRequest(tx, input.workOrderId);
    // A price typed on a Job Card's Materials Request is a Job Card price.
    if (input.items.some((item) => item.entered_unit_price != null) && !(await hasPriceRightNow(tx, context, "job_card"))) {
      throw new PricePermissionChangedError();
    }

    // Job Card Materials Request UX and Existing Inventory Selection Fix,
    // Task 8 — an unpriced line (unit_price null) contributes 0 to this
    // request-level total, same as the main Inventory Control/Add Material
    // "unknown cost treated as 0 for totals, shown as — in the UI" pattern.
    //
    // Purchase-first price basis: a priced row's total is taken from the
    // price as typed (per purchase unit -> purchase qty × price; per stock
    // unit -> stock qty × price), so it is exact even when unit_price (per
    // stock unit) had to be rounded, e.g. 10.000 KWD per BOX of 9 PCS.
    const total = input.items.reduce((sum, item) => sum + savedStockLineTotal(item), 0);

    const request = await tx.parts_requests.create({
      data: {
        client_submission_id: submissionId,
        work_order_id: input.workOrderId,
        asset_id: workOrder.asset_id,
        department_id: workOrder.requested_by_department_id,
        serial_number: workOrder.serial_number,
        requested_by: context.userId,
        prepared_by: context.userId,
        remarks: input.remarks,
        status: "Requested",
        total_price: total,
        created_by: context.userId,
        updated_by: context.userId
      },
      select: { id: true, parts_request_number: true, status: true, work_order_id: true }
    });
    // The Job Card now has materials: a "No Materials Required" confirmation
    // (if any) is superseded, never deleted.
    await supersedeRequirementConfirmation(tx, input.workOrderId, "materials", context.userId, "Materials Request created");

    if (input.items.length > 0) {
      await tx.parts_request_items.createMany({
        data: input.items.map((item) => ({
          parts_request_id: request.id,
          part_id: item.part_id,
          description: item.description,
          part_number: item.part_number,
          ss_rec_code: item.ss_rec_code,
          quantity_requested: item.quantity_requested,
          unit_price: item.unit_price,
          remarks: item.remarks,
          unit: item.unit,
          inventory_material_key: item.inventory_material_key,
          purchase_unit: item.purchase_unit,
          conversion_quantity: item.conversion_quantity,
          entered_unit_price: item.entered_unit_price,
          price_basis: item.price_basis
        }))
      });
    }

    // Simplified Job Card Approval Workflow Unit Task 11: Manager only (if
    // not the creator) — Store has left the active workflow, Engineer is no
    // longer a surfaced reviewer.
    const recipients = dedupeRecipients(
      await getActiveUserIdsByRoleSlugs(tx, ["maintenance_manager"]),
      context.userId
    );

    return {
      replay: false,
      partsRequestId: request.id,
      partsRequestNumber: request.parts_request_number,
      status: request.status,
      workOrderId: request.work_order_id,
      requestedBy: context.userId,
      jobCardNumber: workOrder.work_order_number,
      recipients
    };
  });

  const { recipients, jobCardNumber, replay, ...result } = inner;
  if (replay) return result;

  await Promise.all([
    notifyWorkflowEvent({
      eventKey: "material_request.created",
      entityType: "parts_request",
      entityId: result.partsRequestId,
      actorId: context.userId,
      recipientUserIds: recipients,
      metadata: { job_card_number: jobCardNumber ?? "the Job Card", parts_request_number: result.partsRequestNumber }
    }),
    writeAuditLog({
      actorId: context.userId,
      action: "parts_request.create",
      entityType: "parts_request",
      entityId: result.partsRequestId,
      summary: `Created parts request ${result.partsRequestNumber ?? result.partsRequestId}`
    }),
    emitMaterialsRequestRealtimeEvent(REALTIME_EVENTS.MATERIALS_REQUEST_CREATED, result.partsRequestId, context.userId)
  ]);

  return result;
}

// Renamed conceptually to approveMaterialsRequest (Unit 5) — export name kept
// as approvePartsRequest since app/actions/phase4.ts already calls it under
// this name and no rename was required for the fix itself: Requested -> Approved
// (was the now-invalid "Waiting for Store").
export async function approvePartsRequest(
  context: CurrentUserContext,
  input: ApprovePartsRequestInput
): Promise<PartsRequestResult> {
  assertBackendPermission(context, "parts_requests.approve");

  const inner = await withBackendTransaction(context.userId, async (tx) => {
    // Job Card, then the request row: an approval never crosses a return, a
    // correction from Edit Job Card or a receipt of the same request.
    const target = await findPartsRequestForWorkflow(tx, input.partsRequestId);
    if (target?.work_order_id) await lockJobCardActivity(tx, target.work_order_id);
    const existing = target ? await lockPartsRequestForUpdate(tx, input.partsRequestId) : null;
    if (!existing) {
      throw new AppError("Parts request not found.", { code: "NOT_FOUND" });
    }
    // Checked under the Job Card lock, so a closure and an approval never cross.
    const card = existing.work_order_id ? await tx.work_orders.findUnique({ where: { id: existing.work_order_id }, select: { work_order_number: true, status: true, deleted_at: true } }) : null;
    if (card && (card.deleted_at || isJobCardFinal(card.status))) {
      throw new AppError(card.deleted_at ? "The Job Card of this request was deleted. The request was not approved." : `Job Card ${card.work_order_number ?? ""} is ${card.status.toLowerCase()}. The request was not approved. Reject it if it is no longer needed.`, { code: "WORKFLOW_ERROR" });
    }
    // Unified Manager Job Card + Materials Approval Flow Fix Task 8/9: a
    // friendly, explicit error instead of a silent re-notify/re-audit —
    // canTransition's same-status shortcut would otherwise let this through
    // as a harmless-looking no-op re-approval (double click, two tabs, or
    // approveJobCardAndMaterials racing a direct Materials Request approval).
    const row = await tx.parts_requests.findUniqueOrThrow({ where: { id: existing.id }, select: { approved_by: true } });
    const pending = awaitsApproval({ status: existing.status, approved_by: row.approved_by });
    if (!pending && input.quantities) {
      if (!REVIEWABLE_REQUEST_STATUSES.includes(existing.status)) {
        throw new AppError("This Materials Request is completed. Its quantities can no longer change.", { code: "WORKFLOW_ERROR" });
      }
    } else if (existing.status === "Approved") {
      throw new AppError("This Materials Request is already approved.", { code: "WORKFLOW_ERROR" });
    } else if (!(pending && existing.status === "Partially Issued") && !canTransition("parts_request", existing.status, "Approved")) {
      throw new AppError(
        transitionError("parts_request", existing.status, "Approved"),
        { code: "WORKFLOW_ERROR" }
      );
    }
    // Returned for correction: approve only the corrected items, and only the
    // version this approver has seen.
    const returned = (await getReturnedRequests(tx, [existing.id])).has(existing.id);
    if (returned && !(await isRequestCorrected(tx, existing.id, existing.work_order_id))) {
      throw new AppError("This request is not corrected yet. Data Entry must first add the materials to the Job Card.", { code: "WORKFLOW_ERROR" });
    }
    // Data Entry can change a waiting request with its Job Card: only the
    // quantities this approver has seen are approved.
    await assertApprovalVersion(tx, existing.id, input.expectedVersion, returned, returned || input.quantities !== undefined);

    // The Manager's own check of what still has to arrive, before the next receipt.
    let quantityChanged = false;
    if (input.quantities) {
      const jobCard = existing.work_order_id ? await tx.work_orders.findUnique({ where: { id: existing.work_order_id }, select: { status: true, deleted_at: true } }) : null;
      if (jobCard && (jobCard.deleted_at || !isJobCardEditable(jobCard.status))) {
        throw new AppError("The Job Card is closed or waiting for closure approval, so its request cannot change now.", { code: "WORKFLOW_ERROR" });
      }
      quantityChanged = await applyReviewedQuantities(tx, context, existing, input.quantities, input.comments ?? "", returned);
      if (!pending && !quantityChanged) throw new AppError("The quantities are the same as before. Nothing was changed.", { code: "VALIDATION_ERROR" });
    } else if (!returned) {
      await assertQuantitiesReviewed(tx, existing);
    }
    if (!pending) {
      const { requested_by } = existing;
      return {
        partsRequestId: existing.id,
        partsRequestNumber: existing.parts_request_number,
        status: existing.status,
        workOrderId: existing.work_order_id,
        requestedBy: requested_by,
        recipients: dedupeRecipients([requested_by], context.userId),
        jobCardNumber: await getJobCardNumber(tx, existing.work_order_id),
        approvedNow: false
      };
    }

    const updated = await updatePartsRequestStatus(
      tx,
      input.partsRequestId,
      // Partly received before it was approved: it stays partly received.
      existing.status === "Partially Issued" ? existing.status : "Approved",
      context.userId,
      { approved_by: context.userId, approval_comments: input.comments ?? null }
    );

    await tx.approvals.create({
      data: {
        parts_request_id: input.partsRequestId,
        approval_type: "Parts Request",
        status: "Approved",
        decided_by: context.userId,
        comments: input.comments ?? null
      }
    });

    // Simplified Job Card Approval Workflow Unit Task 11: creator only —
    // Store has left the active workflow and Engineer is no longer a
    // surfaced reviewer.
    const recipients = dedupeRecipients([updated.requested_by], context.userId);
    const jobCardNumber = await getJobCardNumber(tx, existing.work_order_id);

    return {
      partsRequestId: updated.id,
      partsRequestNumber: updated.parts_request_number,
      status: updated.status,
      workOrderId: existing.work_order_id,
      requestedBy: updated.requested_by,
      recipients,
      jobCardNumber,
      approvedNow: true
    };
  });

  const { recipients, jobCardNumber, approvedNow, ...result } = inner;

  if (!approvedNow) {
    // Already approved: only the quantity changed (audited in the transaction).
    await Promise.all([
      notifyWorkflowEvent({
        eventKey: "material_request.approved",
        entityType: "parts_request",
        entityId: result.partsRequestId,
        actorId: context.userId,
        recipientUserIds: recipients,
        title: "Requested quantity changed",
        message: `The Manager changed the quantity still to receive on ${result.partsRequestNumber ?? "a Materials Request"} for ${jobCardNumber ?? "a Job Card"}.`,
        metadata: { request_number: result.partsRequestNumber ?? "Materials Request", job_card_number: jobCardNumber ?? "the Job Card" }
      }),
      emitMaterialsRequestRealtimeEvent(REALTIME_EVENTS.MATERIALS_REQUEST_UPDATED, result.partsRequestId, context.userId),
      result.workOrderId ? emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_UPDATED, result.workOrderId, context.userId) : Promise.resolve()
    ]);
    return result;
  }

  await Promise.all([
    notifyWorkflowEvent({
      eventKey: "material_request.approved",
      entityType: "parts_request",
      entityId: result.partsRequestId,
      actorId: context.userId,
      recipientUserIds: recipients,
      metadata: {
        request_number: result.partsRequestNumber ?? "Materials Request",
        job_card_number: jobCardNumber ?? "the Job Card"
      }
    }),
    writeAuditLog({
      actorId: context.userId,
      action: "parts_request.approve",
      entityType: "parts_request",
      entityId: result.partsRequestId,
      summary: `Approved ${result.partsRequestNumber ?? result.partsRequestId}`
    }),
    emitMaterialsRequestRealtimeEvent(REALTIME_EVENTS.MATERIALS_REQUEST_APPROVED, result.partsRequestId, context.userId),
    // Task 6: Store's "Send Materials" page and the Job Card list both refresh
    // on job_card.approved — a Materials Request reaching Approved is exactly
    // the "ready for Store to act" signal those pages watch for.
    result.workOrderId ? emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_APPROVED, result.workOrderId, context.userId) : Promise.resolve()
  ]);

  return result;
}

// Disabled (Unit 5) — "Rejected" no longer exists in the simplified Materials
// Request status model. Correction is handled by editing the request while it
// remains Requested/Approved (see editMaterialsRequest) with an audit note,
// not by rejecting it. Kept as a named export so any existing caller gets a
// clear, safe error instead of a broken/removed-function build failure.
export async function rejectPartsRequest(
  _context: CurrentUserContext,
  _input: RejectPartsRequestInput
): Promise<PartsRequestResult> {
  throw new AppError("This action is no longer used in the simplified workflow.", { code: "WORKFLOW_ERROR" });
}

// ── Unit 5: Materials Request edit, Job Card status sync, and the Offline ──
// ── Inventory Control-backed issue engine.                                ──

const EDITABLE_MATERIALS_REQUEST_STATUSES = ["Requested", "Approved"];

function assertCanEditMaterialsRequest(context: CurrentUserContext) {
  assertActiveUser(context);
  if (context.role?.slug === "super_admin") return;
  if (context.permissions.includes("parts_requests.edit")) return;
  throw new AppError("You do not have permission to edit materials requests.", { code: "FORBIDDEN" });
}

/**
 * Edits a Materials Request's remarks and/or item quantities/pricing while it
 * is still Requested or Approved — not once any issuing has started
 * (Partially Issued/Waiting Stock/Issued), which would require reconciling
 * already-issued quantities and is out of scope for this unit.
 */
export async function editMaterialsRequest(context: CurrentUserContext, input: EditMaterialsRequestInput) {
  assertCanEditMaterialsRequest(context);
  assertNotReservedRemarks(input.remarks);

  const result = await withBackendTransaction(context.userId, async (tx) => {
    const existing = await findPartsRequestForWorkflow(tx, input.partsRequestId);
    if (!existing) throw new AppError("Materials request not found.", { code: "NOT_FOUND" });
    if (!EDITABLE_MATERIALS_REQUEST_STATUSES.includes(existing.status)) {
      throw new AppError(
        `Materials request can only be edited while Requested or Approved. Current status: "${existing.status}".`,
        { code: "WORKFLOW_ERROR" }
      );
    }

    if (input.remarks !== undefined) {
      await tx.parts_requests.update({
        where: { id: input.partsRequestId },
        data: { remarks: input.remarks, updated_by: context.userId }
      });
    }

    if (existing.work_order_id && input.items?.some((item) => item.unit_price !== undefined) && !(await hasPriceRightNow(tx, context, "job_card"))) {
      throw new PricePermissionChangedError();
    }

    if (input.items?.length) {
      const itemIds = input.items.map((item) => item.itemId);
      const rows = await tx.parts_request_items.findMany({
        where: { id: { in: itemIds } },
        select: { id: true, parts_request_id: true }
      });
      const requestIdByItemId = new Map(rows.map((row) => [row.id, row.parts_request_id]));

      for (const item of input.items) {
        const { itemId, ...fields } = item;
        const data: Record<string, unknown> = {};
        if (fields.description !== undefined) data.description = fields.description;
        if (fields.quantity_requested !== undefined) data.quantity_requested = fields.quantity_requested;
        if (fields.unit_price !== undefined) data.unit_price = fields.unit_price;
        if (fields.remarks !== undefined) data.remarks = fields.remarks;
        if (Object.keys(data).length === 0) continue;

        if (requestIdByItemId.get(itemId) !== input.partsRequestId) {
          throw new AppError("Materials request item not found on this request.", { code: "NOT_FOUND" });
        }
        await tx.parts_request_items.update({ where: { id: itemId }, data });
      }
    }

    return {
      partsRequestId: existing.id,
      partsRequestNumber: existing.parts_request_number,
      status: existing.status,
      workOrderId: existing.work_order_id
    };
  });

  await writeAuditLog({
    actorId: context.userId,
    action: "parts_request.edit",
    entityType: "parts_request",
    entityId: result.partsRequestId,
    summary: `Edited ${result.partsRequestNumber ?? result.partsRequestId}`
  });

  return result;
}

/**
 * Re-derives the Job Card's status from its linked Materials Requests and
 * applies it only if the transition is valid (canTransition) and the Job Card
 * isn't already Closed. Silent no-op (not an error) if the Job Card has moved
 * past the materials stage (e.g. already Assigned/In Progress) — syncing
 * backward would be invalid and isn't a user-facing mistake to report.
 *
 * Priority when multiple linked requests disagree: Partially Issued (most
 * informative "in progress" signal) beats Waiting-Stock-with-nothing-issued,
 * which beats "all Issued". This ordering isn't explicitly specified — it's
 * the most sensible tie-break given a Job Card has only one status field.
 */
async function syncJobCardMaterialStatusInTx(tx: BackendTransaction, context: CurrentUserContext, workOrderId: string) {
  const wo = await tx.work_orders.findUnique({ where: { id: workOrderId }, select: { status: true } });
  if (!wo || wo.status === "Closed") return;

  const requests = await tx.parts_requests.findMany({
    where: { work_order_id: workOrderId },
    select: { status: true }
  });
  if (requests.length === 0) return; // no materials required — leave the Job Card alone

  const anyPartiallyIssued = requests.some((r) => r.status === "Partially Issued");
  const anyIssuedProgress = requests.some((r) => r.status === "Partially Issued" || r.status === "Issued");
  const anyWaitingStock = requests.some((r) => r.status === "Waiting Stock");
  const allIssued = requests.every((r) => r.status === "Issued");

  let target: string | null = null;
  if (anyPartiallyIssued) target = "Partially Issued";
  else if (anyWaitingStock && !anyIssuedProgress) target = "Waiting Materials";
  else if (allIssued) target = "Materials Issued";

  if (!target || target === wo.status) return;
  if (!canTransition("work_order", wo.status, target)) return;

  await tx.work_orders.update({ where: { id: workOrderId }, data: { status: target, updated_by: context.userId } });
}

/** Public, transaction-wrapped entry point for syncJobCardMaterialStatusInTx. */
export async function syncJobCardMaterialStatus(context: CurrentUserContext, workOrderId: string) {
  return withBackendTransaction(context.userId, (tx) => syncJobCardMaterialStatusInTx(tx, context, workOrderId));
}

/**
 * Material Fulfillment Status and Inventory Reservation Clarity Fix Unit
 * 10F.3, Task 5. Offline Inventory Control's own Issue Material action
 * (issueOfflineMaterialAction, app/actions/offline-inventory.ts) deducts
 * stock and links the movement to a Job Card via related_work_order_id, but
 * it never touches parts_requests — it has no parts_request_id to update.
 * When a Job Card's Required Materials were already sitting in Offline
 * Inventory (no formal Receive needed), that direct Issue is the ONLY thing
 * that ever satisfies the Job Card's materials — so the auto-created linked
 * Materials Request would otherwise stay at Requested/Approved/Waiting
 * Stock/Partially Issued forever, even once
 * getMaterialFulfillmentForWorkOrder shows every required-parts row fully
 * issued. That stale status is what made the Materials/Next-Action/Closure
 * UI keep saying "pending"/"Receive Materials" for a Job Card that had
 * nothing left to receive or issue.
 *
 * Reuses getMaterialFulfillmentForWorkOrder/anyMaterialsIncomplete (no
 * duplicate calculation) and getActiveMaterialsRequestForJobCard/
 * lockPartsRequestForUpdate/updatePartsRequestStatus/canTransition (no
 * duplicate write logic) — the exact same helpers issueMaterials() above
 * already uses for the Receive flow. "Requested"/"Approved"/"Waiting
 * Stock"/"Partially Issued" -> "Issued" is a legal direct transition from
 * every one of those (lib/workflows/status-rules.ts), so this never needs
 * to weaken/bypass canTransition. Does NOT touch parts_request_items —
 * issued_quantity there specifically records what was formally received via
 * the Receive Materials flow, and fabricating that history when the
 * shortfall was actually covered by pre-existing stock would misrepresent
 * what really happened. Silent no-op (not an error) if there's no linked
 * request, it's already Issued, the Job Card has no Required Materials
 * rows, or materials aren't fully issued yet — this is a best-effort
 * consistency fix-up, not a workflow step of its own, so it must never fail
 * the caller's real action (Issue Material) if it can't apply.
 *
 * Future improvement (Task 8, not implemented this unit): available_now in
 * getMaterialFulfillmentForWorkOrder is a Job-Card-independent Offline
 * Inventory balance — it does not reserve/set aside quantity already
 * promised to OTHER active Job Cards' Required Materials. Two Job Cards
 * both requiring more than the shared balance can each show "Ready to
 * Issue" for the same units of stock until one of them actually issues.
 * A real fix would need available_now to subtract other active Job Cards'
 * outstanding remaining_qty for the same material identity before deciding
 * "issuable" vs "partial"/"shortage".
 */
export async function syncPartsRequestStatusAfterFullIssueInTx(
  tx: BackendTransaction,
  context: CurrentUserContext,
  workOrderId: string
) {
  const fulfillment = await getMaterialFulfillmentForWorkOrder(tx, workOrderId);
  if (fulfillment.length === 0 || anyMaterialsIncomplete(fulfillment)) return;

  const active = await getActiveMaterialsRequestForJobCard(tx, workOrderId);
  if (!active) return;

  const locked = await lockPartsRequestForUpdate(tx, active.id);
  if (!locked || !canTransition("parts_request", locked.status, "Issued")) return;

  await updatePartsRequestStatus(tx, locked.id, "Issued", context.userId);
  await syncJobCardMaterialStatusInTx(tx, context, workOrderId);
}

/**
 * Requested -> Approved. Store can see the request once approved.
 */
export async function approveMaterialsRequest(context: CurrentUserContext, input: ApprovePartsRequestInput) {
  return approvePartsRequest(context, input);
}

const REVIEWABLE_REQUEST_STATUSES: string[] = ["Approved", "Waiting Stock", "Partially Issued"];

const WAITING_STOCK_SOURCE_STATUSES = ["Approved"];

/**
 * Approved -> Waiting Stock. No inventory movement, no quantity change — just
 * records that Store currently has none of what's needed, with a required
 * reason, and pushes the Job Card to "Waiting Materials".
 *
 * Partially Issued -> Waiting Stock is intentionally NOT supported: the
 * locked Unit 3 parts_request transition map has no such edge ("Partially
 * Issued" only goes to itself or "Issued"), so canTransition correctly
 * rejects it. See Unit 5 report for this known, deferred limitation.
 */
export async function markWaitingStock(context: CurrentUserContext, input: { partsRequestId: string; reason: string }) {
  assertBackendPermission(context, "parts_requests.mark_waiting_stock");

  if (!input.reason || input.reason.trim().length < 5) {
    throw new AppError("A reason is required to mark a materials request as waiting stock.", { code: "VALIDATION_ERROR" });
  }

  const result = await withBackendTransaction(context.userId, async (tx) => {
    const request = await lockPartsRequestForUpdate(tx, input.partsRequestId);
    if (!request) throw new AppError("Materials request not found.", { code: "NOT_FOUND" });
    if (!WAITING_STOCK_SOURCE_STATUSES.includes(request.status) || !canTransition("parts_request", request.status, "Waiting Stock")) {
      throw new AppError(transitionError("parts_request", request.status, "Waiting Stock"), { code: "WORKFLOW_ERROR" });
    }

    await tx.parts_requests.update({
      where: { id: input.partsRequestId },
      data: { status: "Waiting Stock", store_issue_comments: input.reason.trim(), updated_by: context.userId }
    });

    if (request.work_order_id) {
      await syncJobCardMaterialStatusInTx(tx, context, request.work_order_id);
    }

    // Unit 6: Manager + Engineer + creator (was creator only).
    const roleIds = await getActiveUserIdsByRoleSlugs(tx, ["maintenance_manager", "maintenance_engineer"]);
    const recipients = dedupeRecipients([request.requested_by, ...roleIds], context.userId);
    const jobCardNumber = await getJobCardNumber(tx, request.work_order_id);

    return {
      partsRequestId: request.id,
      partsRequestNumber: request.parts_request_number,
      status: "Waiting Stock",
      workOrderId: request.work_order_id,
      requestedBy: request.requested_by,
      recipients,
      jobCardNumber
    };
  });

  const { recipients, jobCardNumber, ...outcome } = result;

  await Promise.all([
    notifyWorkflowEvent({
      eventKey: "material_request.waiting_stock",
      entityType: "parts_request",
      entityId: outcome.partsRequestId,
      actorId: context.userId,
      recipientUserIds: recipients,
      metadata: { job_card_number: jobCardNumber ?? "the Job Card", reason: input.reason.trim() }
    }),
    writeAuditLog({
      actorId: context.userId,
      action: "parts_request.waiting_stock",
      entityType: "parts_request",
      entityId: outcome.partsRequestId,
      summary: `Marked ${outcome.partsRequestNumber ?? outcome.partsRequestId} as Waiting Stock`,
      metadata: { reason: input.reason.trim() }
    })
  ]);

  return outcome;
}

// Materials Request Receive Status Fix: "Requested" is the DEFAULT status a
// Materials Request is created with (createPartsRequest above), and the
// simplified Job Card workflow (Approval Workflow Unit 4 — Closure Approval
// Only) no longer routes every Job Card through "Under Review", so the
// implicit Requested -> Approved step (approveJobCardAndMaterials) often
// never runs. The UI's "Pending" status (materialsReceiptStatus) already
// treats a Requested request as receivable whenever its linked Job Card is
// open — see materialsRequestJobCardHelper() — so this list must agree with
// that, not just the legacy post-approval statuses. An unapproved one is
// refused below with its own message (awaitsApproval). "Issued" (user-facing
// "Completed") is intentionally excluded — it's terminal, nothing left to
// receive.
export const RECEIVE_PAGE_CHANGED_MESSAGE = "This request changed after you opened it. Nothing was received. Open it again and check what is still to be received.";

const ISSUABLE_MATERIALS_REQUEST_STATUSES = ["Requested", "Approved", "Waiting Stock", "Partially Issued"];

/**
 * Records materials received against a Materials Request — the active, sole
 * material-receive pipeline (Simplified Workflow Correction Unit: renamed
 * from "issue"/Store-send semantics — there is no separate Store-send step
 * in the active workflow any more, Data Entry/Manager record materials as
 * received directly). Does NOT check system stock/opening balance — this
 * only records what physically arrived. The offline_inventory_movements row
 * it creates (movement_type RECEIVED) is a tracking record for the Offline
 * Inventory Control ledger, not a stock gate.
 *
 * `quantity` per item is the ABSOLUTE new total received for that item (not a
 * delta) — matching the existing UI, which pre-fills each input with the
 * item's current received quantity (`issued_quantity` column, unrenamed —
 * see below) and lets the user edit it upward. The Offline Inventory ledger
 * movement created for each item records only the DELTA (new total minus
 * what was already received), since the ledger is an append-only log of
 * discrete events, not a running total.
 *
 * Race-condition safety: locks the parts_requests row with SELECT ... FOR
 * UPDATE before re-reading items/received quantities, so two concurrent
 * receive attempts against the SAME request serialize instead of both
 * reading the same stale issued_quantity.
 */
export async function issueMaterials(context: CurrentUserContext, input: IssueMaterialsInput) {
  assertCanIssueMaterials(context);

  const inner = await withBackendTransaction(context.userId, async (tx) => {
    // Job Card, then the request row, then the materials (resolveReceiveTargets):
    // the order Process Materials, Issue Material and the approval use.
    const target = await findPartsRequestForWorkflow(tx, input.partsRequestId);
    if (target?.work_order_id) await lockJobCardForStock(tx, target.work_order_id);
    const request = target ? await lockPartsRequestForUpdate(tx, input.partsRequestId) : null;
    if (!request) throw new AppError("Materials request not found.", { code: "NOT_FOUND" });
    if (!ISSUABLE_MATERIALS_REQUEST_STATUSES.includes(request.status)) {
      // Detailed technical status stays server-side only — the user-facing
      // message must not mention internal status strings ("Requested") the
      // UI never shows (it only ever shows "Pending"/"Completed").
      console.error(
        `[receiveMaterials] blocked: parts_request ${request.id} has non-receivable status "${request.status}".`
      );
      throw new AppError("This materials request is not ready to receive yet.", { code: "WORKFLOW_ERROR" });
    }
    await assertRequestNotReturned(tx, request);
    // Nothing is received before the Manager approved the request once.
    const { approved_by, updated_at } = await tx.parts_requests.findUniqueOrThrow({ where: { id: request.id }, select: { approved_by: true, updated_at: true } });
    if (awaitsApproval({ status: request.status, approved_by })) {
      throw new AppError(`Request ${shortRequestNumber(request.parts_request_number)} is waiting for the Manager's approval. The delivery can be recorded after it is approved.`, { code: "WORKFLOW_ERROR" });
    }
    // Quantities or receipts changed since the screen was opened.
    if (input.expectedVersion !== undefined && input.expectedVersion !== updated_at.toISOString()) {
      throw new AppError(RECEIVE_PAGE_CHANGED_MESSAGE, { code: "CONFLICT" });
    }

    // Materials cannot be recorded as received before the linked Job Card has
    // been Manager-approved (still Created/Under Review), nor after it has
    // reached a terminal state (Closed, or a legacy Cancelled/Rejected row) —
    // even if the Materials Request itself already says
    // Requested/Approved/Waiting Stock/Partially Issued.
    if (request.work_order_id) {
      const linkedJobCard = await tx.work_orders.findUnique({
        where: { id: request.work_order_id },
        select: { status: true }
      });
      if (linkedJobCard && (linkedJobCard.status === "Created" || linkedJobCard.status === "Under Review")) {
        throw new AppError(
          "Materials cannot be received yet. This Job Card is waiting Manager approval.",
          { code: "WORKFLOW_ERROR" }
        );
      }
      if (linkedJobCard && ["Closed", "Cancelled", "Rejected"].includes(linkedJobCard.status)) {
        console.error(
          `[receiveMaterials] blocked: linked Job Card for parts_request ${request.id} has terminal status "${linkedJobCard.status}".`
        );
        throw new AppError("This materials request is not ready to receive yet.", { code: "WORKFLOW_ERROR" });
      }
    }

    const items = await tx.parts_request_items.findMany({
      where: { parts_request_id: input.partsRequestId },
      select: RECEIVE_ITEM_SELECT
    });
    const itemById = new Map(items.map((item) => [item.id, item]));
    const newIssuedById = new Map(items.map((item) => [item.id, Number(item.issued_quantity)]));

    // The exact Inventory item and stock unit of every line received now;
    // refuses the whole receipt when a link, unit or conversion disagrees.
    const receivingIds = new Set(input.items.filter((l) => l.quantity - Number(itemById.get(l.itemId)?.issued_quantity ?? 0) > 1e-9).map((l) => l.itemId));
    // Goods that reached stock another way are never counted a second time by
    // mistake: the receiver confirms that this is another delivery.
    if (input.expectedVersion !== undefined && !input.anotherDelivery) {
      const covered = (await getReviewLines(tx, request.id, request.work_order_id)).find((l) => receivingIds.has(l.itemId) && coveredByStock(l));
      if (covered) throw new AppError(alreadyInStock(covered), { code: "CONFLICT" });
    }
    const targets = await resolveReceiveTargets(tx, request.work_order_id, items.filter((i) => receivingIds.has(i.id)));

    // Unit 7: per-item issue detail for the Job Card timeline (Task 4/5) —
    // the audit log previously only recorded the overall request status, not
    // which material/quantity actually moved in this call.
    const issuedLines: { description: string; issuedNow: number; newTotal: number; requested: number }[] = [];

    let anyDeltaApplied = false;

    for (const line of input.items) {
      const item = itemById.get(line.itemId);
      if (!item) {
        throw new AppError("Materials request item not found on this request.", { code: "NOT_FOUND" });
      }

      const newTotal = line.quantity;
      const alreadyIssued = Number(item.issued_quantity);
      const requested = Number(item.quantity_requested);

      if (newTotal < alreadyIssued - 1e-9) {
        throw new AppError(
          `Received quantity cannot be decreased for "${item.description}" (already received: ${alreadyIssued}).`,
          { code: "VALIDATION_ERROR" }
        );
      }
      if (newTotal > requested + 1e-9) {
        throw new AppError(
          `Cannot receive more than requested for "${item.description}". Requested: ${requested}.`,
          { code: "VALIDATION_ERROR" }
        );
      }

      const delta = newTotal - alreadyIssued;
      if (delta <= 1e-9) continue; // no change for this item — nothing to record

      // No system stock/balance check here by design — this only records
      // what physically arrived. The only quantity rules are: cannot
      // decrease, cannot exceed requested (both checked above), and cannot
      // re-record a zero delta (checked just above) — the
      // offline_inventory_movements row created below is a tracking record
      // of what was received, not a stock gate.

      await tx.offline_inventory_movements.create({
        data: {
          movement_type: "RECEIVED",
          movement_date: new Date(),
          ...targets.get(item.id)!,
          quantity: delta,
          counterparty: input.issuedTo ?? null,
          purpose: `Material receive — ${request.parts_request_number ?? request.id}`,
          related_work_order_id: request.work_order_id,
          parts_request_id: request.id,
          remarks: input.reason ?? null,
          created_by: context.userId
        }
      });

      newIssuedById.set(item.id, newTotal);
      await tx.parts_request_items.update({
        where: { id: item.id },
        data: {
          issued_quantity: newTotal,
          stock_availability: newTotal >= requested ? "Available" : "Partial"
        }
      });
      anyDeltaApplied = true;
      issuedLines.push({ description: item.description, issuedNow: delta, newTotal, requested });
    }

    if (!anyDeltaApplied) {
      throw new AppError("Enter a quantity received for at least one item.", { code: "VALIDATION_ERROR" });
    }

    const totalRequested = items.reduce((sum, item) => sum + Number(item.quantity_requested), 0);
    const totalIssuedAfter = items.reduce((sum, item) => sum + (newIssuedById.get(item.id) ?? Number(item.issued_quantity)), 0);
    const nextStatus = totalIssuedAfter >= totalRequested - 1e-9 ? "Issued" : "Partially Issued";

    if (!canTransition("parts_request", request.status, nextStatus)) {
      throw new AppError(transitionError("parts_request", request.status, nextStatus), { code: "WORKFLOW_ERROR" });
    }

    await tx.parts_requests.update({
      where: { id: input.partsRequestId },
      data: { status: nextStatus, store_issue_comments: input.reason ?? null, updated_by: context.userId }
    });

    if (request.work_order_id) {
      await syncJobCardMaterialStatusInTx(tx, context, request.work_order_id);
    }

    // Manager + creator, notified on receive (Simplified Workflow Correction
    // Unit Task 10: do not notify Store or Engineer). Also notifies any
    // technician already assigned to the linked Job Card — materials can
    // arrive after assignment, and the assigned technician should know
    // materials showed up.
    const [roleIds, assignments] = await Promise.all([
      getActiveUserIdsByRoleSlugs(tx, ["maintenance_manager"]),
      request.work_order_id
        ? tx.work_order_assignments.findMany({ where: { work_order_id: request.work_order_id, technician_id: { not: null } }, select: { technician_id: true } })
        : Promise.resolve([])
    ]);
    const technicianIds = assignments.map((a) => a.technician_id).filter((id): id is string => Boolean(id));
    const recipients = dedupeRecipients([request.requested_by, ...roleIds, ...technicianIds], context.userId);
    const jobCardNumber = await getJobCardNumber(tx, request.work_order_id);

    return {
      partsRequestId: request.id,
      partsRequestNumber: request.parts_request_number,
      status: nextStatus,
      workOrderId: request.work_order_id,
      requestedBy: request.requested_by,
      recipients,
      jobCardNumber,
      totalRequested,
      totalIssuedAfter,
      issuedLines
    };
  });

  const { recipients, jobCardNumber, totalRequested, totalIssuedAfter, issuedLines, ...outcome } = inner;
  const notifEventKey = outcome.status === "Issued" ? "material_request.issued" : "material_request.partially_issued";

  await Promise.all([
    notifyWorkflowEvent({
      eventKey: notifEventKey,
      entityType: "parts_request",
      entityId: outcome.partsRequestId,
      actorId: context.userId,
      recipientUserIds: recipients,
      metadata: {
        job_card_number: jobCardNumber ?? "the Job Card",
        issued_quantity: totalIssuedAfter,
        remaining_quantity: totalRequested - totalIssuedAfter
      }
    }),
    writeAuditLog({
      actorId: context.userId,
      action: "parts_request.issue",
      entityType: "parts_request",
      entityId: outcome.partsRequestId,
      summary: `Issued materials for ${outcome.partsRequestNumber ?? outcome.partsRequestId} — status: ${outcome.status}`,
      // Unit 7: per-item lines so the Job Card timeline can show material
      // name + issued/remaining quantity without re-deriving it from the
      // ledger (issuedLines is the delta issued in THIS call per item).
      metadata: {
        status: outcome.status,
        totalRequested,
        totalIssuedAfter,
        remainingTotal: totalRequested - totalIssuedAfter,
        lines: issuedLines.map((l) => ({
          description: l.description,
          issuedNow: l.issuedNow,
          newTotal: l.newTotal,
          requested: l.requested,
          remaining: l.requested - l.newTotal
        }))
      }
    }),
    // Enterprise Real-Time Update Foundation Unit Task 6/7: Store Send
    // Materials sends three signals per the page-subscription design —
    // materials_request.sent (or .updated for a partial send) for the
    // Materials Requests list/detail, store_materials.sent for Store's own
    // Sent Materials page, and material_ledger.updated for the Offline
    // Inventory / Material Ledger view every other role uses to see what
    // Store just sent. No duplicate notification rows — these are
    // realtime_events only, alongside the notification already sent above.
    emitMaterialsRequestRealtimeEvent(
      outcome.status === "Issued" ? REALTIME_EVENTS.MATERIALS_REQUEST_SENT : REALTIME_EVENTS.MATERIALS_REQUEST_UPDATED,
      outcome.partsRequestId,
      context.userId
    ),
    emitMaterialsRequestRealtimeEvent(REALTIME_EVENTS.STORE_MATERIALS_SENT, outcome.partsRequestId, context.userId),
    emitMaterialsRequestRealtimeEvent(REALTIME_EVENTS.MATERIAL_LEDGER_UPDATED, outcome.partsRequestId, context.userId),
    outcome.workOrderId ? emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_UPDATED, outcome.workOrderId, context.userId) : Promise.resolve()
  ]);

  return outcome;
}
