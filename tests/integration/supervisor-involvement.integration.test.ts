// Supervisor's Involvement against a REAL, DISPOSABLE PostgreSQL database
// (DATABASE_URL must end in "_test"; migration 20261226000000 applied).
// Uses the real New Job Card creation service, the real roster save and the
// real worker-time services: Supervision Only records no time and never holds
// up closure; a Supervisor who worked has actual time from the existing manual
// entry paths (frozen rate, Needs Review, no duplicates on retry); an
// assignment made before the field (NULL) keeps its old behaviour.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
const creation = await import("@/lib/backend/work-orders/job-card-creation");
const roster = await import("@/lib/backend/work-orders/worker-roster");
const sessions = await import("@/lib/backend/work-orders/work-sessions");
const corrections = await import("@/lib/backend/work-orders/work-time-corrections");
const hours = await import("@/lib/backend/work-orders/manager-work-hours");
const { getWorkOrderLaborSummary } = await import("@/lib/work-orders/work-session-totals");
const { checkWorkersReadyForClosure, countedWorkers, workerClosureInput } = await import("@/lib/work-orders/closure-readiness");

type Ctx = Parameters<typeof creation.createJobCardFromForm>[0];
const RUN = String(Date.now()).slice(-6);
const day = (offset: number) => new Date(Date.now() + 3 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);

async function contextFor(slug: string): Promise<Ctx> {
  const profile = await prisma.profiles.findFirst({ where: { is_active: true, roles: { slug } }, include: { roles: true } });
  assert.ok(profile, `an active ${slug} profile is required in the test database`);
  const perms = await prisma.$queryRaw<{ key: string }[]>`select p.key from role_permissions rp join permissions p on p.id = rp.permission_id where rp.role_id = ${profile.role_id}::uuid`;
  return {
    userId: profile.id, authUserId: profile.id, email: null, mustResetPassword: false,
    profile: { id: profile.id, full_name: profile.full_name, employee_number: null, phone: null, job_title: null, department_id: profile.department_id, role_id: profile.role_id, is_active: true, can_view_costs: true },
    department: null, role: { id: profile.roles!.id, name: profile.roles!.name, slug: profile.roles!.slug }, permissions: perms.map((p) => p.key),
  } as unknown as Ctx;
}

let dataEntry: Ctx, manager: Ctx;
let assetId = "";
const workers: { supervisor: string; technician: string } = { supervisor: "", technician: "" };

type SupervisorFields = { involvement?: string; hours?: string; minutes?: string; workDate?: string };

// The form the New Job Card wizard posts with Step 3 "Assign work now" on.
function wizardForm(label: string, sup: SupervisorFields, estimates: Record<string, number> = {}) {
  const fd = new FormData();
  fd.set("intent", "submit_for_approval");
  fd.set("asset_id", assetId);
  fd.set("ordered_by", `Supervisor Involvement ${RUN} ${label}`);
  fd.set("date_of_order", day(0));
  fd.set("maintenance_type", "Repair");
  fd.set("worker_type", "Mechanical");
  fd.set("priority", "Normal");
  fd.set("operator_complaint", "Hydraulic leak");
  fd.set("assign_now", "on");
  fd.set("assignment_type", "INTERNAL_TEAM");
  fd.set("assign_supervisor_id", workers.supervisor);
  fd.append("assign_technician_ids", workers.technician);
  fd.set("assign_worker_estimates", JSON.stringify(estimates));
  if (sup.involvement !== undefined) fd.set("assign_supervisor_involvement", sup.involvement);
  if (sup.hours !== undefined) fd.set("assign_supervisor_hours", sup.hours);
  if (sup.minutes !== undefined) fd.set("assign_supervisor_minutes", sup.minutes);
  if (sup.workDate !== undefined) fd.set("assign_supervisor_work_date", sup.workDate);
  return fd;
}

async function create(ctx: Ctx, label: string, sup: SupervisorFields, estimates?: Record<string, number>, submissionId: string = randomUUID()) {
  return creation.createJobCardFromForm(ctx, wizardForm(label, sup, estimates), { submissionId, correlationId: randomUUID(), route: "test" });
}

