// Total Estimated Worker Hours (derived from worker estimates) and report
// labor cost (worker time included) against a REAL, DISPOSABLE PostgreSQL
// database. Refuses to run unless DATABASE_URL names a database ending in "_test".
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { register } from "node:module";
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
register("./session-stub-hooks.mjs", import.meta.url);

const { prisma } = await import("@/lib/db/prisma");
const { requireUser } = await import("@/lib/auth/context");
const corrections = await import("@/lib/backend/work-orders/work-time-corrections");
const hours = await import("@/lib/backend/work-orders/manager-work-hours");
const sessions = await import("@/lib/backend/work-orders/work-sessions");
const { assignInternalTeamRoster } = await import("@/lib/backend/work-orders/worker-roster");
const { getCostReport, getWorkOrderReport } = await import("@/lib/reports/data");
const { getTechnicianWorkloadPrintReport, RATES_VARY_LABEL } = await import("@/lib/reports/print-reports");
const { getClosureReviewDetailAction } = await import("@/app/actions/closure-requests");
const { getClosedJobCardDetailAction } = await import("@/app/actions/closed-job-cards");
const { saveJobCardEditAction } = await import("@/app/actions/maintenance");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `RLE-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
const workerIds: string[] = [];
// A date range no other data uses, so report totals are exactly ours.
const IN_RANGE = "2031-01-15";
const OUT_OF_RANGE = "2031-02-20";
const RANGE = { dateFrom: "2031-01-01", dateTo: "2031-01-31" };
// Data Entry sees the Job Cards it created (visibility filter).
let dataEntryId = "";

async function signInAs(slug: string): Promise<Ctx> {
  const user = await prisma.auth_users.findFirst({
    where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } },
    select: { id: true, profile_id: true },
  });
  assert.ok(user, `an active ${slug} account is required`);
  const token = randomBytes(32).toString("hex");
  const s = await prisma.auth_sessions.create({
    data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) },
    select: { id: true },
  });
  sessionIds.push(s.id);
  g.__TEST_SESSION_TOKEN = token;
  return requireUser();
}

const day = (offset: number) => new Date(Date.now() + 3 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);
const manual = (assignmentId: string, actualHours: string, offset: number) => ({
  startDate: day(offset), startTime: "", endDate: day(offset), endTime: "", actualHours, reason: "", submissionId: randomUUID(), workerAssignmentId: assignmentId,
});

async function worker(role: string, profileRate = 99) {
  const w = await prisma.workerProfile.create({ data: { name: `${RUN} ${role} ${workerIds.length}`, worker_type: role, hourly_rate: profileRate }, select: { id: true } });
  workerIds.push(w.id);
  return w.id;
}

async function jobCard(opts: { date?: string; savedEstimate?: number | null; legacyLabor?: number; material?: number; status?: string } = {}) {
  const wo = await prisma.work_orders.create({
    data: {
      ordered_by: RUN, created_by: dataEntryId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: opts.status ?? "In Progress",
      date_of_order: new Date(`${opts.date ?? IN_RANGE}T00:00:00Z`),
      estimated_labor_hours: opts.savedEstimate ?? null,
      total_labor_cost: opts.legacyLabor ?? 0,
      total_material_cost: opts.material ?? 0,
    },
  });
  workOrderIds.push(wo.id);
  return wo;
}

async function assign(workOrderId: string, workerId: string, role: string, rate: number, estimate: number | null) {
  return prisma.workOrderWorkerAssignment.create({
    data: { work_order_id: workOrderId, worker_id: workerId, worker_role: role, hourly_rate_snapshot: rate, status: "active", estimated_hours: estimate },
  });
}

describe("Derived estimate and report labor cost (disposable DB)", () => {
  let manager: Ctx;
  let dataEntry: Ctx;
  let admin: Ctx;
  const briefCard: { id?: string } = {};

  before(async () => {
    dataEntry = await signInAs("maintenance_data_entry");
    dataEntryId = dataEntry.userId;
    admin = await signInAs("super_admin");
    manager = await signInAs("maintenance_manager");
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
    if (sessionIds.length) await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("brief example in Closure Review and the Cost Report: 9 h / 13.250 KWD, estimate 2 + 3 + 4 = 9 h", async () => {
    // Saved figure 3 h (as if typed long ago) — the derived total ignores it.
    const wo = await jobCard({ savedEstimate: 3, material: 1.5 });
    briefCard.id = wo.id;
    const sup = await assign(wo.id, await worker("Supervisor"), "Supervisor", 2.5, 2);
    const tech = await assign(wo.id, await worker("Technician"), "Technician", 1.75, 3);
    const helper = await assign(wo.id, await worker("Helper/Labor"), "Helper/Labor", 0.75, 4);
    // Timer-free mix: manual 3 h adjusted by the Manager to 2 h; manual over two dates; Manager-added 4 h; a cancelled hour.
    const supEntry = await corrections.recordManualWorkTime(dataEntry, manual(sup.id, "3", -3));
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: sup.id, submissionId: randomUUID(), expectedTotalMinutes: 180, changes: [{ sessionId: supEntry.sessionId, minutes: 120, expectedMinutes: 180 }], add: null });
    await corrections.recordManualWorkTime(dataEntry, manual(tech.id, "1.5", -5));
    await corrections.recordManualWorkTime(dataEntry, manual(tech.id, "1.5", -4));
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: helper.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-2), minutes: 240 } });
    const extra = await corrections.recordManualWorkTime(dataEntry, manual(helper.id, "1", -6));
    await sessions.cancelWorkSession(manager, { sessionId: extra.sessionId, correctionReason: "Wrong Job Card" });

    await signInAs("maintenance_manager");
    const review = await getClosureReviewDetailAction(wo.id);
    assert.ok(review);
    assert.equal(review.estimatedHours, 9, "sum of worker estimates, not the saved 3 h");
    assert.equal(review.totalHours, 9);
    assert.equal(review.totalAmount, 13.25);

    const report = await getCostReport(RANGE);
    const row = report.rows.find((r) => r.id === wo.id)!;
    assert.equal(row.worker_labor_hours, "9.00");
    assert.equal(row.worker_labor_cost, "13.250");
    assert.equal(row.legacy_labor_lines_cost, "0.000");
    assert.equal(row.labor_cost, "13.250");
    assert.equal(row.total_cost, "14.750");
    assert.equal(row.total_labor_cost, "0.000", "saved column unchanged");
  });

  it("estimate follows the team: change, remove, add — Closure Review agrees; nothing written to the Job Card", async () => {
    const wo = await jobCard({ savedEstimate: 3 });
    const s = await worker("Supervisor");
    const t = await worker("Technician");
    const h = await worker("Helper/Labor");
    await assignInternalTeamRoster(admin, { workOrderId: wo.id, supervisorId: s, technicianIds: [t], helperIds: [h], estimatedHoursByWorkerId: { [s]: 1, [t]: 1, [h]: 1 } });
    await assignInternalTeamRoster(admin, { workOrderId: wo.id, supervisorId: s, technicianIds: [t], helperIds: [h], estimatedHoursByWorkerId: { [s]: 1, [t]: 2.5, [h]: 1 } });
    await signInAs("maintenance_manager");
    assert.equal((await getClosureReviewDetailAction(wo.id))!.estimatedHours, 4.5);
    await assignInternalTeamRoster(admin, { workOrderId: wo.id, supervisorId: s, technicianIds: [t], helperIds: [], estimatedHoursByWorkerId: { [s]: 1, [t]: 2.5 } });
    await signInAs("maintenance_manager");
    assert.equal((await getClosureReviewDetailAction(wo.id))!.estimatedHours, 3.5, "removed Helper no longer counted");
    const extra = await worker("Technician");
    await assignInternalTeamRoster(admin, { workOrderId: wo.id, supervisorId: s, technicianIds: [t, extra], helperIds: [], estimatedHoursByWorkerId: { [s]: 1, [t]: 2.5, [extra]: 2 } });
    await signInAs("maintenance_manager");
    assert.equal((await getClosureReviewDetailAction(wo.id))!.estimatedHours, 5.5);
    const stored = await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } });
    assert.equal(Number(stored.estimated_labor_hours), 3, "saved figure untouched");
  });

  it("Closed historical Job Card keeps its saved estimate; the detail notes the different worker sum; no record changed", async () => {
    const wo = await jobCard({ savedEstimate: 3, status: "Closed" });
    await assign(wo.id, await worker("Supervisor"), "Supervisor", 1, 1);
    await assign(wo.id, await worker("Technician"), "Technician", 1, 2.5);
    const before = await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } });
    await signInAs("maintenance_manager");
    const detail = await getClosedJobCardDetailAction(wo.id);
    assert.ok(detail, "closed detail loads");
    assert.equal(detail.estimatedHours, 3, "historical figure kept");
    assert.equal(detail.estimatedNote, "Saved when closed. Worker estimates add up to 3.5 h.");
    const after = await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } });
    assert.equal(after.updated_at.getTime(), before.updated_at.getTime(), "Closed Job Card not written");
    assert.equal(Number(after.estimated_labor_hours), 3);
  });

  it("Edit Job Card: a posted total is ignored while worker estimates exist; a missing field never wipes the saved figure", async () => {
    const wo = await jobCard({ savedEstimate: 3 });
    await assign(wo.id, await worker("Technician"), "Technician", 1, 2);
    const base = {
      id: wo.id, ordered_by: RUN, date_of_order: IN_RANGE, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal",
      operator_complaint: "Derived estimate check",
    };
    const post = async (extra: Record<string, string>) => {
      await signInAs("super_admin");
      const f = new FormData();
      for (const [k, v] of Object.entries({ ...base, ...extra })) f.set(k, v);
      try {
        return await saveJobCardEditAction(null, f);
      } catch (error) {
        if (String((error as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT")) return { redirected: true };
        throw error;
      }
    };
    const r1 = await post({ estimated_labor_hours: "50", operator_complaint: "Edited while derived" });
    assert.deepEqual(r1, { redirected: true }, `save must succeed: ${JSON.stringify(r1)}`);
    const saved = await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } });
    assert.equal(saved.operator_complaint, "Edited while derived", "the edit itself was saved");
    assert.equal(Number(saved.estimated_labor_hours), 3, "derived: posted 50 ignored");

    // No worker estimates: the field is editable again, and omitting it keeps the value.
    const plain = await jobCard({ savedEstimate: 6 });
    base.id = plain.id;
    await post({});
    assert.equal(Number((await prisma.work_orders.findUniqueOrThrow({ where: { id: plain.id } })).estimated_labor_hours), 6, "missing field did not null it");
    await post({ estimated_labor_hours: "7" });
    assert.equal(Number((await prisma.work_orders.findUniqueOrThrow({ where: { id: plain.id } })).estimated_labor_hours), 7, "editable when not derived");
  });

  it("Cost Report: old labor lines kept on older cards, not added when worker time exists (flagged), date filter, totals", async () => {
    // Older card: only old labor lines.
    const legacyOnly = await jobCard({ legacyLabor: 12, material: 3 });
    // Both sources: 1 h worker time at 2.000 plus 10.000 of old lines.
    const both = await jobCard({ legacyLabor: 10 });
    const a = await assign(both.id, await worker("Technician"), "Technician", 2, null);
    await corrections.recordManualWorkTime(dataEntry, manual(a.id, "1", -1));
    // Outside the date range.
    const outside = await jobCard({ date: OUT_OF_RANGE, legacyLabor: 100 });

    const report = await getCostReport(RANGE);
    const byId = new Map(report.rows.map((r) => [r.id, r]));
    assert.equal(byId.has(outside.id), false, "date filter");
    const l = byId.get(legacyOnly.id)!;
    assert.equal(l.labor_cost, "12.000");
    assert.equal(l.total_cost, "15.000");
    assert.equal(l.labor_cost_review, false);
    const b = byId.get(both.id)!;
    assert.equal(b.worker_labor_cost, "2.000");
    assert.equal(b.legacy_labor_lines_cost, "10.000");
    assert.equal(b.labor_cost, "2.000", "never 12.000");
    assert.equal(b.labor_cost_review, true);

    // Totals equal the sum of the rows (ours only in this range).
    const sum = (k: "labor_cost" | "total_cost") => Math.round(report.rows.reduce((n, r) => n + Number(r[k]), 0) * 1000) / 1000;
    assert.equal(report.stats.laborCost, sum("labor_cost"));
    assert.equal(report.stats.totalCost, sum("total_cost"));
    assert.equal(report.stats.laborReviewCount, 1);
    assert.equal(report.stats.legacyLaborNotAdded, 10);

    // Cost range filter uses the corrected total.
    const ranged = await getWorkOrderReport({ ...RANGE, costMin: 14, costMax: 16 });
    assert.ok(ranged.rows.some((r) => r.id === legacyOnly.id));
    assert.ok(!ranged.rows.some((r) => r.id === both.id));
  });

  it("Worker Workload: the applied (frozen) rate, or 'Rates vary by Job Card'; cost from stored amounts", async () => {
    const w = await worker("Technician", 99);
    const c1 = await jobCard({ date: day(0) });
    const c2 = await jobCard({ date: day(0) });
    const a1 = await assign(c1.id, w, "Technician", 1.5, null);
    const a2 = await assign(c2.id, w, "Technician", 2, null);
    await corrections.recordManualWorkTime(dataEntry, manual(a1.id, "2", -1));
    let report = await getTechnicianWorkloadPrintReport({ from: day(-1), to: day(1), workerId: w }, true);
    // Only c1 has work so far: its frozen rate, never the profile's 99.
    assert.equal(report.rows[0].hourlyRate, 1.5);
    await corrections.recordManualWorkTime(dataEntry, manual(a2.id, "1", -1));
    report = await getTechnicianWorkloadPrintReport({ from: day(-1), to: day(1), workerId: w }, true);
    assert.equal(report.rows[0].hourlyRate, null);
    assert.equal(report.rows[0].hourlyRateLabel, RATES_VARY_LABEL);
    assert.equal(report.rows[0].laborCost, 5, "2 h × 1.500 + 1 h × 2.000");
    assert.equal(report.rows[0].totalHours, 3);
    const hidden = await getTechnicianWorkloadPrintReport({ from: day(-1), to: day(1), workerId: w }, false);
    assert.equal(hidden.rows[0].hourlyRateLabel, null);
    assert.equal(hidden.rows[0].laborCost, 0);
  });
});
