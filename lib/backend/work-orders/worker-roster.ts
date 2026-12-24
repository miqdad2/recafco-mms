import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors/app-error";
import { assertActiveUser, assertBackendPermission } from "@/lib/backend/security/guards";
import { withBackendTransaction } from "@/lib/backend/shared/transaction";
import { writeAuditLog } from "@/lib/audit/log";
import { notifyWorkflowEvent } from "@/lib/backend/notifications/safe-notifications";
import { dedupeRecipients, resolveRecipientsSafely } from "@/lib/backend/notifications/safe-notifications";
import { getActiveUserIdsByRoleSlugs, lockOpenJobCardForActivity } from "@/lib/backend/work-orders/repository";
import { supersedeRequirementConfirmation } from "@/lib/backend/work-orders/closure-requirements";
import { emitJobCardRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import type { InternalTeamRosterInput } from "@/lib/backend/workers/validators";
import { SUPERVISION_ONLY_HAS_TIME } from "@/lib/work-orders/supervisor-involvement";

// Work Assignment and Worker Profiles Foundation Unit 7, Task 4/5/6/8.
//
// A separate, additive save path alongside the existing assignTechnicians()
// (lib/backend/work-orders/service.ts) — that one still owns technician
// self-service login linkage + Freelancer/External Company, untouched by
// this unit. This one owns the Internal Team labor roster: Supervisor +
// Technicians + Helpers/Labor sourced from worker_profiles (no-login labor
// records), each row snapshotting worker_profiles.hourly_rate at assignment
// time.
function assertCanManageRoster(context: CurrentUserContext) {
  assertActiveUser(context);
  assertBackendPermission(context, "work_orders.assign");
}

export type WorkerRosterRow = {
  id: string;
  worker_id: string;
  worker_name: string;
  worker_role: string;
  hourly_rate_snapshot: number;
  assigned_by: string | null;
  assigned_at: string;
  notes: string | null;
};

export async function getInternalTeamRoster(workOrderId: string): Promise<WorkerRosterRow[]> {
  const rows = await prisma.workOrderWorkerAssignment.findMany({
    where: { work_order_id: workOrderId, status: "active" },
    include: { worker_profiles: { select: { name: true } } },
    orderBy: [{ worker_role: "asc" }, { assigned_at: "asc" }],
  });
  return rows.map((r) => ({
    id: r.id,
    worker_id: r.worker_id,
    worker_name: r.worker_profiles.name,
    worker_role: r.worker_role,
    hourly_rate_snapshot: Number(r.hourly_rate_snapshot),
    assigned_by: r.assigned_by,
    assigned_at: r.assigned_at.toISOString(),
    notes: r.notes,
  }));
}

// Reconcile (soft): workers kept in the new selection keep their existing
// assignment row, a "finished" worker is never re-created, and any "active"
// row no longer selected is marked "removed", never hard-deleted — work
// sessions FK to this table's id, so it must stay valid history even after a
// roster correction. Blocked once the Job Card is Closed, for everyone —
// Unit 4 removed every post-closure correction path and this unit does not
// reopen one (Task 6).
export async function assignInternalTeamRoster(context: CurrentUserContext, input: InternalTeamRosterInput) {
  assertCanManageRoster(context);

  const picks = [
    ...(input.supervisorId ? [{ id: input.supervisorId, role: "Supervisor" }] : []),
    ...input.technicianIds.map((id) => ({ id, role: "Technician" })),
    ...input.helperIds.map((id) => ({ id, role: "Helper/Labor" })),
  ];

  if (picks.length === 0) {
    throw new AppError("Select at least one worker for the Internal Team roster.", { code: "VALIDATION_ERROR" });
  }
  const uniqueIds = [...new Set(picks.map((w) => w.id))];
  if (uniqueIds.length !== picks.length) {
    throw new AppError("The same worker cannot be assigned twice on the same Job Card.", { code: "VALIDATION_ERROR" });
  }

  const result = await withBackendTransaction(context.userId, async (tx) => {
    // Serialize concurrent roster saves for the same Job Card so the
    // replace-all below cannot interleave and leave duplicate active rows.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`roster:${input.workOrderId}`}, 0))`;

    // Job Card Deletion: activity lock + deleted Job Card refused.
    const wo = await lockOpenJobCardForActivity(tx, input.workOrderId);
    if (wo.status === "Closed") {
      throw new AppError("This Job Card is closed. Assignment can no longer be changed.", { code: "WORKFLOW_ERROR" });
    }

    const existing = await tx.workOrderWorkerAssignment.findMany({
      where: { work_order_id: input.workOrderId, status: { in: ["active", "finished"] } },
      select: { id: true, worker_id: true, status: true, supervisor_involvement: true },
    });

    // A worker already on this Job Card stays valid if their profile has since
    // been made inactive; only a new assignment needs an active worker.
    const workers = await tx.workerProfile.findMany({
      where: { id: { in: uniqueIds }, OR: [{ is_active: true }, { id: { in: existing.map((r) => r.worker_id) } }] },
      select: { id: true, name: true, hourly_rate: true },
    });
    if (workers.length !== uniqueIds.length) {
      throw new AppError("One or more selected workers are inactive or no longer exist.", { code: "VALIDATION_ERROR" });
    }
    const workerById = new Map(workers.map((w) => [w.id, w]));

    // Reconcile instead of replace-all: a worker who stays on the roster keeps
    // the SAME assignment row, because work sessions FK to its id and the
    // labor summary only reads active/finished assignments — a replaced row
    // would orphan the worker's recorded hours. A "finished" worker is never
    // re-created (that listed them twice); only genuinely dropped active
    // rows become "removed".
    const activeByWorker = new Map(existing.filter((r) => r.status === "active").map((r) => [r.worker_id, r]));
    const finishedWorkerIds = new Set(existing.filter((r) => r.status === "finished").map((r) => r.worker_id));
    const pickedIds = new Set(uniqueIds);

    const droppedIds = existing.filter((r) => r.status === "active" && !pickedIds.has(r.worker_id)).map((r) => r.id);
    if (droppedIds.length > 0) {
      // Hours and timers only count while the assignment is on the team, so a
      // worker with recorded work cannot be dropped. Cancelled periods are not
      // work: cancelling them first still allows a correction.
      const worked = await tx.workOrderWorkSession.findFirst({
        where: { worker_assignment_id: { in: droppedIds }, status: { not: "Cancelled" } },
        select: { worker_profiles: { select: { name: true } } },
      });
      if (worked) {
        throw new AppError(`${worked.worker_profiles.name} has work recorded on this Job Card and cannot be removed.`, { code: "WORKFLOW_ERROR" });
      }
      await tx.workOrderWorkerAssignment.updateMany({
        where: { id: { in: droppedIds } },
        data: { status: "removed", updated_at: new Date() },
      });
    }

    // A rate snapshot is only refreshed while the assignment has no recorded
    // sessions; once work exists it stays frozen.
    const keptIds = picks.map(({ id }) => activeByWorker.get(id)?.id).filter((v): v is string => Boolean(v));
    const withSessions = new Set(
      keptIds.length
        ? (
            await tx.workOrderWorkSession.findMany({
              where: { worker_assignment_id: { in: keptIds } },
              select: { worker_assignment_id: true },
              distinct: ["worker_assignment_id"],
            })
          ).map((s) => s.worker_assignment_id)
        : []
    );

    // Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 2/4:
    // per-worker estimate, keyed by worker_profiles.id in the input (a new
    // assignment row's own id doesn't exist yet). A key with no matching pick
    // (stale/unrelated) is simply never read here.
    const notes = input.notes?.trim() || null;
    const toCreate = [];
    for (const { id, role } of picks) {
      const kept = activeByWorker.get(id);
      // Supervisor's Involvement: only a Supervisor row holds one (DB check);
      // left out of the input = the saved value stays. Supervision Only adds
      // no worker-hour requirement (no estimate) and is refused while the
      // Supervisor has work recorded — recorded time is corrected through the
      // existing time workflows, never deleted here.
      const involvement = role === "Supervisor" ? (input.supervisorInvolvement ?? kept?.supervisor_involvement ?? null) : null;
      const supervisionOnly = involvement === "supervision_only";
      if (supervisionOnly && kept) {
        const recorded = await tx.workOrderWorkSession.findFirst({
          where: { worker_assignment_id: kept.id, status: { not: "Cancelled" } },
          select: { id: true },
        });
        if (recorded) throw new AppError(SUPERVISION_ONLY_HAS_TIME, { code: "WORKFLOW_ERROR" });
      }
      const estimated_hours = supervisionOnly ? null : (input.estimatedHoursByWorkerId?.[id] ?? null);
      if (kept) {
        await tx.workOrderWorkerAssignment.update({
          where: { id: kept.id },
          data: {
            worker_role: role,
            notes,
            estimated_hours,
            supervisor_involvement: involvement,
            updated_at: new Date(),
            ...(withSessions.has(kept.id) ? {} : { hourly_rate_snapshot: workerById.get(id)!.hourly_rate }),
          },
        });
      } else if (!finishedWorkerIds.has(id)) {
        toCreate.push({
          work_order_id: input.workOrderId,
          worker_id: id,
          worker_role: role,
          hourly_rate_snapshot: workerById.get(id)!.hourly_rate,
          assigned_by: context.userId,
          notes,
          estimated_hours,
          supervisor_involvement: involvement,
        });
      }
    }
    if (toCreate.length > 0) {
      await tx.workOrderWorkerAssignment.createMany({ data: toCreate });
    }
    // The Job Card now has workers (a Supervisor alone is not): a "No Workers Required" confirmation (if
    // any) is superseded, never deleted.
    if (picks.some((p) => p.role !== "Supervisor")) {
      await supersedeRequirementConfirmation(tx, input.workOrderId, "workers", context.userId, "Workers assigned");
    }

    return {
      workOrderId: wo.id,
      workOrderNumber: wo.work_order_number,
      createdBy: wo.created_by,
      assigneeNames: picks.map(({ id, role }) => `${workerById.get(id)!.name} (${role})`).join(", "),
      supervisorInvolvement: input.supervisorInvolvement ?? null,
    };
  });

  const recipients = await resolveRecipientsSafely("workerRoster.notify.recipients", () =>
    withBackendTransaction(context.userId, async (tx) => {
      const roleIds = await getActiveUserIdsByRoleSlugs(tx, ["maintenance_manager"]);
      return dedupeRecipients([result.createdBy, ...roleIds], context.userId);
    })
  );

  await Promise.all([
    recipients.length
      ? notifyWorkflowEvent({
          eventKey: "job_card.assignment_updated",
          entityType: "work_order",
          entityId: result.workOrderId,
          actorId: context.userId,
          recipientUserIds: recipients,
          category: "Work Orders",
          title: "Internal Team assignment updated",
          message: `${result.workOrderNumber ?? "A Job Card"}'s Internal Team was updated: ${result.assigneeNames}.`,
          metadata: { job_card_number: result.workOrderNumber ?? "Job Card", assignee_name: result.assigneeNames },
          actionUrl: `/maintenance/work-orders/${result.workOrderId}`,
        })
      : Promise.resolve([]),
    writeAuditLog({
      actorId: context.userId,
      action: "work_order.assignment_updated",
      entityType: "work_order",
      entityId: result.workOrderId,
      summary: `Internal Team roster updated for ${result.workOrderNumber ?? "work order"}`,
      metadata: { assignees: result.assigneeNames, supervisor_involvement: result.supervisorInvolvement },
    }),
    emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_ASSIGNMENT_UPDATED, result.workOrderId, context.userId),
  ]);

  return result;
}