async function createOk(ctx: Ctx, label: string, sup: SupervisorFields, estimates?: Record<string, number>) {
  const r = await create(ctx, label, sup, estimates);
  assert.ok(r.ok, `Job Card should be created: ${!r.ok ? r.message : ""}`);
  assert.equal(r.warnings?.supervisorTimeFailed ?? false, false, "no Supervisor time warning");
  return r.jobCard.id;
}

async function teamOf(workOrderId: string) {
  const rows = await prisma.workOrderWorkerAssignment.findMany({ where: { work_order_id: workOrderId, status: { in: ["active", "finished"] } } });
  const sup = rows.find((r) => r.worker_role === "Supervisor")!;
  const tech = rows.find((r) => r.worker_role === "Technician")!;
  assert.ok(sup && tech, "Supervisor and Technician assigned");
  return { sup, tech };
}

const supSessions = (assignmentId: string) => prisma.workOrderWorkSession.findMany({ where: { worker_assignment_id: assignmentId, status: { not: "Cancelled" } } });

async function closureCheck(workOrderId: string) {
  const summary = await getWorkOrderLaborSummary(prisma, workOrderId);
  return { summary, check: checkWorkersReadyForClosure(countedWorkers(summary.workers).map(workerClosureInput)) };
}

describe("Supervisor's Involvement (disposable DB)", () => {
  before(async () => {
    [dataEntry, manager] = await Promise.all(["maintenance_data_entry", "maintenance_manager"].map(contextFor));
    const asset = await prisma.assets.findFirst({ where: { deleted_at: null }, select: { id: true } });
    assert.ok(asset, "an asset is required in the test database");
    assetId = asset.id;
    const sup = await prisma.workerProfile.create({ data: { name: `SI ${RUN} Supervisor`, worker_type: "Supervisor", hourly_rate: 2.5 }, select: { id: true } });
    const tech = await prisma.workerProfile.create({ data: { name: `SI ${RUN} Technician`, worker_type: "Technician", hourly_rate: 1 }, select: { id: true } });
    workers.supervisor = sup.id;
    workers.technician = tech.id;
  });
  after(async () => {
    await prisma.$disconnect();
  });

  it("Step 3 requires a choice and checks the hours and minutes before anything is saved", async () => {
    const before = await prisma.work_orders.count();
    const missing = await create(dataEntry, "missing", {});
    assert.equal(missing.ok, false);
    assert.match(!missing.ok ? missing.message : "", /Choose the Supervisor's involvement/);
    const badMinutes = await create(dataEntry, "bad minutes", { involvement: "worked", hours: "0", minutes: "75", workDate: day(-1) });
    assert.equal(badMinutes.ok, false);
    assert.match(!badMinutes.ok ? badMinutes.message : "", /minutes as a whole number from 0 to 59/);
    const future = await create(dataEntry, "future", { involvement: "worked", hours: "1", minutes: "0", workDate: day(2) });
    assert.equal(future.ok, false);
    assert.match(!future.ok ? future.message : "", /future/);
    assert.equal(await prisma.work_orders.count(), before, "nothing saved");
  });

  it("Supervision Only: name kept, no session, no estimate, no labour cost, never blocks closure", async () => {
    const id = await createOk(dataEntry, "supervision only", { involvement: "supervision_only" }, { [workers.supervisor]: 2, [workers.technician]: 3 });
    const { sup, tech } = await teamOf(id);
    assert.equal(sup.supervisor_involvement, "supervision_only");
    assert.equal(tech.supervisor_involvement, null);
    assert.equal(sup.estimated_hours, null, "no worker-hour requirement for Supervision Only");
    assert.equal(Number(tech.estimated_hours), 3);
    assert.equal(Number((await prisma.work_orders.findUniqueOrThrow({ where: { id } })).estimated_labor_hours), 3, "Total Estimated Worker Hours excludes the Supervisor");
    assert.equal((await supSessions(sup.id)).length, 0, "no artificial time");

    // Recording time for this Supervisor is refused everywhere.
    await assert.rejects(sessions.startWorkSession(dataEntry, { workOrderId: id, workerAssignmentId: sup.id }), /Supervision Only/);
    await assert.rejects(
      corrections.recordManualWorkTime(dataEntry, { workerAssignmentId: sup.id, startDate: day(-1), startTime: "", endDate: day(-1), endTime: "", actualHours: "1", reason: "", submissionId: randomUUID() }),
      /Supervision Only/
    );
    await assert.rejects(
      hours.setWorkerHoursByManager(manager, { workerAssignmentId: sup.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 60 } }),
      /Supervision Only/
    );
    assert.equal((await supSessions(sup.id)).length, 0);

    // The Technician finishes: closure is not held up by the Supervisor.
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: tech.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 60 } });
    await sessions.finishWorkSession(dataEntry, { workOrderId: id, workerAssignmentId: tech.id });
    const { summary, check } = await closureCheck(id);
    assert.equal(check.ready, true, check.reasons.join(" "));
    assert.deepEqual(countedWorkers(summary.workers).map((w) => w.worker_role), ["Technician"]);
    assert.equal(summary.total_amount, 1, "only the Technician's 1 h × 1.000");
    assert.ok(summary.workers.some((w) => w.worker_role === "Supervisor"), "Supervisor still listed");
  });

  it("worked 30 min entered by Data Entry: 1.250 KWD, Needs Review, saved once even if the save is repeated", async () => {
    const submissionId = randomUUID();
    const first = await create(dataEntry, "30 min", { involvement: "worked", hours: "0", minutes: "30", workDate: day(-1) }, {}, submissionId);
    assert.ok(first.ok);
    const replay = await create(dataEntry, "30 min", { involvement: "worked", hours: "0", minutes: "30", workDate: day(-1) }, {}, submissionId);
    assert.ok(replay.ok && replay.replayed, "the repeated save returns the first Job Card");
    const { sup } = await teamOf(first.jobCard.id);
    assert.equal(sup.supervisor_involvement, "worked");
    const rows = await supSessions(sup.id);
    assert.equal(rows.length, 1, "one work period, no duplicate");
    assert.equal(rows[0].duration_minutes, 30);
    assert.equal(Number(rows[0].calculated_amount), 1.25, "0.5 h × 2.500");
    assert.equal(rows[0].is_manual_entry, true);
    assert.equal(rows[0].entered_by, dataEntry.userId);
    const entry = await prisma.workSessionTimeCorrection.findFirstOrThrow({ where: { work_session_id: rows[0].id } });
    assert.equal(entry.entry_kind, "manual_entry");
    assert.equal(entry.review_required, true, "Data Entry time goes to the Manager's review");
    const summary = await getWorkOrderLaborSummary(prisma, first.jobCard.id);
    assert.equal(summary.workers.filter((w) => w.worker_role === "Supervisor").length, 1, "Supervisor counted once");
    assert.equal(summary.total_amount, 1.25);

    // Time is recorded, so Supervision Only is refused (corrected first, never deleted here).
    await assert.rejects(
      roster.assignInternalTeamRoster(dataEntry, { workOrderId: first.jobCard.id, supervisorId: workers.supervisor, technicianIds: [workers.technician], helperIds: [], estimatedHoursByWorkerId: {}, supervisorInvolvement: "supervision_only" }),
      /already has working time recorded/
    );
    assert.equal((await supSessions(sup.id)).length, 1, "the recorded time is kept");
    assert.equal((await prisma.workOrderWorkerAssignment.findUniqueOrThrow({ where: { id: sup.id } })).supervisor_involvement, "worked");
  });

  it("worked 1 h 30 min entered by the Manager: 3.750 KWD at the frozen rate, no review needed", async () => {
    const id = await createOk(manager, "90 min", { involvement: "worked", hours: "1", minutes: "30", workDate: day(-1) });
    const { sup } = await teamOf(id);
    const rows = await supSessions(sup.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].duration_minutes, 90);
    assert.equal(Number(rows[0].calculated_amount), 3.75, "1.5 h × 2.500");
    assert.equal(rows[0].duration_source, "manager_adjustment");
    // A later Worker Profile rate change does not touch this Job Card.
    await prisma.workerProfile.update({ where: { id: workers.supervisor }, data: { hourly_rate: 9 } });
    assert.equal((await getWorkOrderLaborSummary(prisma, id)).total_amount, 3.75, "frozen rate");
    await prisma.workerProfile.update({ where: { id: workers.supervisor }, data: { hourly_rate: 2.5 } });
  });

  it("worked, time recorded later: blocks closure until entered; the Manager can add and correct it", async () => {
    const id = await createOk(dataEntry, "later", { involvement: "worked" });
    const { sup, tech } = await teamOf(id);
    assert.equal((await supSessions(sup.id)).length, 0, "no time invented");
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: tech.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 60 } });
    await sessions.finishWorkSession(dataEntry, { workOrderId: id, workerAssignmentId: tech.id });

    let { check } = await closureCheck(id);
    assert.equal(check.ready, false, "a working Supervisor without time is not ready");
    assert.match(check.reasons.join(" "), /Supervisor marked as worked, time not recorded yet/);

    // Data Entry records it later through the normal manual entry.
    await corrections.recordManualWorkTime(dataEntry, { workerAssignmentId: sup.id, startDate: day(-1), startTime: "", endDate: day(-1), endTime: "", actualHours: "0.5", reason: "", submissionId: randomUUID() });
    // The Manager corrects it to 1 h 30 min (history kept).
    const [s] = await supSessions(sup.id);
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: sup.id, submissionId: randomUUID(), expectedTotalMinutes: 30, changes: [{ sessionId: s.id, minutes: 90, expectedMinutes: 30 }], add: null });
    const after = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: s.id } });
    assert.equal(after.duration_minutes, 90);
    assert.equal(Number(after.calculated_amount), 3.75);
    assert.equal(after.original_duration_minutes, 30, "first value kept");
    await sessions.finishWorkSession(dataEntry, { workOrderId: id, workerAssignmentId: sup.id });
    ({ check } = await closureCheck(id));
    assert.equal(check.ready, true, check.reasons.join(" "));
    assert.equal((await getWorkOrderLaborSummary(prisma, id)).total_amount, 4.75, "3.750 + 1.000, Supervisor once");
  });

  it("the involvement can be changed while nothing is recorded; an older Supervisor (not stated) keeps its old behaviour", async () => {
    const id = await createOk(dataEntry, "change", { involvement: "worked" });
    const base = { workOrderId: id, supervisorId: workers.supervisor, technicianIds: [workers.technician], helperIds: [], estimatedHoursByWorkerId: {} };
    await roster.assignInternalTeamRoster(manager, { ...base, supervisorInvolvement: "supervision_only" });
    let { sup } = await teamOf(id);
    assert.equal(sup.supervisor_involvement, "supervision_only");
    // A roster save without the field keeps the saved value.
    await roster.assignInternalTeamRoster(dataEntry, base);
    ({ sup } = await teamOf(id));
    assert.equal(sup.supervisor_involvement, "supervision_only");
    await roster.assignInternalTeamRoster(dataEntry, { ...base, supervisorInvolvement: "worked" });
    ({ sup } = await teamOf(id));
    assert.equal(sup.supervisor_involvement, "worked");
    assert.equal((await supSessions(sup.id)).length, 0, "changing involvement creates no time");

    // NULL (assigned before this field): never re-read as Supervision Only.
    await prisma.workOrderWorkerAssignment.update({ where: { id: sup.id }, data: { supervisor_involvement: null } });
    const summary = await getWorkOrderLaborSummary(prisma, id);
    const row = summary.workers.find((w) => w.worker_role === "Supervisor")!;
    assert.equal(row.supervisor_involvement, null);
    assert.deepEqual(countedWorkers(summary.workers).map((w) => w.worker_role), ["Technician"], "old rule: an overseeing Supervisor with no time is not counted");
    await sessions.startWorkSession(dataEntry, { workOrderId: id, workerAssignmentId: sup.id }); // allowed as before
    await sessions.finishWorkSession(dataEntry, { workOrderId: id, workerAssignmentId: sup.id });
  });

  it("the database refuses an involvement on a non-Supervisor row", async () => {
    const id = await createOk(dataEntry, "check", { involvement: "supervision_only" });
    const { tech } = await teamOf(id);
    await assert.rejects(prisma.workOrderWorkerAssignment.update({ where: { id: tech.id }, data: { supervisor_involvement: "worked" } }), /supervisor_involvement_check|check constraint/i);
  });
});
