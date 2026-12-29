import "server-only";

import { createHash } from "node:crypto";

import type { prisma } from "@/lib/db/prisma";
import type { CurrentUserContext } from "@/lib/auth/context";
import { writeAuditLog } from "@/lib/audit/log";
import { assertActiveUser } from "@/lib/backend/security/guards";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { lockJobCardActivity } from "@/lib/backend/work-orders/repository";
import { canReviewTimeCorrection, loadOtherPeriods, lockWorkerTime } from "@/lib/backend/work-orders/work-time-corrections";
import { AppError } from "@/lib/errors/app-error";
import { isSupervisionOnly, SUPERVISION_ONLY_NO_TIME } from "@/lib/work-orders/supervisor-involvement";
import { formatDurationMinutes } from "@/lib/format/kuwait-time";
import { emitJobCardRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import { getUnsavedStockPrices } from "@/lib/work-orders/issue-stock-prices";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";
import {
  addedPeriodBounds,
  checkAddedPeriod,
  checkPeriodMinutes,
  MANAGER_ADJUSTMENT_NOTE,
  maxMinutesForPeriod,
} from "@/lib/work-orders/manager-hours-rules";
import { possibleConflicts } from "@/lib/work-orders/work-time-correction-rules";

type DbClient = typeof prisma | BackendTransaction;

// Manager Working Hours (migration 20261222000000).
//
// The Maintenance Manager (or Super Admin) sets a worker's effective hours on
// a Job Card directly, including while its closure is requested — no reason
// to type, no start/stop to invent:
//   * a recorded period (timer or manual, Completed or Paused) gets a new
//     effective duration_minutes and calculated_amount (its frozen rate);
//     started_at / stopped_at / paused_at are never changed, the first values
//     stay in original_* (written once), duration_source = 'manager_adjustment';
//   * a new period can be added for one date (time unknown, hours over that
//     date — like a manual entry), duration_source = 'manager_adjustment'.
// Every total, cost, report and the closure review add up duration_minutes of
// the non-cancelled periods, so each period counts once — the old and new
// values are never added together.
//
// History: one append-only work_session_time_corrections row per change
// (entry_kind 'manager_adjustment', status 'Recorded', previous and new
// minutes) in the same transaction, plus an audit log entry after commit.
//
// Safety: the Job Card lock (lockJobCardActivity — the same lock closure
// approval takes) and the worker lock; each changed period must still hold
// the minutes the Manager saw, and the worker's total must match, so two
// Managers can never silently overwrite each other. Closed Job Cards are
// refused. A running timer must be paused or finished first. Overlapping
// dates with other Job Cards are reported (a warning), never refused: these
// hours are a total, not one continuous clock period. Timer start/stop keep
// their strict overlap rules (unchanged).

export type ManagerHoursChange = { sessionId: string; minutes: number; expectedMinutes: number };
export type ManagerHoursAdd = { date: string; minutes: number };
export type ManagerHoursInput = {
  workerAssignmentId: string;
  submissionId: string;
  expectedTotalMinutes: number;
  changes: ManagerHoursChange[];
  add: ManagerHoursAdd | null;
};

export type ManagerHoursResult = {
  workOrderId: string;
  workOrderNumber: string | null;
  workerName: string;
  previousTotalMinutes: number;
  newTotalMinutes: number;
  overlapJobCards: string[];
  alreadySaved: boolean;
};

export function canSetWorkerHours(context: CurrentUserContext) {
  return canReviewTimeCorrection(context); // Maintenance Manager or Super Admin
}

const CHANGED_ELSEWHERE = "These hours were changed by someone else just now. Close this window and open Edit Hours again to see the latest hours.";

export async function setWorkerHoursByManager(context: CurrentUserContext, input: ManagerHoursInput): Promise<ManagerHoursResult> {
  assertActiveUser(context);
  if (!canSetWorkerHours(context)) {
    throw new AppError("Only the Maintenance Manager can set working hours here.", { code: "FORBIDDEN" });
  }
  if (input.changes.length === 0 && !input.add) {
    throw new AppError("Nothing was changed.", { code: "VALIDATION_ERROR" });
  }
  if (new Set(input.changes.map((c) => c.sessionId)).size !== input.changes.length) {
    throw new AppError("Each work period can be changed once per save.", { code: "VALIDATION_ERROR" });
  }

  const run = () =>
    withBackendTransaction(context.userId, async (tx) => {
      const target = await tx.workOrderWorkerAssignment.findUnique({ where: { id: input.workerAssignmentId }, select: { work_order_id: true } });
      if (!target) throw new AppError("This worker is not assigned to the Job Card.", { code: "NOT_FOUND" });
      // Lock order as every work/time write: Job Card, then the worker.
      await lockJobCardActivity(tx, target.work_order_id);
      const wo = await tx.work_orders.findFirst({
        where: { AND: [{ id: target.work_order_id }, { deleted_at: null }, getWorkOrderVisibilityFilter(context)] },
        select: { id: true, work_order_number: true, status: true },
      });
      if (!wo) throw new AppError("Job Card was not found.", { code: "NOT_FOUND" });
      if (wo.status === "Closed") {
        throw new AppError("This Job Card is closed. Its working hours can no longer be changed.", { code: "WORKFLOW_ERROR" });
      }
      const assignment = await tx.workOrderWorkerAssignment.findUnique({
        where: { id: input.workerAssignmentId },
        include: { worker_profiles: { select: { name: true } } },
      });
      if (!assignment || assignment.status === "removed") {
        throw new AppError("This worker is not on this Job Card's team.", { code: "NOT_FOUND" });
      }
      await lockWorkerTime(tx, assignment.worker_id);
      // Supervision Only: hours can only be added once the involvement is Worked.
      if (input.add && isSupervisionOnly(assignment)) throw new AppError(SUPERVISION_ONLY_NO_TIME, { code: "WORKFLOW_ERROR" });

      const base = { workOrderId: wo.id, workOrderNumber: wo.work_order_number, workerName: assignment.worker_profiles.name };
      const saved = await tx.workSessionTimeCorrection.findUnique({ where: { client_submission_id: input.submissionId } });
      if (saved) {
        if (saved.requested_by !== context.userId) {
          throw new AppError("This form was already used by someone else. Close it and open it again.", { code: "CONFLICT" });
        }
        const total = await sumMinutes(tx, assignment.id);
        return { ...base, previousTotalMinutes: total, newTotalMinutes: total, overlapJobCards: [], alreadySaved: true, changes: [], addedSessionId: null as string | null, workerId: assignment.worker_id };
      }

      await tx.$queryRaw`SELECT id FROM work_order_work_sessions WHERE worker_assignment_id = ${assignment.id}::uuid FOR UPDATE`;
      const sessions = await tx.workOrderWorkSession.findMany({ where: { worker_assignment_id: assignment.id } });
      if (sessions.some((s) => s.status === "Active")) {
        throw new AppError("This worker's timer is running. Pause or finish the timer first, then change the hours.", { code: "WORKFLOW_ERROR" });
      }
      const live = sessions.filter((s) => s.status !== "Cancelled");
      const previousTotal = live.reduce((t, s) => t + s.duration_minutes, 0);
      if (previousTotal !== input.expectedTotalMinutes) throw new AppError(CHANGED_ELSEWHERE, { code: "CONFLICT" });

      const now = new Date();
      let submissionUsed = false;
      const takeSubmissionId = () => {
        if (submissionUsed) return null;
        submissionUsed = true;
        return input.submissionId;
      };
      const changes: { sessionId: string; source: string; previousMinutes: number; newMinutes: number }[] = [];

      for (const change of input.changes) {
        const s = live.find((x) => x.id === change.sessionId);
        if (!s) throw new AppError("A work period was not found on this worker. Close this window and open Edit Hours again.", { code: "NOT_FOUND" });
        if (s.duration_minutes !== change.expectedMinutes) throw new AppError(CHANGED_ELSEWHERE, { code: "CONFLICT" });
        const end = s.stopped_at ?? s.paused_at ?? s.started_at;
        const problem = checkPeriodMinutes(change.minutes, maxMinutesForPeriod(s.started_at, end));
        if (problem) throw new AppError(problem, { code: "VALIDATION_ERROR" });
        if (change.minutes === s.duration_minutes) continue;
        const pending = await tx.workSessionTimeCorrection.count({ where: { work_session_id: s.id, status: "Pending" } });
        if (pending > 0) {
          throw new AppError(
            "An older time correction for this work period is waiting for a decision. Approve or reject it in Manual Time and Corrections first.",
            { code: "CONFLICT" }
          );
        }

        await tx.workSessionTimeCorrection.create({
          data: {
            entry_kind: "manager_adjustment",
            work_session_id: s.id,
            worker_assignment_id: assignment.id,
            work_order_id: wo.id,
            worker_id: assignment.worker_id,
            original_started_at: s.started_at,
            original_ended_at: end,
            original_duration_minutes: s.duration_minutes,
            corrected_started_at: s.started_at,
            corrected_ended_at: end,
            corrected_duration_minutes: change.minutes,
            reason: MANAGER_ADJUSTMENT_NOTE,
            status: "Recorded",
            requested_by: context.userId,
            requested_at: now,
            client_submission_id: takeSubmissionId(),
          },
        });
        await tx.workOrderWorkSession.update({
          where: { id: s.id },
          data: {
            // First values written once; the recorded times are never changed.
            ...(s.original_started_at
              ? {}
              : { original_started_at: s.started_at, original_ended_at: end, original_duration_minutes: s.duration_minutes }),
            duration_minutes: change.minutes,
            calculated_amount: computeAmount(change.minutes, Number(s.hourly_rate_snapshot)),
            duration_source: "manager_adjustment",
            correction_reason: MANAGER_ADJUSTMENT_NOTE,
            edited_by: context.userId,
            updated_at: now,
          },
        });
        changes.push({
          sessionId: s.id,
          source: s.is_manual_entry ? "manual" : "system",
          previousMinutes: s.duration_minutes,
          newMinutes: change.minutes,
        });
      }

      let addedSessionId: string | null = null;
      let overlapJobCards: string[] = [];
      if (input.add) {
        const problem = checkAddedPeriod(input.add.date, input.add.minutes, now);
        if (problem) throw new AppError(problem, { code: "VALIDATION_ERROR" });
        const { start, end } = addedPeriodBounds(input.add.date, now);
        const others = await loadOtherPeriods(tx, assignment.worker_id, null, now);
        overlapJobCards = [
          ...new Set(
            possibleConflicts({ start, end }, others)
              .map((p) => p.jobCardNumber ?? "another Job Card")
              .filter((n) => n !== wo.work_order_number)
          ),
        ];
        const session = await tx.workOrderWorkSession.create({
          data: {
            work_order_id: wo.id,
            worker_assignment_id: assignment.id,
            worker_id: assignment.worker_id,
            started_at: start,
            stopped_at: end,
            status: "Completed",
            duration_minutes: input.add.minutes,
            hourly_rate_snapshot: assignment.hourly_rate_snapshot,
            calculated_amount: computeAmount(input.add.minutes, Number(assignment.hourly_rate_snapshot)),
            is_manual_entry: true,
            entered_by: context.userId,
            notes: "Added by the Maintenance Manager",
            start_time_known: false,
            end_time_known: false,
            period_is_span: true,
            duration_source: "manager_adjustment",
          },
          select: { id: true },
        });
        addedSessionId = session.id;
        await tx.workSessionTimeCorrection.create({
          data: {
            entry_kind: "manager_adjustment",
            work_session_id: session.id,
            worker_assignment_id: assignment.id,
            work_order_id: wo.id,
            worker_id: assignment.worker_id,
            corrected_started_at: start,
            corrected_ended_at: end,
            corrected_duration_minutes: input.add.minutes,
            reason: MANAGER_ADJUSTMENT_NOTE,
            status: "Recorded",
            requested_by: context.userId,
            requested_at: now,
            client_submission_id: takeSubmissionId(),
          },
        });
      }

      if (changes.length === 0 && !addedSessionId) {
        throw new AppError("Nothing was changed. Change the hours, or close this window.", { code: "VALIDATION_ERROR" });
      }
      const newTotal = previousTotal + changes.reduce((t, c) => t + c.newMinutes - c.previousMinutes, 0) + (input.add?.minutes ?? 0);
      return { ...base, previousTotalMinutes: previousTotal, newTotalMinutes: newTotal, overlapJobCards, alreadySaved: false, changes, addedSessionId, workerId: assignment.worker_id };
    });

  let result: Awaited<ReturnType<typeof run>>;
  try {
    result = await run();
  } catch (error) {
    // Two identical submissions at the same instant: answer with the first.
    if (isUniqueViolation(error)) result = await run();
    else throw error;
  }

  if (!result.alreadySaved) {
    await Promise.all([
      writeAuditLog({
        actorId: context.userId,
        action: "work_order.worker_hours_adjusted",
        entityType: "work_order",
        entityId: result.workOrderId,
        summary: `Working hours set by the Manager for ${result.workerName} on ${result.workOrderNumber ?? "a Job Card"}: ${formatDurationMinutes(result.previousTotalMinutes)} → ${formatDurationMinutes(result.newTotalMinutes)}`,
        metadata: {
          correction_source: "manager_adjustment",
          job_card_id: result.workOrderId,
          job_card_number: result.workOrderNumber,
          worker_id: result.workerId,
          worker_assignment_id: input.workerAssignmentId,
          worker_name: result.workerName,
          changed_by_role: context.role?.slug ?? null,
          previous_total_minutes: result.previousTotalMinutes,
          new_total_minutes: result.newTotalMinutes,
          difference_minutes: result.newTotalMinutes - result.previousTotalMinutes,
          periods: result.changes.map((c) => ({
            session_id: c.sessionId,
            original_source: c.source,
            previous_minutes: c.previousMinutes,
            new_minutes: c.newMinutes,
          })),
          added_session_id: result.addedSessionId,
          added_date: input.add?.date ?? null,
          added_minutes: input.add?.minutes ?? null,
          overlap_job_cards: result.overlapJobCards.join(", ") || null,
        },
      }),
      emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_WORK_TIME_UPDATED, result.workOrderId, context.userId),
    ]);
  }
  return {
    workOrderId: result.workOrderId,
    workOrderNumber: result.workOrderNumber,
    workerName: result.workerName,
    previousTotalMinutes: result.previousTotalMinutes,
    newTotalMinutes: result.newTotalMinutes,
    overlapJobCards: result.overlapJobCards,
    alreadySaved: result.alreadySaved,
  };
}

