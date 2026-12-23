// Worker Hours Manager Review against a REAL, DISPOSABLE PostgreSQL database:
// Data Entry enters / changes / corrects hours without a reason (a system text
// is stored); each change is flagged Needs Review for the Maintenance Manager
// until that exact change is marked Reviewed; a later change needs review
// again; a stale review never acknowledges a newer change; Manager changes
// are never flagged; totals, cost, closure fingerprint and locks unchanged.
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
const { hoursReviewBadges } = await import("@/lib/work-orders/hours-review");

type Ctx = Parameters<typeof sessions.startWorkSession>[0];
const RUN = `HRV-${Date.now()}`;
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

describe("Worker Hours Manager Review (disposable DB)", () => {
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

  async function team(status = "In Progress") {
    const wo = await prisma.work_orders.create({ data: { ordered_by: RUN, created_by: dataEntry.userId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status } });
    workOrderIds.push(wo.id);
    const add = async (role: string, rate: number) => {
      const w = await prisma.workerProfile.create({ data: { name: `${RUN} ${role} ${workerIds.length}`, worker_type: role }, select: { id: true } });
      workerIds.push(w.id);
      return prisma.workOrderWorkerAssignment.create({ data: { work_order_id: wo.id, worker_id: w.id, worker_role: role, hourly_rate_snapshot: rate, status: "active" } });
    };
    return { wo, sup: await add("Supervisor", 2.5), tech: await add("Technician", 1), helper: await add("Helper/Labor", 0.75) };
  }
  const manual = (assignmentId: string, actualHours: string, offset = -3) => ({
    startDate: day(offset),
    startTime: "",
    endDate: day(offset + 1),
    endTime: "",
    actualHours,
    reason: "",
    submissionId: randomUUID(),
    workerAssignmentId: assignmentId,
  });
  const awaiting = (woId: string) => prisma.workSessionTimeCorrection.findMany({ where: { work_order_id: woId, ...corrections.AWAITING_HOURS_REVIEW }, orderBy: { requested_at: "asc" } });

  it("1/2. Data Entry saves manual hours with no reason: system text, identity, time, Needs Review, full audit", async () => {
    const t = await team();
    const r = await corrections.recordManualWorkTime(dataEntry, manual(t.tech.id, "2.5"));
    assert.equal(r.minutes, 150);
    const row = await prisma.workSessionTimeCorrection.findUniqueOrThrow({ where: { id: r.entryId } });
    assert.equal(row.reason, corrections.DATA_ENTRY_SYSTEM_REASONS.manualEntry);
    assert.equal(row.requested_by, dataEntry.userId);
    assert.ok(row.requested_at instanceof Date);
    assert.equal(row.review_required, true);
    assert.equal(row.manager_reviewed_at, null);
    const s = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: r.sessionId } });
    assert.equal(s.notes, "Entered manually");
    const audit = await prisma.audit_logs.findFirstOrThrow({ where: { entity_id: t.wo.id, action: "work_order.manual_time_recorded" } });
    const m = audit.metadata as Record<string, unknown>;
    assert.equal(m.time_action, "enter_manual_time");
    assert.equal(m.time_source, "manual_entry");
    assert.equal(m.worker_id, t.tech.worker_id);
    assert.equal(m.worker_assignment_id, t.tech.id);
    assert.equal(m.session_id, r.sessionId);
    assert.equal(m.actor_user_id, dataEntry.userId);
    assert.equal(m.actor_role, "maintenance_data_entry");
    assert.equal(m.previous_minutes, 0);
    assert.equal(m.new_minutes, 150);
    assert.equal(m.difference_minutes, 150);
    assert.equal(m.review_required, true);
    assert.equal(m.reason_entered, false);
    assert.equal(audit.actor_id, dataEntry.userId);
  });

  it("3/4/15. The Manager view shows one Needs Review per worker with who entered it; the dialog shows before/after", async () => {
    const t = await team();
    const first = await corrections.recordManualWorkTime(dataEntry, manual(t.tech.id, "2", -6));
    await corrections.changeManualWorkTime(dataEntry, { ...manual(t.tech.id, "2.5", -6), sessionId: first.sessionId });
    const summary = (await corrections.getWorkTimeSourceSummaries(prisma, [t.wo.id])).get(t.wo.id)!;
    assert.equal(summary.hoursReviewPending, 2);
    assert.deepEqual(Object.keys(summary.hoursReviewByAssignment), [t.tech.id], "one indicator, only for that worker");
    const badge = summary.hoursReviewByAssignment[t.tech.id];
    assert.equal(badge.count, 2);
    assert.equal(badge.latestMinutes, 150);
    assert.equal(badge.latestPreviousMinutes, 120);
    assert.equal(badge.latestKind, "correction");
    // The Job Card page derives the same badge from its correction rows.
    const views = await corrections.getTimeCorrectionsForWorkOrder(prisma, t.wo.id, { userId: manager.userId, canViewCosts: false });
    assert.deepEqual(hoursReviewBadges(views)[t.tech.id], badge);

    const review = await corrections.getWorkerHoursReview(prisma, manager, t.tech.id);
    assert.equal(review.pending.length, 2);
    assert.equal(review.currentMinutes, 150);
    assert.equal(review.pending[0].previousMinutes, 120);
    assert.equal(review.pending[0].newMinutes, 150);
    assert.equal(review.pending[0].differenceMinutes, 30);
    assert.equal(review.pending[0].reasonEntered, null, "a system text is not shown as a reason");
    assert.ok(review.pending.every((p) => p.enteredByName.length > 0));
    // Opening the review marks nothing reviewed.
    assert.equal((await awaiting(t.wo.id)).length, 2);
  });

  it("5/7/8. Mark Reviewed acknowledges exactly the rows shown; a newer change needs review again; stale ids do nothing", async () => {
    const t = await team();
    const e = await corrections.recordManualWorkTime(dataEntry, manual(t.helper.id, "3"));
    const shown = await corrections.getWorkerHoursReview(prisma, manager, t.helper.id);
    // Data Entry changes the hours while the Manager has the dialog open.
    await corrections.changeManualWorkTime(dataEntry, { ...manual(t.helper.id, "4"), sessionId: e.sessionId });
    const res = await corrections.markWorkerHoursReviewed(manager, { workOrderId: t.wo.id, correctionIds: shown.pending.map((p) => p.id) });
    assert.equal(res.reviewedCount, 1);
    assert.equal(res.stillPending, 1, "the newer change still needs review");
    const reviewed = await prisma.workSessionTimeCorrection.findUniqueOrThrow({ where: { id: e.entryId } });
    assert.equal(reviewed.manager_reviewed_by, manager.userId);
    assert.ok(reviewed.manager_reviewed_at);
    // Repeating the same (stale) review is idempotent and does not touch the newer row.
    const again = await corrections.markWorkerHoursReviewed(manager, { workOrderId: t.wo.id, correctionIds: shown.pending.map((p) => p.id) });
    assert.equal(again.reviewedCount, 0);
    assert.equal((await awaiting(t.wo.id)).length, 1);
    const badge = (await corrections.getWorkTimeSourceSummaries(prisma, [t.wo.id])).get(t.wo.id)!.hoursReviewByAssignment[t.helper.id];
    assert.equal(badge.count, 1);
    assert.equal(badge.latestMinutes, 240);
    // Reviewing the newer one clears it; the history keeps both, reviewed.
    const now = await corrections.getWorkerHoursReview(prisma, manager, t.helper.id);
    await corrections.markWorkerHoursReviewed(manager, { workOrderId: t.wo.id, correctionIds: now.pending.map((p) => p.id) });
    assert.equal((await awaiting(t.wo.id)).length, 0);
    const after = await corrections.getWorkerHoursReview(prisma, manager, t.helper.id);
    assert.equal(after.pending.length, 0);
    assert.ok(after.history.filter((h) => h.reviewedAt).length >= 2);
    // A row id from another Job Card is never acknowledged through this one.
    const other = await team();
    const o = await corrections.recordManualWorkTime(dataEntry, manual(other.tech.id, "1"));
    const cross = await corrections.markWorkerHoursReviewed(manager, { workOrderId: t.wo.id, correctionIds: [o.entryId] });
    assert.equal(cross.reviewedCount, 0);
    assert.equal((await awaiting(other.wo.id)).length, 1);
    const audit = await prisma.audit_logs.count({ where: { entity_id: t.wo.id, action: "work_order.worker_hours_reviewed" } });
    assert.equal(audit, 2, "one audit row per effective review, none for no-ops");
  });

  it("6. Manager Edit Hours corrects the hours; it is not flagged and does not acknowledge the Data Entry change", async () => {
    const t = await team();
    const e = await corrections.recordManualWorkTime(dataEntry, manual(t.sup.id, "5"));
    await hours.setWorkerHoursByManager(manager, {
      workerAssignmentId: t.sup.id,
      submissionId: randomUUID(),
      expectedTotalMinutes: 300,
      changes: [{ sessionId: e.sessionId, minutes: 270, expectedMinutes: 300 }],
      add: null,
    });
    const rows = await prisma.workSessionTimeCorrection.findMany({ where: { work_order_id: t.wo.id }, orderBy: { requested_at: "asc" } });
    const adj = rows.find((r) => r.entry_kind === "manager_adjustment")!;
    assert.equal(adj.review_required, false, "Manager changes never create review items");
    assert.equal((await awaiting(t.wo.id)).length, 1, "still the Data Entry entry, until marked reviewed");
    // A Manager's change of manual time (changeManualWorkTime) is not flagged either.
    const m = await corrections.changeManualWorkTime(manager, { ...manual(t.sup.id, "4"), sessionId: e.sessionId });
    assert.equal((await prisma.workSessionTimeCorrection.findUniqueOrThrow({ where: { id: m.correctionId } })).review_required, false);
    // Super Admin entries are not flagged (a reviewer).
    const sa = await corrections.recordManualWorkTime(admin, manual(t.tech.id, "1", -8));
    assert.equal((await prisma.workSessionTimeCorrection.findUniqueOrThrow({ where: { id: sa.entryId } })).review_required, false);
  });

  it("Data Entry timer correction: no reason, flagged, audited with previous/new/difference", async () => {
    const t = await team();
    await sessions.startWorkSession(dataEntry, { workOrderId: t.wo.id, workerAssignmentId: t.tech.id });
    await sessions.pauseWorkSession(dataEntry, { workOrderId: t.wo.id, workerAssignmentId: t.tech.id });
    const s = await prisma.workOrderWorkSession.findFirstOrThrow({ where: { worker_assignment_id: t.tech.id } });
    const r = await corrections.correctRecordedWorkTime(dataEntry, { sessionId: s.id, correctedStart: `${day(-2)}T08:00`, correctedEnd: `${day(-2)}T10:00`, reason: "", submissionId: randomUUID() });
    const row = await prisma.workSessionTimeCorrection.findUniqueOrThrow({ where: { id: r.correctionId } });
    assert.equal(row.reason, corrections.DATA_ENTRY_SYSTEM_REASONS.timerCorrection);
    assert.equal(row.review_required, true);
    const audit = await prisma.audit_logs.findFirstOrThrow({ where: { entity_id: t.wo.id, action: "work_order.time_correction_recorded" } });
    const m = audit.metadata as Record<string, unknown>;
    assert.equal(m.time_action, "correct_timer_time");
    assert.equal(m.new_minutes, 120);
    assert.equal(m.difference_minutes, 120 - Number(m.previous_minutes));
    assert.equal(m.session_id, s.id);
  });

  it("9. Permissions: only the Manager / Super Admin reviews; Data Entry and others are refused", async () => {
    const t = await team();
    const e = await corrections.recordManualWorkTime(dataEntry, manual(t.tech.id, "1"));
    for (const slug of ["maintenance_data_entry", "maintenance_engineer", "technician", "store_keeper"]) {
      const ctx = await contextFor(slug).catch(() => null);
      if (!ctx) continue;
      await assert.rejects(corrections.markWorkerHoursReviewed(ctx, { workOrderId: t.wo.id, correctionIds: [e.entryId] }), /Only the Maintenance Manager/, slug);
      await assert.rejects(corrections.getWorkerHoursReview(prisma, ctx, t.tech.id), /Only the Maintenance Manager/, slug);
    }
    assert.equal((await awaiting(t.wo.id)).length, 1);
    const sa = await corrections.markWorkerHoursReviewed(admin, { workOrderId: t.wo.id, correctionIds: [e.entryId] });
    assert.equal(sa.reviewedCount, 1);
  });

  it("10/11/12. Supervisor, Technician and Helper/Labor: totals and cost count each period once; review changes nothing", async () => {
    const t = await team();
    await corrections.recordManualWorkTime(dataEntry, manual(t.sup.id, "2"));
    await corrections.recordManualWorkTime(dataEntry, manual(t.tech.id, "3"));
    await corrections.recordManualWorkTime(dataEntry, manual(t.helper.id, "4"));
    const before = await getWorkOrderLaborSummary(prisma, t.wo.id);
    assert.equal(before.total_hours, 9);
    assert.equal(before.total_amount, 2 * 2.5 + 3 * 1 + 4 * 0.75);
    const fingerprint = await hours.getWorkTimeFingerprint(prisma, t.wo.id);
    const ids = (await awaiting(t.wo.id)).map((r) => r.id);
    assert.equal(ids.length, 3);
    await corrections.markWorkerHoursReviewed(manager, { workOrderId: t.wo.id, correctionIds: ids });
    const afterSummary = await getWorkOrderLaborSummary(prisma, t.wo.id);
    assert.equal(afterSummary.total_hours, before.total_hours);
    assert.equal(afterSummary.total_amount, before.total_amount);
    assert.equal(await hours.getWorkTimeFingerprint(prisma, t.wo.id), fingerprint, "13. the closure stale-hours fingerprint is unaffected by a review");
  });

  it("14. Closed / Closure Requested: Data Entry cannot change hours; a review may still be acknowledged on a Closed card", async () => {
    const t = await team();
    const e = await corrections.recordManualWorkTime(dataEntry, manual(t.tech.id, "2"));
    await prisma.work_orders.update({ where: { id: t.wo.id }, data: { status: "Closure Requested" } });
    await assert.rejects(corrections.changeManualWorkTime(dataEntry, { ...manual(t.tech.id, "3"), sessionId: e.sessionId }), /Closure has been requested/);
    await prisma.work_orders.update({ where: { id: t.wo.id }, data: { status: "Closed" } });
    await assert.rejects(corrections.recordManualWorkTime(dataEntry, manual(t.sup.id, "1")), /closed/);
    const r = await corrections.markWorkerHoursReviewed(manager, { workOrderId: t.wo.id, correctionIds: [e.entryId] });
    assert.equal(r.reviewedCount, 1);
    const s = await prisma.workOrderWorkSession.findUniqueOrThrow({ where: { id: e.sessionId } });
    assert.equal(s.duration_minutes, 120, "hours unchanged");
  });

  it("Older rows (before this feature) are not tracked: never Needs Review, never shown as reviewed", async () => {
    const t = await team();
    const e = await corrections.recordManualWorkTime(dataEntry, manual(t.tech.id, "2"));
    await prisma.workSessionTimeCorrection.update({ where: { id: e.entryId }, data: { review_required: false } });
    const views = await corrections.getTimeCorrectionsForWorkOrder(prisma, t.wo.id, { userId: manager.userId, canViewCosts: false });
    assert.equal(views[0].needsReview, false);
    assert.equal(views[0].managerReviewedAt, null);
    const r = await corrections.markWorkerHoursReviewed(manager, { workOrderId: t.wo.id, correctionIds: [e.entryId] });
    assert.equal(r.reviewedCount, 0, "an untracked row cannot be marked reviewed");
    await assert.rejects(
      prisma.workSessionTimeCorrection.update({ where: { id: e.entryId }, data: { manager_reviewed_at: new Date(), manager_reviewed_by: manager.userId } }),
      /manager_review_check|constraint/i,
      "the database refuses a review on an untracked row"
    );
  });
});
