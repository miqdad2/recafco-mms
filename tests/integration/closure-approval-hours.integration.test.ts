// Every Job Card closing route refuses stale worker hours — against a REAL,
// DISPOSABLE PostgreSQL database, through the real server actions:
//   * Closure Review  — approveJobCardClosureModalAction
//   * Job Card page    — approveJobCardClosureAction (older Approve Closure form)
//   * Direct close     — closeWorkOrderAction (Close Job Card form, page + quick view)
// and approval cannot race a Manager hours change into closing outdated
// totals; Data Entry cannot close through any of them.
// Refuses to run unless DATABASE_URL names a "*_test" database.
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
const workflow = await import("@/app/actions/workflow");
const service = await import("@/lib/backend/work-orders/service");
const hours = await import("@/lib/backend/work-orders/manager-work-hours");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `CAH-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
const workerIds: string[] = [];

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

const form = (values: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const statusOf = async (id: string) => (await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status;
const fingerprint = (id: string) => hours.getWorkTimeFingerprint(prisma, id);

// A redirecting form action throws NEXT_REDIRECT; its digest carries the target URL.
async function redirectTarget(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    const digest = String((error as { digest?: string })?.digest ?? "");
    if (digest.startsWith("NEXT_REDIRECT")) return decodeURIComponent(digest);
    throw error;
  }
  throw new Error("expected a redirect");
}

describe("Job Card closing routes and stale hours (disposable DB)", () => {
  let manager: Ctx;
  let dataEntryId: string;

  before(async () => {
    const de = await prisma.profiles.findFirstOrThrow({ where: { is_active: true, roles: { slug: "maintenance_data_entry" } } });
    dataEntryId = de.id;
    manager = await signInAs("maintenance_manager");
  });

  after(async () => {
    g.__TEST_SESSION_TOKEN = undefined;
    if (workOrderIds.length) {
      const w = { work_order_id: { in: workOrderIds } };
      await prisma.approvals.deleteMany({ where: w });
      await prisma.jobCardRequirementConfirmation.deleteMany({ where: w });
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

  // A Job Card ready to close: one finished worker with 60 min, materials
  // confirmed not required; "Closure Requested" (with its request row) or "In Progress".
  async function readyJobCard(status: "Closure Requested" | "In Progress") {
    const wo = await prisma.work_orders.create({ data: { ordered_by: RUN, created_by: dataEntryId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status } });
    workOrderIds.push(wo.id);
    const w = await prisma.workerProfile.create({ data: { name: `${RUN} ${workerIds.length}`, worker_type: "Technician" }, select: { id: true } });
    workerIds.push(w.id);
    const a = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: wo.id, worker_id: w.id, worker_role: "Technician", hourly_rate_snapshot: 2, status: "finished" } });
    const start = new Date(Date.now() - 2 * 86_400_000);
    const s = await prisma.workOrderWorkSession.create({
      data: { work_order_id: wo.id, worker_assignment_id: a.id, worker_id: w.id, started_at: start, stopped_at: new Date(start.getTime() + 3_600_000), status: "Completed", hourly_rate_snapshot: 2, duration_minutes: 60, calculated_amount: 2 },
    });
    await prisma.jobCardRequirementConfirmation.create({ data: { work_order_id: wo.id, requirement: "materials", confirmed_by: dataEntryId } });
    if (status === "Closure Requested") await prisma.approvals.create({ data: { work_order_id: wo.id, status: "Closure Requested", decided_by: dataEntryId } });
    return { wo, assignmentId: a.id, sessionId: s.id };
  }
  // Another Manager changes the hours after the screen was loaded.
  const changeHours = (t: { assignmentId: string; sessionId: string }, from: number, to: number) =>
    hours.setWorkerHoursByManager(manager, { workerAssignmentId: t.assignmentId, submissionId: randomUUID(), expectedTotalMinutes: from, changes: [{ sessionId: t.sessionId, minutes: to, expectedMinutes: from }], add: null });

  it("Closure Review route: stale or missing hours are refused with a plain message; current hours close", async () => {
    await signInAs("maintenance_manager");
    const t = await readyJobCard("Closure Requested");
    const opened = await fingerprint(t.wo.id);
    await changeHours(t, 60, 90);
    const stale = await workflow.approveJobCardClosureModalAction(null, form({ work_order_id: t.wo.id, time_fingerprint: opened }));
    assert.deepEqual(stale, { ok: false, error: service.HOURS_CHANGED_MESSAGE });
    const missing = await workflow.approveJobCardClosureModalAction(null, form({ work_order_id: t.wo.id }));
    assert.equal(missing?.ok, false);
    assert.equal(await statusOf(t.wo.id), "Closure Requested");
    const ok = await workflow.approveJobCardClosureModalAction(null, form({ work_order_id: t.wo.id, time_fingerprint: await fingerprint(t.wo.id) }));
    assert.equal(ok?.ok, true);
    assert.equal(await statusOf(t.wo.id), "Closed");
  });

  it("older Approve Closure form route: stale or missing hours are refused; current hours close", async () => {
    await signInAs("maintenance_manager");
    const t = await readyJobCard("Closure Requested");
    const opened = await fingerprint(t.wo.id);
    await changeHours(t, 60, 45);
    let target = await redirectTarget(async () => workflow.approveJobCardClosureAction(form({ work_order_id: t.wo.id, time_fingerprint: opened })));
    assert.ok(target.includes(`error=${service.HOURS_CHANGED_MESSAGE}`), target);
    target = await redirectTarget(async () => workflow.approveJobCardClosureAction(form({ work_order_id: t.wo.id })));
    assert.ok(target.includes("error=The working hours or material costs have changed"), target);
    assert.equal(await statusOf(t.wo.id), "Closure Requested");
    target = await redirectTarget(async () => workflow.approveJobCardClosureAction(form({ work_order_id: t.wo.id, time_fingerprint: await fingerprint(t.wo.id) })));
    assert.ok(target.includes("success=job-card-closed"), target);
    assert.equal(await statusOf(t.wo.id), "Closed");
  });

  it("direct Close Job Card route: stale or missing hours are refused; current hours close", async () => {
    await signInAs("maintenance_manager");
    const t = await readyJobCard("In Progress");
    const opened = await fingerprint(t.wo.id);
    await changeHours(t, 60, 75);
    const note = "Work completed and checked by the Manager.";
    let target = await redirectTarget(async () => workflow.closeWorkOrderAction(form({ work_order_id: t.wo.id, comments: note, time_fingerprint: opened })));
    assert.ok(target.includes(`error=${service.HOURS_CHANGED_MESSAGE}`), target);
    target = await redirectTarget(async () => workflow.closeWorkOrderAction(form({ work_order_id: t.wo.id, comments: note })));
    assert.ok(target.includes("error=The working hours or material costs have changed"), target);
    assert.equal(await statusOf(t.wo.id), "In Progress");
    target = await redirectTarget(async () => workflow.closeWorkOrderAction(form({ work_order_id: t.wo.id, comments: note, time_fingerprint: await fingerprint(t.wo.id) })));
    assert.ok(target.includes("success=job-card-closed"), target);
    assert.equal(await statusOf(t.wo.id), "Closed");
  });

  it("approval racing an hours change never closes outdated totals", async () => {
    for (let i = 0; i < 4; i++) {
      const t = await readyJobCard("Closure Requested");
      const opened = await fingerprint(t.wo.id);
      const [approve, adjust] = await Promise.allSettled([
        service.approveJobCardClosure(manager, t.wo.id, undefined, { expectedTimeFingerprint: opened }),
        changeHours(t, 60, 120),
      ]);
      const minutes = (await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: t.sessionId } })).duration_minutes;
      const status = await statusOf(t.wo.id);
      // Exactly one wins: either closed with the 60 min the approver saw (and
      // the change refused as closed), or the change saved and approval refused.
      if (approve.status === "fulfilled") {
        assert.equal(status, "Closed");
        assert.equal(minutes, 60, "closed with the hours that were approved");
        assert.equal(adjust.status, "rejected");
      } else {
        assert.equal(adjust.status, "fulfilled");
        assert.equal(minutes, 120);
        assert.equal(status, "Closure Requested");
        assert.match(String(approve.reason?.message), /working hours or material costs have changed/);
      }
    }
  });

  it("Data Entry cannot close through any route, even with current hours", async () => {
    await signInAs("maintenance_data_entry");
    const requested = await readyJobCard("Closure Requested");
    const fp = await fingerprint(requested.wo.id);
    const modal = await workflow.approveJobCardClosureModalAction(null, form({ work_order_id: requested.wo.id, time_fingerprint: fp }));
    assert.equal(modal?.ok, false);
    const target = await redirectTarget(async () => workflow.approveJobCardClosureAction(form({ work_order_id: requested.wo.id, time_fingerprint: fp })));
    assert.ok(target.includes("error="), target);
    assert.equal(await statusOf(requested.wo.id), "Closure Requested");
    const active = await readyJobCard("In Progress");
    const closeTarget = await redirectTarget(async () =>
      workflow.closeWorkOrderAction(form({ work_order_id: active.wo.id, comments: "Trying to close it directly.", time_fingerprint: await fingerprint(active.wo.id) }))
    );
    assert.ok(closeTarget.includes("error=") || closeTarget.includes("permission"), closeTarget);
    assert.equal(await statusOf(active.wo.id), "In Progress");
  });
});
