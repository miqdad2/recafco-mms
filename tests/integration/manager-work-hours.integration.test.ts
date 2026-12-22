// Manager Working Hours against a REAL, DISPOSABLE PostgreSQL database: the
// Maintenance Manager adds / edits / corrects a worker's effective hours
// directly (no reason, no invented times), also while closure is requested;
// history and audit keep every value; totals count each period once; other
// roles are refused; stale approvals and concurrent edits are refused.
// Refuses to run unless DATABASE_URL names a database ending in "_test".
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? "").pathname.replace(/^\//, "");
  } catch {
    return "";
  }
})();
if (!dbName.endsWith("_test")) {
  throw new Error(`Refusing to run: DATABASE_URL must point at a disposable *_test database (got "${dbName || "unset"}").`);
}

const { prisma } = await import("@/lib/db/prisma");
const hours = await import("@/lib/backend/work-orders/manager-work-hours");
const corrections = await import("@/lib/backend/work-orders/work-time-corrections");
const sessionsApi = await import("@/lib/backend/work-orders/work-sessions");
const service = await import("@/lib/backend/work-orders/service");
const requirements = await import("@/lib/backend/work-orders/closure-requirements");
const { getWorkOrderLaborSummary, getSessionsForAssignment } = await import("@/lib/work-orders/work-session-totals");
const { workPeriodSource } = await import("@/lib/work-orders/work-time-correction-rules");

type Ctx = Parameters<typeof hours.setWorkerHoursByManager>[0];
const RUN = `${Date.now()}`.slice(-6);
const workOrderIds: string[] = [];
const workerIds: string[] = [];

async function contextFor(slug: string): Promise<Ctx> {
  const profile = await prisma.profiles.findFirst({ where: { is_active: true, roles: { slug } }, include: { roles: { include: { role_permissions: { include: { permissions: true } } } } } });
  assert.ok(profile, `an active ${slug} profile is required`);
  return {
    userId: profile.id,
    profile: { id: profile.id, full_name: profile.full_name, can_view_costs: slug === "super_admin", is_active: true },
    role: { id: profile.roles!.id, name: profile.roles!.name, slug: profile.roles!.slug },
    permissions: profile.roles!.role_permissions.map((r) => r.permissions.key),
    overrides: [],
  } as unknown as Ctx;
}

const day = (offset: number) => new Date(Date.now() + 3 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);
const at = (d: string, t: string) => new Date(`${d}T${t}:00+03:00`);

