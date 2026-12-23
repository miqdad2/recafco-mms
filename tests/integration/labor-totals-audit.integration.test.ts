// Labor totals audit against a REAL, DISPOSABLE PostgreSQL database: every
// reader of worker time (Job Card summary, bulk summary, print cost summary,
// Worker Workload print report) agrees with independently calculated totals,
// Supervisor time is counted exactly once, cancelled periods count neither
// time nor cost, and per-worker rounding never drifts the Job Card total.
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
const { getWorkOrderLaborSummary, getWorkOrderLaborSummariesBulk } = await import("@/lib/work-orders/work-session-totals");
const { getJobCardCostSummary } = await import("@/lib/work-orders/job-card-cost-summary");
const { getTechnicianWorkloadPrintReport } = await import("@/lib/reports/print-reports");
const { countedWorkers } = await import("@/lib/work-orders/closure-readiness");

type Ctx = Parameters<typeof sessions.startWorkSession>[0];
const RUN = `LTA-${Date.now()}`;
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
const today = day(0);

describe("Labor totals audit (disposable DB)", () => {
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

  async function jobCard(team: { role: string; rate: number }[]) {
    const wo = await prisma.work_orders.create({
      data: { ordered_by: RUN, created_by: dataEntry.userId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: "In Progress", date_of_order: new Date(`${today}T08:00:00Z`) },
    });
    workOrderIds.push(wo.id);
    const out = [];
    for (const t of team) {
      // Profile rate deliberately different from the frozen assignment rate.
      const w = await prisma.workerProfile.create({ data: { name: `${RUN} ${t.role} ${workerIds.length}`, worker_type: t.role, hourly_rate: 99 }, select: { id: true } });
      workerIds.push(w.id);
      out.push(await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: wo.id, worker_id: w.id, worker_role: t.role, hourly_rate_snapshot: t.rate, status: "active" } }));
    }
    return { wo, a: out };
  }
  const manual = (assignmentId: string, actualHours: string, offset: number) => ({
    startDate: day(offset), startTime: "", endDate: day(offset), endTime: "", actualHours, reason: "", submissionId: randomUUID(), workerAssignmentId: assignmentId,
  });

  it("brief example: Supervisor 2 h × 2.500 + Technician 3 h × 1.750 + Helper 4 h × 0.750 = 9 h / 13.250 KWD, everywhere", async () => {
    const { wo, a } = await jobCard([{ role: "Supervisor", rate: 2.5 }, { role: "Technician", rate: 1.75 }, { role: "Helper/Labor", rate: 0.75 }]);
    const [sup, tech, helper] = a;
    // Supervisor: Data Entry entered 3 h, the Manager adjusted it to 2 h (adjusted value only).
    const supEntry = await corrections.recordManualWorkTime(dataEntry, manual(sup.id, "3", -3));
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: sup.id, submissionId: randomUUID(), expectedTotalMinutes: 180, changes: [{ sessionId: supEntry.sessionId, minutes: 120, expectedMinutes: 180 }], add: null });
    // Technician: Data Entry manual entry over two dates — 1.5 h + 1.5 h (multi-session).
    await corrections.recordManualWorkTime(dataEntry, manual(tech.id, "1.5", -5));
    await corrections.recordManualWorkTime(dataEntry, manual(tech.id, "1.5", -4));
    // Helper: 4 h by the Manager, plus 1 h entered then cancelled (must count nowhere).
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: helper.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-2), minutes: 240 } });
    const extra = await corrections.recordManualWorkTime(dataEntry, manual(helper.id, "1", -6));
    await sessions.cancelWorkSession(manager, { sessionId: extra.sessionId, correctionReason: "Entered on the wrong Job Card" });

    // Independently calculated expectation.
    const expected = { minutes: 120 + 180 + 240, cost: 2 * 2.5 + 3 * 1.75 + 4 * 0.75 };
    assert.equal(expected.cost, 13.25);

    const single = await getWorkOrderLaborSummary(prisma, wo.id);
    assert.equal(single.total_minutes, expected.minutes);
    assert.equal(single.total_hours, 9);
    assert.equal(single.total_amount, 13.25);
    const byRole = Object.fromEntries(single.workers.map((w) => [w.worker_role, w]));
    assert.equal(byRole.Supervisor.total_minutes, 120, "Supervisor: the adjusted hours, never 3 h + 2 h");
    assert.equal(byRole.Supervisor.total_amount, 5);
    assert.equal(byRole.Technician.total_amount, 5.25);
    assert.equal(byRole["Helper/Labor"].total_minutes, 240, "cancelled period excluded");
    assert.equal(byRole["Helper/Labor"].total_amount, 3);
    assert.equal(byRole.Supervisor.hourly_rate_snapshot, 2.5, "frozen rate, not the profile's 99");

    const bulk = (await getWorkOrderLaborSummariesBulk(prisma, [wo.id])).get(wo.id)!;
    assert.equal(bulk.total_minutes, single.total_minutes);
    assert.equal(bulk.total_amount, single.total_amount);

    const cost = await getJobCardCostSummary(admin, wo.id, []);
    assert.ok(cost);
    assert.equal(cost.totalActualHours, 9);
    assert.equal(cost.directLaborCostTotal, 13.25);
    assert.deepEqual(cost.workers.map((w) => w.role).sort(), ["Helper/Labor", "Supervisor", "Technician"]);
    assert.equal(cost.workers.find((w) => w.role === "Supervisor")!.directLaborCost, 5);
    assert.equal(await getJobCardCostSummary(dataEntry, wo.id, []), null, "no cost figures for Data Entry");

    // Database truth: stored values of non-cancelled periods.
    const rows = await prisma.workOrderWorkSession.findMany({ where: { work_order_id: wo.id } });
    const live = rows.filter((r) => r.status !== "Cancelled");
    assert.equal(live.reduce((n, r) => n + r.duration_minutes, 0), expected.minutes);
    assert.equal(Math.round(live.reduce((n, r) => n + Number(r.calculated_amount), 0) * 1000) / 1000, 13.25);
    assert.equal(rows.length - live.length, 1, "one cancelled period kept for audit");
  });

  it("Worker Workload print report: Supervisor included; cancelled period counts neither hours nor cost", async () => {
    const { a } = await jobCard([{ role: "Supervisor", rate: 2 }]);
    const entry = await corrections.recordManualWorkTime(dataEntry, manual(a[0].id, "2", -2));
    const wrong = await corrections.recordManualWorkTime(dataEntry, manual(a[0].id, "5", -1));
    await sessions.cancelWorkSession(manager, { sessionId: wrong.sessionId, correctionReason: "Duplicate entry" });
    assert.ok(entry.sessionId);
    const report = await getTechnicianWorkloadPrintReport({ from: day(-1), to: day(1), workerId: a[0].worker_id }, true);
    const row = report.rows.find((r) => r.id === a[0].worker_id)!;
    assert.equal(row.worker_type, "Supervisor");
    assert.equal(row.totalHours, 2);
    assert.equal(row.laborCost, 4, "was 14 before the fix (cancelled 5 h × 2.000 added to cost)");
    assert.equal(row.assignedJobCards, 1);
    const hidden = await getTechnicianWorkloadPrintReport({ from: day(-1), to: day(1), workerId: a[0].worker_id }, false);
    assert.equal(hidden.rows[0].laborCost, 0);
  });

  it("rounding: three workers × 20 min — Job Card total 1.00 h in every summary (no 0.99 h drift)", async () => {
    const { wo, a } = await jobCard([{ role: "Supervisor", rate: 1.333 }, { role: "Technician", rate: 1.333 }, { role: "Helper/Labor", rate: 1.333 }]);
    for (const x of a) {
      await hours.setWorkerHoursByManager(manager, { workerAssignmentId: x.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 20 } });
    }
    const single = await getWorkOrderLaborSummary(prisma, wo.id);
    assert.deepEqual(single.workers.map((w) => w.total_hours), [0.33, 0.33, 0.33]);
    assert.equal(single.total_hours, 1);
    const cost = (await getJobCardCostSummary(admin, wo.id, []))!;
    assert.equal(cost.totalActualHours, 1, "print Labor Cost Summary total (was 0.99)");
    // KWD: each period priced from its own minutes at 3 decimals; the total is their sum.
    const rows = await prisma.workOrderWorkSession.findMany({ where: { work_order_id: wo.id } });
    assert.ok(rows.every((r) => Number(r.calculated_amount) === 0.444));
    assert.equal(single.total_amount, 1.332);
  });

  it("Supervisor with no time: listed with 0 h / 0.000 KWD, no invented time, does not hold up readiness", async () => {
    const { wo } = await jobCard([{ role: "Supervisor", rate: 3 }, { role: "Technician", rate: 1 }]);
    const s = await getWorkOrderLaborSummary(prisma, wo.id);
    const sup = s.workers.find((w) => w.worker_role === "Supervisor")!;
    assert.equal(sup.total_minutes, 0);
    assert.equal(sup.total_amount, 0);
    assert.equal(s.total_amount, 0);
    assert.deepEqual(countedWorkers(s.workers).map((w) => w.worker_role), ["Technician"], "overseeing Supervisor not counted for readiness");
    const cost = (await getJobCardCostSummary(admin, wo.id, []))!;
    assert.ok(cost.workers.some((w) => w.role === "Supervisor" && w.actualHours === 0 && w.directLaborCost === 0), "still printed as assigned");
  });

  it("timer: zero-minute period, Manager corrects it; crossing midnight counts real elapsed minutes", async () => {
    const { wo, a } = await jobCard([{ role: "Supervisor", rate: 2 }]);
    await sessions.startWorkSession(dataEntry, { workOrderId: wo.id, workerAssignmentId: a[0].id });
    await sessions.pauseWorkSession(dataEntry, { workOrderId: wo.id, workerAssignmentId: a[0].id });
    const zero = await prisma.workOrderWorkSession.findFirstOrThrow({ where: { worker_assignment_id: a[0].id } });
    assert.equal(zero.duration_minutes, 0);
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: a[0].id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [{ sessionId: zero.id, minutes: 90, expectedMinutes: 0 }], add: null });
    let s = await getWorkOrderLaborSummary(prisma, wo.id);
    assert.equal(s.total_minutes, 90);
    assert.equal(s.total_amount, 3);
    // Data Entry corrects the period to 22:30 → 01:15 the next day (2 h 45 min).
    await corrections.correctRecordedWorkTime(dataEntry, { sessionId: zero.id, correctedStart: `${day(-3)}T22:30`, correctedEnd: `${day(-2)}T01:15`, reason: "", submissionId: randomUUID() });
    s = await getWorkOrderLaborSummary(prisma, wo.id);
    assert.equal(s.total_minutes, 165, "the corrected period replaces the adjusted one; never added together");
    assert.equal(s.total_amount, 5.5);
  });
});
