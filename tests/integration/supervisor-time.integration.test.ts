// Supervisor work time against a REAL, DISPOSABLE PostgreSQL database: an
// assigned Supervisor has the same time recording as any worker (timer,
// manual entry by Data Entry, Manager Add / Edit Hours), counted once in
// totals and cost at the Supervisor's own rate; an overseeing Supervisor
// with no time still never holds up closure; roles and locks unchanged.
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
const sessions = await import("@/lib/backend/work-orders/work-sessions");
const corrections = await import("@/lib/backend/work-orders/work-time-corrections");
const hours = await import("@/lib/backend/work-orders/manager-work-hours");
const { getWorkOrderLaborSummary } = await import("@/lib/work-orders/work-session-totals");
const { countedWorkers, supervisorsFirst } = await import("@/lib/work-orders/closure-readiness");

type Ctx = Parameters<typeof sessions.startWorkSession>[0];
const RUN = `SUP-${Date.now()}`;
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

describe("Supervisor work time (disposable DB)", () => {
  let manager: Ctx;
  let dataEntry: Ctx;

  before(async () => {
    manager = await contextFor("maintenance_manager");
    dataEntry = await contextFor("maintenance_data_entry");
  });

  after(async () => {
    if (workOrderIds.length) {
      const w = { work_order_id: { in: workOrderIds } };
      await prisma.workSessionTimeCorrection.deleteMany({ where: w });
      await prisma.workOrderWorkSession.deleteMany({ where: w });
      await prisma.workOrderWorkerAssignment.deleteMany({ where: w });
      await prisma.audit_logs.deleteMany({ where: { entity_id: { in: workOrderIds } } });
      await prisma.notifications.deleteMany({ where: { entity_id: { in: workOrderIds } } }).catch(() => {});
      await prisma.work_orders.deleteMany({ where: { id: { in: workOrderIds } } });
    }
    if (workerIds.length) await prisma.workerProfile.deleteMany({ where: { id: { in: workerIds } } });
    await prisma.$disconnect();
  });

  // A Job Card with a Supervisor (rate 2.500) and a Technician (rate 1.000).
  async function team(status = "In Progress") {
    const wo = await prisma.work_orders.create({ data: { ordered_by: RUN, created_by: dataEntry.userId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status } });
    workOrderIds.push(wo.id);
    const add = async (role: string, rate: number) => {
      const w = await prisma.workerProfile.create({ data: { name: `${RUN} ${role} ${workerIds.length}`, worker_type: role }, select: { id: true } });
      workerIds.push(w.id);
      return prisma.workOrderWorkerAssignment.create({ data: { work_order_id: wo.id, worker_id: w.id, worker_role: role, hourly_rate_snapshot: rate, status: "active" } });
    };
    const tech = await add("Technician", 1);
    const sup = await add("Supervisor", 2.5);
    return { wo, sup, tech };
  }
  const io = (woId: string, assignmentId: string) => ({ workOrderId: woId, workerAssignmentId: assignmentId });

  it("Supervisor: Start, Pause, Resume and Finish like any worker", async () => {
    const t = await team();
    await sessions.startWorkSession(dataEntry, io(t.wo.id, t.sup.id));
    await sessions.pauseWorkSession(dataEntry, io(t.wo.id, t.sup.id));
    await sessions.startWorkSession(dataEntry, io(t.wo.id, t.sup.id)); // Resume
    await sessions.finishWorkSession(dataEntry, io(t.wo.id, t.sup.id));
    const rows = await prisma.workOrderWorkSession.findMany({ where: { worker_assignment_id: t.sup.id }, orderBy: { started_at: "asc" } });
    assert.deepEqual(rows.map((r) => r.status), ["Paused", "Completed"]);
    assert.equal((await prisma.workOrderWorkerAssignment.findUniqueOrThrow({ where: { id: t.sup.id } })).status, "finished");
    assert.ok(rows.every((r) => Number(r.hourly_rate_snapshot) === 2.5), "the Supervisor's own rate");
  });

  it("Data Entry enters Supervisor time manually (no reason needed; flagged for review)", async () => {
    const t = await team();
    const fields = { startDate: day(-3), startTime: "", endDate: day(-2), endTime: "", actualHours: "6", submissionId: randomUUID(), workerAssignmentId: t.sup.id };
    const r = await corrections.recordManualWorkTime(dataEntry, { ...fields, reason: "" });
    assert.equal(r.minutes, 360);
    const row = await prisma.workSessionTimeCorrection.findUniqueOrThrow({ where: { id: r.entryId } });
    assert.equal(row.review_required, true);
  });

  it("Manager adds hours for a Supervisor with none, then edits them; Data Entry cannot", async () => {
    const t = await team();
    await assert.rejects(
      hours.setWorkerHoursByManager(dataEntry, { workerAssignmentId: t.sup.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 150 } }),
      /Only the Maintenance Manager/
    );
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: t.sup.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 150 } });
    const [s] = await prisma.workOrderWorkSession.findMany({ where: { worker_assignment_id: t.sup.id } });
    assert.equal(s.duration_minutes, 150);
    assert.equal(Number(s.calculated_amount), 6.25, "2.5 h × 2.500");
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: t.sup.id, submissionId: randomUUID(), expectedTotalMinutes: 150, changes: [{ sessionId: s.id, minutes: 120, expectedMinutes: 150 }], add: null });
    const after = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: s.id } });
    assert.equal(after.duration_minutes, 120);
    assert.equal(Number(after.calculated_amount), 5);
    assert.equal(await prisma.workSessionTimeCorrection.count({ where: { work_session_id: s.id, entry_kind: "manager_adjustment" } }), 2, "history kept");
  });

  it("totals and cost count the Supervisor exactly once, at the Supervisor's rate; Supervisor listed first", async () => {
    const t = await team();
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: t.sup.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 120 } });
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: t.tech.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 180 } });
    const summary = await getWorkOrderLaborSummary(prisma, t.wo.id);
    assert.equal(summary.total_minutes, 300, "2 h + 3 h");
    assert.equal(summary.total_amount, 8, "2 h × 2.500 + 3 h × 1.000");
    assert.equal(summary.workers.length, 2, "one row each, no duplicate assignment");
    assert.equal(supervisorsFirst(summary.workers)[0].worker_role, "Supervisor");
  });

  it("an overseeing Supervisor (no time) never holds up closure; one with time counts", async () => {
    const t = await team();
    let summary = await getWorkOrderLaborSummary(prisma, t.wo.id);
    assert.deepEqual(countedWorkers(summary.workers).map((w) => w.worker_role), ["Technician"]);
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: t.sup.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 60 } });
    summary = await getWorkOrderLaborSummary(prisma, t.wo.id);
    assert.equal(countedWorkers(summary.workers).length, 2);
  });

  it("closed Job Card: Supervisor time is locked for everyone", async () => {
    const t = await team("Closed");
    await assert.rejects(sessions.startWorkSession(dataEntry, io(t.wo.id, t.sup.id)), /closed/i);
    await assert.rejects(
      hours.setWorkerHoursByManager(manager, { workerAssignmentId: t.sup.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 60 } }),
      /closed/i
    );
    assert.equal(await prisma.workOrderWorkSession.count({ where: { worker_assignment_id: t.sup.id } }), 0);
  });
});