describe("Manager Working Hours (disposable DB)", () => {
  let manager: Ctx;
  let admin: Ctx;
  let dataEntry: Ctx;
  let creator: string;

  before(async () => {
    manager = await contextFor("maintenance_manager");
    admin = await contextFor("super_admin");
    dataEntry = await contextFor("maintenance_data_entry");
    creator = dataEntry.userId;
  });

  after(async () => {
    if (workOrderIds.length) {
      await prisma.approvals.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
      await prisma.workSessionTimeCorrection.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
      await prisma.workOrderWorkSession.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
      await prisma.jobCardRequirementConfirmation.deleteMany({ where: { work_order_id: { in: workOrderIds } } }).catch(() => {});
      await prisma.workOrderWorkerAssignment.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
      await prisma.audit_logs.deleteMany({ where: { entity_id: { in: workOrderIds } } });
      await prisma.notifications.deleteMany({ where: { entity_id: { in: workOrderIds } } }).catch(() => {});
      await prisma.work_orders.deleteMany({ where: { id: { in: workOrderIds } } }).catch(() => {});
    }
    if (workerIds.length) await prisma.workerProfile.deleteMany({ where: { id: { in: workerIds } } }).catch(() => {});
    await prisma.$disconnect();
  });

  async function jobCard(status = "In Progress") {
    const row = await prisma.work_orders.create({ data: { ordered_by: `MgrHours ${RUN}`, created_by: creator, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status } });
    workOrderIds.push(row.id);
    return row;
  }
  async function worker(workOrderId: string, rate = 2) {
    const w = await prisma.workerProfile.create({ data: { name: `MgrHours ${RUN}-${workerIds.length}`, worker_type: "Technician" }, select: { id: true } });
    workerIds.push(w.id);
    const a = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: workOrderId, worker_id: w.id, worker_role: "Technician", hourly_rate_snapshot: rate, status: "active" } });
    return { workerId: w.id, assignmentId: a.id };
  }
  async function session(workOrderId: string, a: { workerId: string; assignmentId: string }, p: { start: Date; end: Date; minutes: number; manual?: boolean; span?: boolean; status?: string }) {
    return prisma.workOrderWorkSession.create({
      data: {
        work_order_id: workOrderId, worker_assignment_id: a.assignmentId, worker_id: a.workerId, started_at: p.start,
        stopped_at: p.status === "Active" ? null : p.end, status: p.status ?? "Completed", hourly_rate_snapshot: 2,
        duration_minutes: p.minutes, calculated_amount: (p.minutes / 60) * 2, is_manual_entry: p.manual ?? false,
        start_time_known: !p.span, end_time_known: !p.span, period_is_span: p.span ?? false,
      },
    });
  }
  const set = (ctx: Ctx, assignmentId: string, expectedTotalMinutes: number, changes: { sessionId: string; minutes: number; expectedMinutes: number }[], add: { date: string; minutes: number } | null = null, submissionId = randomUUID()) =>
    hours.setWorkerHoursByManager(ctx, { workerAssignmentId: assignmentId, submissionId, expectedTotalMinutes, changes, add });

  it("adds hours for a worker with no time yet (no reason); cost from the stored rate; history + audit", async () => {
    const wo = await jobCard();
    const a = await worker(wo.id, 3);
    const r = await set(manager, a.assignmentId, 0, [], { date: day(-1), minutes: 150 });
    assert.equal(r.previousTotalMinutes, 0);
    assert.equal(r.newTotalMinutes, 150);
    const [s] = await prisma.workOrderWorkSession.findMany({ where: { worker_assignment_id: a.assignmentId } });
    assert.equal(s.duration_minutes, 150);
    assert.equal(Number(s.calculated_amount), 7.5, "2.5 h × 3.000 KWD");
    assert.equal(s.duration_source, "manager_adjustment");
    assert.equal(s.is_manual_entry, true);
    assert.equal(s.period_is_span, true);
    assert.equal(s.started_at.toISOString(), at(day(-1), "00:00").toISOString());
    const history = await prisma.workSessionTimeCorrection.findFirstOrThrow({ where: { work_session_id: s.id } });
    assert.equal(history.entry_kind, "manager_adjustment");
    assert.equal(history.original_duration_minutes, null);
    assert.equal(history.corrected_duration_minutes, 150);
    assert.equal(history.requested_by, manager.userId);
    const audit = await prisma.audit_logs.findFirstOrThrow({ where: { entity_id: wo.id, action: "work_order.worker_hours_adjusted" } });
    const meta = audit.metadata as Record<string, unknown>;
    assert.equal(audit.actor_id, manager.userId);
    assert.equal(meta.correction_source, "manager_adjustment");
    assert.equal(meta.job_card_number, wo.work_order_number);
    assert.equal(meta.worker_id, a.workerId);
    assert.equal(meta.changed_by_role, "maintenance_manager");
    assert.equal(meta.previous_total_minutes, 0);
    assert.equal(meta.new_total_minutes, 150);
    assert.equal(meta.difference_minutes, 150);
    const summary = await getWorkOrderLaborSummary(prisma, wo.id);
    assert.equal(summary.total_minutes, 150);
    assert.equal(summary.total_amount, 7.5);
  });

  it("corrects a 0-minute timer period to 2 h 30 min; recorded times kept, first values kept", async () => {
    const wo = await jobCard();
    const a = await worker(wo.id);
    const zero = await session(wo.id, a, { start: at(day(-2), "08:00"), end: at(day(-2), "08:00"), minutes: 0 });
    await set(manager, a.assignmentId, 0, [{ sessionId: zero.id, minutes: 150, expectedMinutes: 0 }]);
    const s = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: zero.id } });
    assert.equal(s.duration_minutes, 150);
    assert.equal(Number(s.calculated_amount), 5);
    assert.equal(s.started_at.toISOString(), zero.started_at.toISOString(), "start unchanged");
    assert.equal(s.stopped_at?.toISOString(), zero.stopped_at?.toISOString(), "stop unchanged");
    assert.equal(s.original_duration_minutes, 0);
    assert.equal(s.original_started_at?.toISOString(), zero.started_at.toISOString());
    assert.equal(s.duration_source, "manager_adjustment");
    assert.equal(s.edited_by, manager.userId);
    const [row] = await getSessionsForAssignment(a.assignmentId);
    assert.equal(workPeriodSource(row), "Manager Adjustment");
    const view = await corrections.getTimeCorrectionsForWorkOrder(prisma, wo.id, { userId: manager.userId, canViewCosts: true });
    assert.equal(view[0].kind, "manager_adjustment");
    assert.equal(view[0].originalMinutes, 0);
    assert.equal(view[0].correctedMinutes, 150);
  });

  it("edits Data Entry's manual hours without a reason; a later Data Entry change still needs one and resets the source", async () => {
    const wo = await jobCard();
    const a = await worker(wo.id);
    const entry = await corrections.recordManualWorkTime(dataEntry, {
      startDate: day(-4), startTime: "", endDate: day(-2), endTime: "", actualHours: "9", reason: "Timer not used",
      submissionId: randomUUID(), workerAssignmentId: a.assignmentId,
    });
    await set(admin, a.assignmentId, 540, [{ sessionId: entry.sessionId, minutes: 480, expectedMinutes: 540 }]);
    let s = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: entry.sessionId } });
    assert.equal(s.duration_minutes, 480);
    assert.equal(s.original_duration_minutes, 540);
    await assert.rejects(
      corrections.changeManualWorkTime(dataEntry, { startDate: day(-4), startTime: "", endDate: day(-2), endTime: "", actualHours: "7", reason: "", submissionId: randomUUID(), sessionId: entry.sessionId }),
      /reason/
    );
    await corrections.changeManualWorkTime(dataEntry, { startDate: day(-4), startTime: "", endDate: day(-2), endTime: "", actualHours: "7", reason: "Supervisor confirmed 7 h", submissionId: randomUUID(), sessionId: entry.sessionId });
    s = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: entry.sessionId } });
    assert.equal(s.duration_minutes, 420);
    assert.equal(s.duration_source, "recorded");
  });

  it("multiple periods: edits one, adds one, leaves the rest; total counts each period once", async () => {
    const wo = await jobCard();
    const a = await worker(wo.id);
    const p1 = await session(wo.id, a, { start: at(day(-3), "08:00"), end: at(day(-3), "10:00"), minutes: 120 });
    const p2 = await session(wo.id, a, { start: at(day(-2), "08:00"), end: at(day(-2), "09:00"), minutes: 60 });
    const r = await set(manager, a.assignmentId, 180, [{ sessionId: p2.id, minutes: 90, expectedMinutes: 60 }], { date: day(-1), minutes: 30 });
    assert.equal(r.newTotalMinutes, 240);
    assert.equal((await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: p1.id } })).duration_minutes, 120, "untouched");
    const summary = await getWorkOrderLaborSummary(prisma, wo.id);
    assert.equal(summary.total_minutes, 240);
    assert.equal(summary.total_amount, 8);
  });

  it("works while closure is requested; a stale Closure Review cannot be approved; a fresh one can; then Closed is locked", async () => {
    const wo = await jobCard();
    const a = await worker(wo.id);
    const p = await session(wo.id, a, { start: at(day(-2), "08:00"), end: at(day(-2), "08:00"), minutes: 0 });
    await prisma.workOrderWorkerAssignment.update({ where: { id: a.assignmentId }, data: { status: "finished" } });
    await requirements.confirmRequirementNotRequired(admin, { workOrderId: wo.id, requirement: "materials" });
    await prisma.work_orders.update({ where: { id: wo.id }, data: { status: "Closure Requested" } });
    await prisma.approvals.create({ data: { work_order_id: wo.id, status: "Closure Requested", decided_by: creator } });

    const opened = await hours.getWorkTimeFingerprint(prisma, wo.id);
    await set(manager, a.assignmentId, 0, [{ sessionId: p.id, minutes: 120, expectedMinutes: 0 }]);
    assert.equal((await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: p.id } })).duration_minutes, 120);

    await assert.rejects(service.approveJobCardClosure(manager, wo.id, undefined, { expectedTimeFingerprint: opened }), /working hours have changed/);
    assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).status, "Closure Requested");
    const fresh = await hours.getWorkTimeFingerprint(prisma, wo.id);
    await service.approveJobCardClosure(manager, wo.id, undefined, { expectedTimeFingerprint: fresh });
    assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).status, "Closed");

    await assert.rejects(set(manager, a.assignmentId, 120, [{ sessionId: p.id, minutes: 60, expectedMinutes: 120 }]), /closed/);
    assert.equal((await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: p.id } })).duration_minutes, 120, "closed record unchanged");
  });

  it("only the Maintenance Manager / Super Admin may use it", async () => {
    const wo = await jobCard();
    const a = await worker(wo.id);
    for (const slug of ["maintenance_data_entry", "maintenance_engineer", "technician", "store_keeper"]) {
      const ctx = await contextFor(slug);
      await assert.rejects(set(ctx, a.assignmentId, 0, [], { date: day(-1), minutes: 60 }), /Only the Maintenance Manager/, slug);
    }
    assert.equal(await prisma.workOrderWorkSession.count({ where: { worker_assignment_id: a.assignmentId } }), 0);
  });

  it("overlapping dates are a warning for added hours; timer periods keep strict overlap checks", async () => {
    const other = await jobCard();
    const wo = await jobCard();
    const a = await worker(wo.id);
    const onOther = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: other.id, worker_id: a.workerId, worker_role: "Technician", hourly_rate_snapshot: 2, status: "active" } });
    await session(other.id, { workerId: a.workerId, assignmentId: onOther.id }, { start: at(day(-1), "08:00"), end: at(day(-1), "12:00"), minutes: 240 });
    const r = await set(manager, a.assignmentId, 0, [], { date: day(-1), minutes: 300 });
    assert.deepEqual(r.overlapJobCards, [other.work_order_number ?? "another Job Card"]);
    assert.equal(r.newTotalMinutes, 300);
    // Strict: a timer-style period on the same hours is still refused.
    await assert.rejects(
      sessionsApi.addManualTimeEntry(manager, { workOrderId: wo.id, workerAssignmentId: a.assignmentId, startedAt: `${day(-1)}T09:00`, stoppedAt: `${day(-1)}T11:00` }),
      /.+/
    );
  });

  it("concurrent or stale edits never silently overwrite; a repeated save is applied once", async () => {
    const wo = await jobCard();
    const a = await worker(wo.id);
    const p = await session(wo.id, a, { start: at(day(-2), "08:00"), end: at(day(-2), "12:00"), minutes: 240 });
    const results = await Promise.allSettled([
      set(manager, a.assignmentId, 240, [{ sessionId: p.id, minutes: 200, expectedMinutes: 240 }]),
      set(admin, a.assignmentId, 240, [{ sessionId: p.id, minutes: 300, expectedMinutes: 240 }]),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "exactly one wins");
    const loser = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.match(String(loser.reason?.message), /changed by someone else/);
    const now = (await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: p.id } })).duration_minutes;
    assert.ok(now === 200 || now === 300);
    // Stale total
    await assert.rejects(set(manager, a.assignmentId, 240, [], { date: day(-1), minutes: 30 }), /changed by someone else/);
    // Same submission twice: one change
    const submission = randomUUID();
    await set(manager, a.assignmentId, now, [], { date: day(-1), minutes: 30 }, submission);
    const again = await set(manager, a.assignmentId, now, [], { date: day(-1), minutes: 30 }, submission);
    assert.equal(again.alreadySaved, true);
    assert.equal(await prisma.workOrderWorkSession.count({ where: { worker_assignment_id: a.assignmentId } }), 2);
  });

  it("validation: running timer, more than 24 h a day, future date, nothing changed", async () => {
    const wo = await jobCard();
    const a = await worker(wo.id);
    const p = await session(wo.id, a, { start: at(day(-2), "08:00"), end: at(day(-2), "09:00"), minutes: 60 });
    await assert.rejects(set(manager, a.assignmentId, 60, [{ sessionId: p.id, minutes: 24 * 60 + 1, expectedMinutes: 60 }]), /more than 24 hours/);
    await assert.rejects(set(manager, a.assignmentId, 60, [], { date: day(1), minutes: 60 }), /future/);
    await assert.rejects(set(manager, a.assignmentId, 60, [{ sessionId: p.id, minutes: 60, expectedMinutes: 60 }]), /Nothing was changed/);
    await session(wo.id, a, { start: new Date(), end: new Date(), minutes: 0, status: "Active" });
    await assert.rejects(set(manager, a.assignmentId, 60, [{ sessionId: p.id, minutes: 30, expectedMinutes: 60 }]), /timer is running/);
    assert.equal((await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: p.id } })).duration_minutes, 60);
  });
});