async function sumMinutes(tx: BackendTransaction, workerAssignmentId: string) {
  const agg = await tx.workOrderWorkSession.aggregate({
    where: { worker_assignment_id: workerAssignmentId, status: { not: "Cancelled" } },
    _sum: { duration_minutes: true },
  });
  return agg._sum.duration_minutes ?? 0;
}

function computeAmount(durationMinutes: number, hourlyRate: number): number {
  return Math.round((durationMinutes / 60) * hourlyRate * 1000) / 1000;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "P2002";
}

/**
 * The worker time AND material prices a closure decision is based on: every
 * work period of the Job Card (id, status, minutes, amount), every issue of
 * stock to it (id, quantity, saved unit cost) and every manual material /
 * outside service (id, quantity, confirmed cost). Closure Review sends the
 * value it was opened with; approval refuses when it no longer matches
 * (hours or prices changed after the review was loaded), so a stale review
 * can never be approved. Saving material prices in Closure Review checks it
 * too, so two people editing at once cannot overwrite each other.
 */
export async function getWorkTimeFingerprint(db: DbClient, workOrderId: string): Promise<string> {
  const [rows, issues, manualLines, stockPrices, returned, latestRequest] = await Promise.all([
    db.workOrderWorkSession.findMany({
      where: { work_order_id: workOrderId },
      select: { id: true, status: true, duration_minutes: true, calculated_amount: true },
      orderBy: { id: "asc" },
    }),
    db.offline_inventory_movements.findMany({
      where: { related_work_order_id: workOrderId, movement_type: "ISSUED", deleted_at: null },
      select: { id: true, quantity: true, unit_cost: true },
      orderBy: { id: "asc" },
    }),
    // Manual lines (confirmed cost) and every line with a Job Card price.
    db.workOrderRequiredPart.findMany({
      where: { work_order_id: workOrderId, OR: [{ entry_type: "manual" }, { estimated_unit_cost: { not: null } }] },
      select: { id: true, quantity_required: true, confirmed_unit_cost: true, estimated_unit_cost: true },
      orderBy: { id: "asc" },
    }),
    getUnsavedStockPrices(db, workOrderId),
    db.approvals.findFirst({ where: { work_order_id: workOrderId, status: "Closure Returned" }, select: { id: true } }),
    db.approvals.findFirst({ where: { work_order_id: workOrderId, status: "Closure Requested" }, orderBy: [{ decided_at: "desc" }, { id: "desc" }], select: { id: true } }),
  ]);
  const hash = createHash("sha256").update(rows.map((r) => `${r.id}|${r.status}|${r.duration_minutes}|${Number(r.calculated_amount).toFixed(3)}`).join("\n"));
  // Kept apart so a Job Card with no materials keeps its previous value.
  if (issues.length || manualLines.length) {
    hash.update("\n#materials\n");
    hash.update(issues.map((m) => `I|${m.id}|${Number(m.quantity)}|${m.unit_cost === null ? "-" : Number(m.unit_cost).toFixed(6)}`).join("\n"));
    hash.update("\n");
    hash.update(
      manualLines
        .map((m) => `M|${m.id}|${Number(m.quantity_required)}|${m.confirmed_unit_cost === null ? "-" : Number(m.confirmed_unit_cost).toFixed(3)}|${m.estimated_unit_cost === null ? "-" : Number(m.estimated_unit_cost).toFixed(3)}`)
        .join("\n")
    );
  }
  // The stock price an issue would be closed at, and any corrected cost to
  // point out: a cost corrected (or a new receipt) while a review is open
  // makes that review stale. Added only when there is such an issue.
  if (stockPrices.length) hash.update("\n#stock\n" + stockPrices.map((s) => `S|${s.movementId}|${s.price === null ? "-" : s.price.toFixed(6)}`).join("\n"));
  // After a Return for Correction, a review opened for the earlier request is
  // stale even when nothing else differs. Added only then, so a Job Card that
  // was never returned keeps its value.
  if (returned) hash.update(`\n#request\n${latestRequest?.id ?? "-"}`);
  return hash.digest("hex").slice(0, 32);
}
