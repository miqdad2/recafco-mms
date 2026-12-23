// Change Manual Time against a REAL, DISPOSABLE PostgreSQL database: the
// Manager changes hours (and, when needed, dates) without a reason; Data Entry
// still gives one; other roles are refused; history and audit are kept.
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
const { assignInternalTeamRoster } = await import("@/lib/backend/work-orders/worker-roster");
const corrections = await import("@/lib/backend/work-orders/work-time-corrections");
const { getWorkOrderLaborSummary } = await import("@/lib/work-orders/work-session-totals");

type Ctx = Parameters<typeof corrections.changeManualWorkTime>[0];
const RUN = `${Date.now()}`.slice(-6);
const workOrderIds: string[] = [];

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

// Kuwait calendar day, `offset` days from today (UTC+3, no DST).
function day(offset: number) {
  return new Date(Date.now() + 3 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);
}

const fields = (over: Partial<Parameters<typeof corrections.changeManualWorkTime>[1]> = {}) => ({
  startDate: day(-4),
  startTime: "",
  endDate: day(-2),
  endTime: "",
  actualHours: "9",
  reason: "",
  submissionId: randomUUID(),
  ...over,
});

describe("Change Manual Time (disposable DB)", () => {
  let admin: Ctx;
  let manager: Ctx;
  let dataEntry: Ctx;

  before(async () => {
    admin = await contextFor("super_admin");
    manager = await contextFor("maintenance_manager");
    dataEntry = await contextFor("maintenance_data_entry");
  });

  after(async () => {
    if (workOrderIds.length) {
      await prisma.workSessionTimeCorrection.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
      await prisma.workOrderWorkSession.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
      await prisma.workOrderWorkerAssignment.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
      await prisma.audit_logs.deleteMany({ where: { entity_id: { in: workOrderIds } } });
      await prisma.work_orders.deleteMany({ where: { id: { in: workOrderIds } } }).catch(() => {});
      await prisma.workerProfile.deleteMany({ where: { name: { startsWith: `Manual ${RUN}-` } } }).catch(() => {});
    }
    await prisma.$disconnect();
  });

  // A Job Card with one worker and one manual entry (9 h over three days) by Data Entry.
  async function setup() {
    const row = await prisma.work_orders.create({ data: { ordered_by: `ManualChange ${RUN}`, created_by: dataEntry.userId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: "In Progress" } });
    workOrderIds.push(row.id);
    const worker = await prisma.workerProfile.create({ data: { name: `Manual ${RUN}-${workOrderIds.length}`, worker_type: "Technician" }, select: { id: true } });
    await assignInternalTeamRoster(admin, { workOrderId: row.id, technicianIds: [worker.id], helperIds: [], estimatedHoursByWorkerId: {} });
    const assignment = await prisma.workOrderWorkerAssignment.findFirstOrThrow({ where: { work_order_id: row.id, worker_id: worker.id } });
    const entry = await corrections.recordManualWorkTime(dataEntry, { ...fields({ reason: "Timer not used; supervisor confirmed" }), workerAssignmentId: assignment.id });
    const session = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: entry.sessionId } });
    return { workOrderId: row.id, number: row.work_order_number, workerId: worker.id, assignmentId: assignment.id, session };
  }

  it("1/2/5. Manager changes only the hours, with no reason; the dates stay the same", async () => {
    const t = await setup();
    const result = await corrections.changeManualWorkTime(manager, { ...fields({ actualHours: "7.5" }), sessionId: t.session.id });
    assert.equal(result.minutes, 450);
    const after = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: t.session.id } });
    assert.equal(after.started_at.toISOString(), t.session.started_at.toISOString(), "start unchanged");
    assert.equal(after.stopped_at?.toISOString(), t.session.stopped_at?.toISOString(), "end unchanged");
    assert.equal(after.duration_minutes, 450);
    assert.equal(after.original_duration_minutes, 540, "first value kept");
    assert.equal(after.edited_by, manager.userId);
    assert.equal(after.correction_reason, corrections.MANAGER_CHANGE_NO_REASON);

    const row = await prisma.workSessionTimeCorrection.findUniqueOrThrow({ where: { id: result.correctionId } });
    assert.equal(row.requested_by, manager.userId);
    assert.equal(row.reason, corrections.MANAGER_CHANGE_NO_REASON);
    assert.equal(row.original_duration_minutes, 540);
    assert.equal(row.corrected_duration_minutes, 450);
    assert.equal(row.status, "Recorded");

    const audit = await prisma.audit_logs.findFirstOrThrow({ where: { entity_id: t.workOrderId, action: "work_order.manual_time_changed" } });
    const meta = audit.metadata as Record<string, unknown>;
    assert.equal(audit.actor_id, manager.userId);
    assert.ok(audit.created_at instanceof Date);
    assert.equal(meta.original_minutes, 540);
    assert.equal(meta.corrected_minutes, 450);
    assert.equal(meta.worker_id, t.workerId);
    assert.equal(meta.worker_assignment_id, t.assignmentId);
    assert.equal(meta.job_card_number, t.number);
    assert.equal(meta.reason_entered, false);
    assert.equal(meta.original_started_at, t.session.started_at.toISOString());
    assert.equal(meta.corrected_started_at, t.session.started_at.toISOString());
  });

  it("3/4. Manager changes the dates, with optional start / end times", async () => {
    const t = await setup();
    await corrections.changeManualWorkTime(manager, { ...fields({ startDate: day(-5), endDate: day(-3), actualHours: "9" }), sessionId: t.session.id });
    let s = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: t.session.id } });
    assert.equal(s.started_at.toISOString(), new Date(`${day(-5)}T00:00:00+03:00`).toISOString());
    assert.equal(s.start_time_known, false);

    await corrections.changeManualWorkTime(manager, { ...fields({ startDate: day(-5), startTime: "07:30", endDate: day(-5), endTime: "16:00", actualHours: "8" }), sessionId: t.session.id });
    s = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: t.session.id } });
    assert.equal(s.started_at.toISOString(), new Date(`${day(-5)}T07:30:00+03:00`).toISOString());
    assert.equal(s.stopped_at?.toISOString(), new Date(`${day(-5)}T16:00:00+03:00`).toISOString());
    assert.equal(s.start_time_known && s.end_time_known, true);
    assert.equal(s.duration_minutes, 480, "the entered hours are kept, not the 8 h 30 min between the times");
    assert.equal(s.original_duration_minutes, 540, "the very first value is still kept");
  });

  it("existing validation stays: positive hours, not more than the period, not in the future", async () => {
    const t = await setup();
    for (const [over, message] of [
      [{ actualHours: "0" }, /Actual Hours Worked/],
      [{ actualHours: "-2" }, /Actual Hours Worked/],
      [{ actualHours: "abc" }, /Actual Hours Worked/],
      [{ startDate: day(-2), endDate: day(-2), startTime: "08:00", endTime: "10:00", actualHours: "3" }, /more than the time between/],
      [{ endDate: day(1) }, /future/],
      [{ startDate: day(-2), endDate: day(-4) }, /End Date cannot be before/],
    ] as const) {
      await assert.rejects(corrections.changeManualWorkTime(manager, { ...fields(over), sessionId: t.session.id }), message);
    }
    await assert.rejects(corrections.changeManualWorkTime(manager, { ...fields(), sessionId: t.session.id }), /Nothing was changed/);
    // A reason the Manager does type is still checked (crafted request).
    await assert.rejects(corrections.changeManualWorkTime(manager, { ...fields({ actualHours: "8", reason: "ok" }), sessionId: t.session.id }), /reason/);
    const s = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: t.session.id } });
    assert.equal(s.duration_minutes, 540, "nothing saved");
  });

  it("Data Entry changes manual time without a reason (system text stored, flagged for review)", async () => {
    const t = await setup();
    const r = await corrections.changeManualWorkTime(dataEntry, { ...fields({ actualHours: "8" }), sessionId: t.session.id });
    const row = await prisma.workSessionTimeCorrection.findUniqueOrThrow({ where: { id: r.correctionId } });
    assert.equal(row.reason, corrections.DATA_ENTRY_SYSTEM_REASONS.manualChange);
    assert.equal(row.review_required, true);
    // A typed reason (older open form / crafted request) is still kept and checked.
    const r2 = await corrections.changeManualWorkTime(dataEntry, { ...fields({ actualHours: "7", reason: "Supervisor corrected to 7 hours" }), sessionId: t.session.id });
    const row2 = await prisma.workSessionTimeCorrection.findUniqueOrThrow({ where: { id: r2.correctionId } });
    assert.equal(row2.reason, "Supervisor corrected to 7 hours");
  });

  it("7. Roles without the right cannot change manual time", async () => {
    const t = await setup();
    for (const slug of ["maintenance_engineer", "technician", "store_keeper"]) {
      const ctx = await contextFor(slug);
      await assert.rejects(corrections.changeManualWorkTime(ctx, { ...fields({ actualHours: "1" }), sessionId: t.session.id }), /permission/, slug);
    }
    const s = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: t.session.id } });
    assert.equal(s.duration_minutes, 540);
  });

  it("6/8. Other periods and saved reasons are untouched; labour totals follow the change", async () => {
    const t = await setup();
    // A second, separate manual entry for the same worker.
    const second = await corrections.recordManualWorkTime(dataEntry, {
      ...fields({ startDate: day(-1), endDate: day(-1), actualHours: "2", reason: "Second day, no timer" }),
      workerAssignmentId: t.assignmentId,
    });
    const before = await prisma.workSessionTimeCorrection.findMany({ where: { work_order_id: t.workOrderId }, orderBy: { created_at: "asc" } });
    const secondBefore = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: second.sessionId } });
    assert.equal((await getWorkOrderLaborSummary(prisma, t.workOrderId)).total_minutes, 660);

    await corrections.changeManualWorkTime(manager, { ...fields({ actualHours: "6" }), sessionId: t.session.id });

    const secondAfter = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: second.sessionId } });
    assert.deepEqual(secondAfter, secondBefore, "the other period is unchanged");
    const afterRows = await prisma.workSessionTimeCorrection.findMany({ where: { id: { in: before.map((b) => b.id) } }, orderBy: { created_at: "asc" } });
    assert.deepEqual(afterRows.map((r) => r.reason), before.map((r) => r.reason), "saved reasons are kept");
    assert.equal((await getWorkOrderLaborSummary(prisma, t.workOrderId)).total_minutes, 480, "6 h + 2 h");
  });
});
