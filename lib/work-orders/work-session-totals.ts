import "server-only";

import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { summarizePausedWork, timerStateOf, type PausedWorkSummary } from "@/lib/work-orders/paused-work";
import { ACTIVE_JOB_CARD_STATUSES, CLOSURE_REQUESTED_STATUS } from "@/lib/work-orders/simplified-status-display";

// Work Session Time Tracking and Labor Cost Calculation Unit 8, Task 8.
//
// Reports/aggregation foundation — used today for the Job Card detail
// page's Work Time Tracking section, and available for a future Manager
// dashboard/reports unit without re-deriving this logic. Cancelled sessions
// are excluded from every total (soft-cancel removes a session from cost/
// hours, but the row itself is kept for audit history).

type DbClient = typeof prisma | BackendTransaction;

// Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 5/6/8/9:
// the actual classifier lives in lib/work-orders/hours-variance.ts (a
// client-safe file, no "server-only" import) since several CLIENT
// components (ClosureReviewModal, WorkerSessionRow, etc.) need to call it
// directly — importing anything from THIS file (server-only) would break
// their build. Re-exported here too so server-side callers of this file can
// still import both from one place if convenient.
export {
  computeHoursVariance,
  hoursVarianceTone,
  type HoursVariance,
  type HoursVarianceStatus,
  // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 2: same
  // re-export-for-convenience convention as computeHoursVariance above —
  // the real client-safe implementation lives in hours-variance.ts.
  deriveSimpleWorkerState,
  simpleWorkerStateTone,
  type SimpleWorkerState,
} from "@/lib/work-orders/hours-variance";

export type WorkerSessionStatus = "Not Started" | "Active" | "Paused" | "Completed";

export type WorkerLaborRow = {
  worker_assignment_id: string;
  // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 2/4: the
  // roster row's own WorkOrderWorkerAssignment.status ("active" | "finished"
  // | "removed" — removed rows are never fetched here in the first place).
  // Combined with `status` below via deriveSimpleWorkerState() to get the
  // 4 simple UI states (Not Started/Working/Paused/Finished) and to power
  // the closure-readiness guard — a zero-cost passthrough of a column
  // already in memory, same convention as estimated_hours below.
  assignment_status: string;
  worker_id: string;
  worker_name: string;
  worker_role: string;
  hourly_rate_snapshot: number;
  status: WorkerSessionStatus;
  total_minutes: number;
  // Minutes of total_minutes entered manually on this assignment. > 0 means
  // "Manual Time Recorded": a plain Start is refused for this assignment
  // (startWorkSession) — new work goes through Record Additional Work.
  manual_minutes: number;
  total_hours: number;
  total_amount: number;
  active_session_id: string | null;
  // Premium Job Card Detail Page Redesign Unit 8C.2, Task 7: passthrough of
  // the active session's already-fetched started_at, purely for a
  // client-side ticking display timer — not used in any duration/cost
  // calculation (that's still duration_minutes/calculated_amount, computed
  // server-side exactly as before).
  active_session_started_at: string | null;
  // Daily Activity / Active Job Cards Work Tracking Unit 9, Task 5: optional
  // — only populated by getWorkOrderLaborSummariesBulk() below (the single-
  // work-order getWorkOrderLaborSummary() leaves these undefined, matching
  // its existing return shape exactly so the Job Card detail page's call
  // site is unaffected).
  today_minutes?: number;
  today_hours?: number;
  // One-Screen Manager Dashboard Unit 10, Task 5: same optional-only-via-
  // the-bulk-function convention as today_minutes/today_hours above.
  today_amount?: number;
  // Manager Dashboard Closure Requests Modal Unit 10G (Task 3/4 follow-up):
  // same optional-only-via-the-bulk-function convention — skill_category is
  // a plain passthrough of the worker's profile (no new query, added to the
  // same worker_profiles select the bulk function already does); sessions_count
  // is a free byproduct of the same per-assignment session grouping the bulk
  // function already computes for the totals below (rows.length), not a new
  // query either.
  skill_category?: string | null;
  sessions_count?: number;
  // Manager Dashboard Labor Cost Period Summary Unit 10G.5, Task 4/5:
  // same optional-only-via-the-bulk-function convention as today_minutes
  // above — the per-worker session rows are already fetched with no date
  // filter, so week/month are extra in-memory buckets over the same rows,
  // not a new query. Same Sunday-start week boundary getWorkerActivityDetail
  // already established.
  week_minutes?: number;
  week_hours?: number;
  week_amount?: number;
  month_minutes?: number;
  month_hours?: number;
  month_amount?: number;
  // Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 2/6:
  // optional per-worker planning estimate (WorkOrderWorkerAssignment.
  // estimated_hours), passed through as-is — never used to recompute
  // duration_minutes/calculated_amount, only ever compared against
  // total_hours via computeHoursVariance() above. Always populated (not a
  // bulk-only field like today_*/week_*/month_* above) since the assignment
  // row is already fetched with no `select` clause in both functions below,
  // so this is a zero-cost passthrough of a column already in memory.
  estimated_hours: number | null;
  // Supervisor's Involvement (lib/work-orders/supervisor-involvement.ts):
  // 'supervision_only' | 'worked' on a Supervisor row, null = not stated.
  supervisor_involvement: string | null;
};

export type WorkOrderLaborSummary = {
  workers: WorkerLaborRow[];
  total_minutes: number;
  total_hours: number;
  total_amount: number;
  has_active_session: boolean;
};

// Job Card-level totals + per-worker breakdown, for the Job Card detail page
// and (Task 10) the closure-blocking guard's "any active session" check.
export async function getWorkOrderLaborSummary(db: DbClient, workOrderId: string): Promise<WorkOrderLaborSummary> {
  const [assignments, sessions] = await Promise.all([
    // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 3: widened
    // from "active"-only to also include "finished" — a worker who has
    // completed their work on this Job Card must keep showing here (with
    // their real accumulated hours/cost), not disappear from the roster the
    // moment Finish Work is clicked. "removed" rows stay excluded, same as
    // before — that value alone means "taken off this roster entirely."
    db.workOrderWorkerAssignment.findMany({
      where: { work_order_id: workOrderId, status: { in: ["active", "finished"] } },
      include: { worker_profiles: { select: { id: true, name: true } } },
      orderBy: [{ worker_role: "asc" }, { assigned_at: "asc" }],
    }),
    db.workOrderWorkSession.findMany({
      where: { work_order_id: workOrderId, status: { not: "Cancelled" } },
      orderBy: { started_at: "desc" },
    }),
  ]);

  const sessionsByAssignment = new Map<string, typeof sessions>();
  for (const s of sessions) {
    const list = sessionsByAssignment.get(s.worker_assignment_id) ?? [];
    list.push(s);
    sessionsByAssignment.set(s.worker_assignment_id, list);
  }

  let totalMinutes = 0;
  let totalAmount = 0;
  let hasActiveSession = false;

  const workers: WorkerLaborRow[] = assignments.map((a) => {
    const rows = sessionsByAssignment.get(a.id) ?? [];
    const minutes = rows.reduce((sum, r) => sum + r.duration_minutes, 0);
    // Manually entered minutes on THIS assignment (non-cancelled rows only).
    const manualMinutes = rows.reduce((sum, r) => sum + (r.is_manual_entry ? r.duration_minutes : 0), 0);
    const amount = rows.reduce((sum, r) => sum + Number(r.calculated_amount), 0);
    totalMinutes += minutes;
    totalAmount += amount;

    const activeSession = rows.find((r) => r.status === "Active") ?? null;
    if (activeSession) hasActiveSession = true;
    // The timer state comes from the latest TIMER period (rows ordered
    // started_at desc): a manual entry dated later never hides a paused timer.
    const latest = rows.find((r) => !r.is_manual_entry) ?? null;

    let status: WorkerSessionStatus = "Not Started";
    if (activeSession) status = "Active";
    else if (latest) status = latest.status === "Paused" ? "Paused" : "Completed";

    return {
      worker_assignment_id: a.id,
      worker_id: a.worker_id,
      worker_name: a.worker_profiles.name,
      worker_role: a.worker_role,
      hourly_rate_snapshot: Number(a.hourly_rate_snapshot),
      assignment_status: a.status,
      status,
      total_minutes: minutes,
      manual_minutes: manualMinutes,
      // Non-cancelled periods (Manager: "Edit Hours" vs "Add Hours").
      sessions_count: rows.length,
      total_hours: Math.round((minutes / 60) * 100) / 100,
      total_amount: Math.round(amount * 1000) / 1000,
      active_session_id: activeSession?.id ?? null,
      active_session_started_at: activeSession?.started_at.toISOString() ?? null,
      estimated_hours: a.estimated_hours !== null ? Number(a.estimated_hours) : null,
      supervisor_involvement: a.supervisor_involvement ?? null,
    };
  });

  return {
    workers,
    total_minutes: totalMinutes,
    total_hours: Math.round((totalMinutes / 60) * 100) / 100,
    total_amount: Math.round(totalAmount * 1000) / 1000,
    has_active_session: hasActiveSession,
  };
}

// Daily Activity / Active Job Cards Work Tracking Unit 9, Task 11: bulk
// variant of getWorkOrderLaborSummary above, for a page listing up to ~50
// active Job Cards — calling the single-work-order version in a loop would
// be 2 queries PER Job Card (N+1). This runs the same 2 queries once, scoped
// across every requested Job Card, then applies the EXACT same per-worker
// computation loop as the single-work-order version (copied, not
// reimplemented) so the numbers can never drift between the two pages.
// Adds today_minutes/today_amount per Job Card (Task 2's "Total Labor Hours
// Today"/"Labor Cost Today" summary cards) — a session's duration/amount
// still comes from the same stored duration_minutes/calculated_amount
// (Unit 8, untouched); "today" only filters WHICH sessions get summed, nothing
// about how a session's own duration is calculated.
export type DailyActivityLaborSummary = WorkOrderLaborSummary & {
  today_minutes: number;
  today_amount: number;
  // Manager Dashboard Labor Cost Period Summary Unit 10G.5, Task 4/5: same
  // "already-fetched rows, extra in-memory bucket" extension as today_*
  // above — see the week/month comment on WorkerLaborRow.
  week_minutes: number;
  week_amount: number;
  month_minutes: number;
  month_amount: number;
};

export async function getWorkOrderLaborSummariesBulk(
  db: DbClient,
  workOrderIds: string[]
): Promise<Map<string, DailyActivityLaborSummary>> {
  const result = new Map<string, DailyActivityLaborSummary>();
  if (workOrderIds.length === 0) return result;

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  // Unit 10G.5 — same Sunday-start week boundary getWorkerActivityDetail
  // already established (RECAFCO is Kuwait-based, Sunday-Thursday work week).
  const weekStart = new Date(todayStart);
  weekStart.setDate(weekStart.getDate() - weekStart.getDay());
  const monthStart = new Date(todayStart.getFullYear(), todayStart.getMonth(), 1);

  const [assignments, sessions] = await Promise.all([
    // Unit 10G.53, Task 3: same "active" + "finished" widen as
    // getWorkOrderLaborSummary above — this bulk variant feeds the Daily
    // Activity board, so a finished worker must keep showing there too.
    db.workOrderWorkerAssignment.findMany({
      where: { work_order_id: { in: workOrderIds }, status: { in: ["active", "finished"] } },
      include: { worker_profiles: { select: { id: true, name: true, skill_category: true } } },
      orderBy: [{ worker_role: "asc" }, { assigned_at: "asc" }],
    }),
    db.workOrderWorkSession.findMany({
      where: { work_order_id: { in: workOrderIds }, status: { not: "Cancelled" } },
      orderBy: { started_at: "desc" },
    }),
  ]);

  const assignmentsByWorkOrder = new Map<string, typeof assignments>();
  for (const a of assignments) {
    const list = assignmentsByWorkOrder.get(a.work_order_id) ?? [];
    list.push(a);
    assignmentsByWorkOrder.set(a.work_order_id, list);
  }
  const sessionsByAssignment = new Map<string, typeof sessions>();
  for (const s of sessions) {
    const list = sessionsByAssignment.get(s.worker_assignment_id) ?? [];
    list.push(s);
    sessionsByAssignment.set(s.worker_assignment_id, list);
  }

  for (const workOrderId of workOrderIds) {
    const woAssignments = assignmentsByWorkOrder.get(workOrderId) ?? [];
    let totalMinutes = 0;
    let totalAmount = 0;
    let todayMinutes = 0;
    let todayAmount = 0;
    let weekMinutes = 0;
    let weekAmount = 0;
    let monthMinutes = 0;
    let monthAmount = 0;
    let hasActiveSession = false;

    const workers: WorkerLaborRow[] = woAssignments.map((a) => {
      const rows = sessionsByAssignment.get(a.id) ?? [];
      const minutes = rows.reduce((sum, r) => sum + r.duration_minutes, 0);
      // Manually entered minutes on THIS assignment (non-cancelled rows only).
      const manualMinutes = rows.reduce((sum, r) => sum + (r.is_manual_entry ? r.duration_minutes : 0), 0);
      const amount = rows.reduce((sum, r) => sum + Number(r.calculated_amount), 0);
      totalMinutes += minutes;
      totalAmount += amount;

      // "Today"/"This Week"/"This Month" — sessions bucketed by started_at,
      // same simple day-boundary convention as every other period figure in
      // this app (getWorkerActivityDetail's Today/Week/Month, and every
      // other "today" KPI elsewhere use started_at/created_at >= boundary).
      // Tracked per worker (Task 5's "Today's worked time" row) as well as
      // summed into the Job Card-level totals below (Task 2's KPI card /
      // Unit 10G.5's Labor Snapshot period summary). One-Screen Manager
      // Dashboard Unit 10, Task 5: today_amount is also tracked per worker
      // — the Manager dashboard's "top workers" snapshot needs a real
      // per-worker figure, not an hourly_rate_snapshot*hours approximation.
      // Manager Dashboard Labor Cost Period Summary Unit 10G.5, Task 5: same
      // stored calculated_amount per session, just wider sums — no
      // calculation logic changed, and cancelled sessions are already
      // excluded by the outer sessions query (status: { not: "Cancelled" }),
      // so a corrected session's CURRENT (post-correction) duration_minutes/
      // calculated_amount is what gets summed here, automatically.
      let workerTodayMinutes = 0;
      let workerTodayAmount = 0;
      let workerWeekMinutes = 0;
      let workerWeekAmount = 0;
      let workerMonthMinutes = 0;
      let workerMonthAmount = 0;
      for (const r of rows) {
        if (r.started_at >= monthStart) {
          workerMonthMinutes += r.duration_minutes;
          workerMonthAmount += Number(r.calculated_amount);
          monthAmount += Number(r.calculated_amount);
          if (r.started_at >= weekStart) {
            workerWeekMinutes += r.duration_minutes;
            workerWeekAmount += Number(r.calculated_amount);
            weekAmount += Number(r.calculated_amount);
          }
          if (r.started_at >= todayStart) {
            workerTodayMinutes += r.duration_minutes;
            workerTodayAmount += Number(r.calculated_amount);
            todayAmount += Number(r.calculated_amount);
          }
        }
      }
      todayMinutes += workerTodayMinutes;
      weekMinutes += workerWeekMinutes;
      monthMinutes += workerMonthMinutes;

      const activeSession = rows.find((r) => r.status === "Active") ?? null;
      if (activeSession) hasActiveSession = true;
      // Timer state from the latest timer period (see getWorkOrderLaborSummary).
      const latest = rows.find((r) => !r.is_manual_entry) ?? null;

      let status: WorkerSessionStatus = "Not Started";
      if (activeSession) status = "Active";
      else if (latest) status = latest.status === "Paused" ? "Paused" : "Completed";

      return {
        worker_assignment_id: a.id,
        worker_id: a.worker_id,
        worker_name: a.worker_profiles.name,
        worker_role: a.worker_role,
        hourly_rate_snapshot: Number(a.hourly_rate_snapshot),
        assignment_status: a.status,
        status,
        total_minutes: minutes,
        manual_minutes: manualMinutes,
        total_hours: Math.round((minutes / 60) * 100) / 100,
        total_amount: Math.round(amount * 1000) / 1000,
        active_session_id: activeSession?.id ?? null,
        active_session_started_at: activeSession?.started_at.toISOString() ?? null,
        today_minutes: workerTodayMinutes,
        today_hours: Math.round((workerTodayMinutes / 60) * 100) / 100,
        today_amount: Math.round(workerTodayAmount * 1000) / 1000,
        week_minutes: workerWeekMinutes,
        week_hours: Math.round((workerWeekMinutes / 60) * 100) / 100,
        week_amount: Math.round(workerWeekAmount * 1000) / 1000,
        month_minutes: workerMonthMinutes,
        month_hours: Math.round((workerMonthMinutes / 60) * 100) / 100,
        month_amount: Math.round(workerMonthAmount * 1000) / 1000,
        skill_category: a.worker_profiles.skill_category,
        sessions_count: rows.length,
        estimated_hours: a.estimated_hours !== null ? Number(a.estimated_hours) : null,
      supervisor_involvement: a.supervisor_involvement ?? null,
      };
    });

    result.set(workOrderId, {
      workers,
      total_minutes: totalMinutes,
      total_hours: Math.round((totalMinutes / 60) * 100) / 100,
      total_amount: Math.round(totalAmount * 1000) / 1000,
      has_active_session: hasActiveSession,
      today_minutes: todayMinutes,
      today_amount: Math.round(todayAmount * 1000) / 1000,
      week_minutes: weekMinutes,
      week_amount: Math.round(weekAmount * 1000) / 1000,
      month_minutes: monthMinutes,
      month_amount: Math.round(monthAmount * 1000) / 1000,
    });
  }

  return result;
}

// Manager Dashboard Labor Cost Period Summary Unit 10G.5, Task 2/4/5: a true
// company-wide (visibility-scoped) Today/This Week/This Month labor total —
// deliberately NOT derived from getWorkOrderLaborSummariesBulk's per-Job-Card
// figures above, because that function (as called from the Manager
// dashboard) is only ever fed the ~30 most-recently-updated ACTIVE Job
// Cards. A Job Card worked on this week but already Closed (and so outside
// that active sample) would silently disappear from a week/month total
// derived that way — exactly the "looks like it's not updating" confusion
// this unit exists to fix. This is a separate, lightweight read instead:
// one query, bounded to the current month (the widest period asked for),
// scoped by the caller's own work-order visibility filter through the
// work_orders relation, with today/week/month bucketed in-memory over the
// same rows — same "fetch once, bucket by boundary" convention
// getWorkerActivityDetail already established, and the same started_at
// boundary/duration_minutes/calculated_amount every other total in this
// file already uses (cancelled sessions excluded by the query itself, and a
// corrected session's current stored values are summed automatically since
// nothing here re-derives them).
export type LaborPeriodTotals = {
  today: { hours: number; amount: number };
  week: { hours: number; amount: number };
  month: { hours: number; amount: number };
};

export async function getLaborPeriodTotals(
  db: DbClient,
  opts: {
    workOrderWhere: Prisma.work_ordersWhereInput;
    todayStart: Date;
    weekStart: Date;
    monthStart: Date;
  }
): Promise<LaborPeriodTotals> {
  const sessions = await db.workOrderWorkSession.findMany({
    where: {
      status: { not: "Cancelled" },
      started_at: { gte: opts.monthStart },
      work_orders: { is: opts.workOrderWhere },
    },
    select: { started_at: true, duration_minutes: true, calculated_amount: true },
  });

  let todayMinutes = 0;
  let todayAmount = 0;
  let weekMinutes = 0;
  let weekAmount = 0;
  let monthMinutes = 0;
  let monthAmount = 0;

  for (const s of sessions) {
    const minutes = s.duration_minutes;
    const amount = Number(s.calculated_amount);
    monthMinutes += minutes;
    monthAmount += amount;
    if (s.started_at >= opts.weekStart) {
      weekMinutes += minutes;
      weekAmount += amount;
    }
    if (s.started_at >= opts.todayStart) {
      todayMinutes += minutes;
      todayAmount += amount;
    }
  }

  return {
    today: { hours: Math.round((todayMinutes / 60) * 100) / 100, amount: Math.round(todayAmount * 1000) / 1000 },
    week: { hours: Math.round((weekMinutes / 60) * 100) / 100, amount: Math.round(weekAmount * 1000) / 1000 },
    month: { hours: Math.round((monthMinutes / 60) * 100) / 100, amount: Math.round(monthAmount * 1000) / 1000 },
  };
}

export type SessionRow = {
  id: string;
  started_at: string;
  paused_at: string | null;
  stopped_at: string | null;
  status: string;
  duration_minutes: number;
  hourly_rate_snapshot: number;
  calculated_amount: number;
  is_manual_entry: boolean;
  notes: string | null;
  correction_reason: string | null;
  entered_by_name: string | null;
  edited_by_name: string | null;
  // Job Card Deletion and Worker Time Correction: the first recorded values
  // (null when the period was never changed) and any correction waiting for
  // Manager review.
  original_started_at: string | null;
  original_ended_at: string | null;
  original_duration_minutes: number | null;
  pending_correction: {
    corrected_started_at: string;
    corrected_ended_at: string;
    corrected_duration_minutes: number;
    requested_by_name: string;
  } | null;
  // Worker time single closure approval: how a manual period was entered
  // (times not known = show the date only; span = hours over a date range,
  // duration_minutes is the worked time), when the row was saved, and —
  // for span periods — other periods of the same worker inside those dates
  // (Job Card numbers), flagged for the Manager.
  start_time_known: boolean;
  end_time_known: boolean;
  period_is_span: boolean;
  // 'recorded' or 'manager_adjustment' (effective hours set by a Manager).
  duration_source: string;
  created_at: string;
  possible_conflicts: string[];
};

// "View Sessions" — full session history for one worker assignment,
// including cancelled rows (so a correction trail stays visible), newest
// first. `includeCosts: false` zeroes the rate/amount fields so they never
// leave the server for a viewer without cost permission.
export async function getSessionsForAssignment(
  workerAssignmentId: string,
  opts: { includeCosts: boolean } = { includeCosts: true }
): Promise<SessionRow[]> {
  const rows = await prisma.workOrderWorkSession.findMany({
    where: { worker_assignment_id: workerAssignmentId },
    include: {
      profiles_entered_by: { select: { full_name: true } },
      profiles_edited_by: { select: { full_name: true } },
      time_corrections: {
        where: { status: "Pending" },
        include: { profiles_requested_by: { select: { full_name: true } } },
        take: 1,
      },
    },
    orderBy: { started_at: "desc" },
  });
  // Possible conflicts for span periods: the worker's other non-cancelled
  // periods (any Job Card) inside the span's dates. Never used to block.
  const spans = rows.filter((r) => r.period_is_span && r.status !== "Cancelled");
  const others = spans.length
    ? await prisma.workOrderWorkSession.findMany({
        where: {
          worker_id: spans[0].worker_id,
          status: { not: "Cancelled" },
          started_at: { lt: new Date(Math.max(...spans.map((r) => (r.stopped_at ?? r.started_at).getTime()))) },
        },
        select: { id: true, started_at: true, stopped_at: true, paused_at: true, work_orders: { select: { work_order_number: true } } },
      })
    : [];
  const conflictsFor = (r: (typeof rows)[number]): string[] => {
    if (!r.period_is_span || r.status === "Cancelled") return [];
    const end = r.stopped_at ?? r.started_at;
    return others
      .filter((o) => o.id !== r.id && o.started_at < end && r.started_at < (o.stopped_at ?? o.paused_at ?? new Date()))
      .map((o) => o.work_orders.work_order_number ?? "another Job Card");
  };
  return rows.map((r) => {
    const pending = r.time_corrections[0] ?? null;
    return {
      id: r.id,
      started_at: r.started_at.toISOString(),
      paused_at: r.paused_at?.toISOString() ?? null,
      stopped_at: r.stopped_at?.toISOString() ?? null,
      status: r.status,
      duration_minutes: r.duration_minutes,
      hourly_rate_snapshot: opts.includeCosts ? Number(r.hourly_rate_snapshot) : 0,
      calculated_amount: opts.includeCosts ? Number(r.calculated_amount) : 0,
      is_manual_entry: r.is_manual_entry,
      notes: r.notes,
      correction_reason: r.correction_reason,
      entered_by_name: r.profiles_entered_by?.full_name ?? null,
      edited_by_name: r.profiles_edited_by?.full_name ?? null,
      original_started_at: r.original_started_at?.toISOString() ?? null,
      original_ended_at: r.original_ended_at?.toISOString() ?? null,
      original_duration_minutes: r.original_duration_minutes,
      pending_correction: pending
        ? {
            corrected_started_at: pending.corrected_started_at.toISOString(),
            corrected_ended_at: pending.corrected_ended_at.toISOString(),
            corrected_duration_minutes: pending.corrected_duration_minutes,
            requested_by_name: pending.profiles_requested_by.full_name,
          }
        : null,
      start_time_known: r.start_time_known,
      end_time_known: r.end_time_known,
      period_is_span: r.period_is_span,
      duration_source: r.duration_source,
      created_at: r.created_at.toISOString(),
      possible_conflicts: conflictsFor(r),
    };
  });
}

// Future Manager dashboard/reports foundation (Task 8) — not wired to any
// page yet, but ready: totals per worker across every Job Card, optionally
// scoped to a date range, plus a live "who's working right now" list.

export async function getWorkerLaborTotals(opts?: { workerId?: string; from?: Date; to?: Date }) {
  const rows = await prisma.workOrderWorkSession.groupBy({
    by: ["worker_id"],
    where: {
      status: { not: "Cancelled" },
      ...(opts?.workerId ? { worker_id: opts.workerId } : {}),
      ...(opts?.from || opts?.to
        ? { started_at: { ...(opts?.from ? { gte: opts.from } : {}), ...(opts?.to ? { lte: opts.to } : {}) } }
        : {}),
    },
    _sum: { duration_minutes: true, calculated_amount: true },
  });
  const workerIds = rows.map((r) => r.worker_id);
  const workers = workerIds.length
    ? await prisma.workerProfile.findMany({ where: { id: { in: workerIds } }, select: { id: true, name: true } })
    : [];
  const nameById = new Map(workers.map((w) => [w.id, w.name]));

  return rows
    .map((r) => ({
      worker_id: r.worker_id,
      worker_name: nameById.get(r.worker_id) ?? "Unknown",
      total_minutes: r._sum.duration_minutes ?? 0,
      total_hours: Math.round(((r._sum.duration_minutes ?? 0) / 60) * 100) / 100,
      total_amount: Math.round(Number(r._sum.calculated_amount ?? 0) * 1000) / 1000,
    }))
    .sort((a, b) => b.total_minutes - a.total_minutes);
}

export async function getActiveWorkSessions() {
  const rows = await prisma.workOrderWorkSession.findMany({
    where: { status: "Active" },
    include: {
      worker_profiles: { select: { name: true } },
      work_orders: { select: { work_order_number: true } },
    },
    orderBy: { started_at: "asc" },
  });
  return rows.map((r) => ({
    id: r.id,
    work_order_id: r.work_order_id,
    work_order_number: r.work_orders.work_order_number,
    worker_name: r.worker_profiles.name,
    started_at: r.started_at.toISOString(),
  }));
}

// Worker Activity Dashboard Unit 9F, Task 7/12: the "future Manager
// dashboard/reports foundation" comment above (Task 8, Unit 8) is now wired
// up — this is the first real consumer. Bulk, per-worker version of the
// same status derivation getWorkOrderLaborSummary already uses (Active
// session -> Working Now, latest open session Paused -> Paused, an active
// assignment with no open session -> Assigned, otherwise -> Available),
// plus today/month-to-date totals and which Job Card (if any) each worker
// is currently on. Four queries total regardless of worker count — no
// per-worker loop, no N+1.
export type WorkerActivityStatus = "Working Now" | "Paused" | "Assigned" | "Available";

export type WorkerCurrentJobCard = {
  work_order_id: string;
  work_order_number: string | null;
  status: string;
  issue: string;
  asset_label: string | null;
  // Worker Activity Manager Hours and Payment Detail Unit 10C, Task 8: the
  // CURRENT assignment's own rate snapshot — distinct from the worker
  // profile's present-day hourly_rate (shown separately, if at all, as
  // "Current profile rate"). Never used to recompute an already-stored
  // session's calculated_amount; purely a display passthrough.
  worker_assignment_id: string;
  hourly_rate_snapshot: number;
  // Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 10:
  // this worker's own estimate on their current Job Card, if set — a plain
  // passthrough of WorkOrderWorkerAssignment.estimated_hours, shown
  // alongside (not replacing) the existing today/month totals below.
  estimated_hours: number | null;
};

export type WorkerActivitySummary = {
  status: WorkerActivityStatus;
  current_job_card: WorkerCurrentJobCard | null;
  active_session_started_at: string | null;
  today_minutes: number;
  today_hours: number;
  today_amount: number;
  month_minutes: number;
  month_hours: number;
  month_amount: number;
  active_assignment_count: number;
};

export async function getWorkerActivitySummaries(
  db: DbClient,
  workerIds: string[]
): Promise<Map<string, WorkerActivitySummary>> {
  const result = new Map<string, WorkerActivitySummary>();
  if (workerIds.length === 0) return result;

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const monthStart = new Date(todayStart.getFullYear(), todayStart.getMonth(), 1);

  const [assignments, todayTotals, monthTotals] = await Promise.all([
    // Paused Workers Count Fix: only assignments on open Job Cards (not
    // Closed, not deleted) can make a worker Working / Paused / Assigned.
    db.workOrderWorkerAssignment.findMany({
      // Same open-work scope as getPausedWorkSummary / Daily Activity.
      where: {
        worker_id: { in: workerIds },
        status: "active",
        work_orders: {
          is: {
            deleted_at: null,
            status: { not: "Closed" },
            OR: [
              { status: { in: ACTIVE_JOB_CARD_STATUSES } },
              { status: CLOSURE_REQUESTED_STATUS },
              { work_order_work_sessions: { some: { status: "Active" } } },
            ],
          },
        },
      },
      orderBy: { assigned_at: "desc" },
      select: {
        id: true,
        worker_id: true,
        hourly_rate_snapshot: true,
        estimated_hours: true,
        work_orders: {
          select: {
            id: true,
            work_order_number: true,
            status: true,
            operator_complaint: true,
            description_of_work: true,
            assets: { select: { asset_name: true, plate_number: true } },
          },
        },
      },
    }),
    db.workOrderWorkSession.groupBy({
      by: ["worker_id"],
      where: { worker_id: { in: workerIds }, status: { not: "Cancelled" }, started_at: { gte: todayStart } },
      _sum: { duration_minutes: true, calculated_amount: true },
    }),
    db.workOrderWorkSession.groupBy({
      by: ["worker_id"],
      where: { worker_id: { in: workerIds }, status: { not: "Cancelled" }, started_at: { gte: monthStart } },
      _sum: { duration_minutes: true, calculated_amount: true },
    }),
  ]);

  const assignmentIds = assignments.map((a) => a.id);
  // Current timer state per assignment from its TIMER periods, with the
  // shared rule (lib/work-orders/paused-work.ts): an old "Paused" row that a
  // later period superseded is not a current pause.
  const timerPeriods = assignmentIds.length
    ? await db.workOrderWorkSession.findMany({
        where: { worker_assignment_id: { in: assignmentIds }, status: { not: "Cancelled" }, is_manual_entry: false },
        select: { worker_assignment_id: true, status: true, started_at: true, is_manual_entry: true },
      })
    : [];
  const periodsByAssignment = new Map<string, typeof timerPeriods>();
  for (const s of timerPeriods) {
    const list = periodsByAssignment.get(s.worker_assignment_id) ?? [];
    list.push(s);
    periodsByAssignment.set(s.worker_assignment_id, list);
  }
  const sessionByAssignment = new Map<string, { status: "Active" | "Paused"; started_at: Date }>();
  for (const [assignmentId, list] of periodsByAssignment) {
    const state = timerStateOf(list);
    if (state === "Active") sessionByAssignment.set(assignmentId, { status: "Active", started_at: list.find((x) => x.status === "Active")!.started_at });
    else if (state === "Paused") sessionByAssignment.set(assignmentId, { status: "Paused", started_at: list[0].started_at });
  }

  const todayByWorker = new Map(todayTotals.map((t) => [t.worker_id, t]));
  const monthByWorker = new Map(monthTotals.map((t) => [t.worker_id, t]));

  const assignmentsByWorker = new Map<string, typeof assignments>();
  for (const a of assignments) {
    const list = assignmentsByWorker.get(a.worker_id) ?? [];
    list.push(a);
    assignmentsByWorker.set(a.worker_id, list);
  }

  for (const workerId of workerIds) {
    const workerAssignments = assignmentsByWorker.get(workerId) ?? [];
    // Prefer whichever assignment currently has an open session (Working
    // Now beats a second, dormant assignment); otherwise the most recently
    // assigned one (already the fetch order).
    // Working beats Paused beats a dormant assignment.
    const chosen =
      workerAssignments.find((a) => sessionByAssignment.get(a.id)?.status === "Active") ??
      workerAssignments.find((a) => sessionByAssignment.has(a.id)) ??
      workerAssignments[0] ??
      null;
    const openSession = chosen ? sessionByAssignment.get(chosen.id) ?? null : null;

    const status: WorkerActivityStatus =
      openSession?.status === "Active" ? "Working Now" : openSession?.status === "Paused" ? "Paused" : chosen ? "Assigned" : "Available";

    const currentJobCard: WorkerCurrentJobCard | null = chosen
      ? {
          work_order_id: chosen.work_orders.id,
          work_order_number: chosen.work_orders.work_order_number,
          status: chosen.work_orders.status,
          issue: chosen.work_orders.operator_complaint || chosen.work_orders.description_of_work || "No issue description",
          asset_label: chosen.work_orders.assets
            ? `${chosen.work_orders.assets.asset_name}${chosen.work_orders.assets.plate_number ? ` (${chosen.work_orders.assets.plate_number})` : ""}`
            : null,
          worker_assignment_id: chosen.id,
          hourly_rate_snapshot: Number(chosen.hourly_rate_snapshot),
          estimated_hours: chosen.estimated_hours !== null ? Number(chosen.estimated_hours) : null,
        }
      : null;

    const todayRow = todayByWorker.get(workerId);
    const monthRow = monthByWorker.get(workerId);
    const todayMinutes = todayRow?._sum.duration_minutes ?? 0;
    const monthMinutes = monthRow?._sum.duration_minutes ?? 0;

    result.set(workerId, {
      status,
      current_job_card: currentJobCard,
      active_session_started_at: openSession?.status === "Active" ? openSession.started_at.toISOString() : null,
      today_minutes: todayMinutes,
      today_hours: Math.round((todayMinutes / 60) * 100) / 100,
      today_amount: Math.round(Number(todayRow?._sum.calculated_amount ?? 0) * 1000) / 1000,
      month_minutes: monthMinutes,
      month_hours: Math.round((monthMinutes / 60) * 100) / 100,
      month_amount: Math.round(Number(monthRow?._sum.calculated_amount ?? 0) * 1000) / 1000,
      active_assignment_count: workerAssignments.length,
    });
  }

  return result;
}

// Worker Activity Manager Hours and Payment Detail Unit 10C, Task 3/4/5/6/12
// — a single worker's detail breakdown for the Worker Activity Detail modal:
// Today/This Week/This Month totals, a per-Job-Card breakdown across the
// current month (with per-period sub-figures so the modal's tabs don't need
// separate queries), and a recent session history list (latest 20 of the
// current month, every status including Cancelled, so a correction/
// cancellation trail stays visible — the same "cancelled rows kept for audit
// history" rule getSessionsForAssignment already follows). Exactly one
// session query, scoped to one worker and one month window — no per-Job-Card
// loop, no N+1.
//
// Task 4 — week boundary: no "start of week" convention existed anywhere in
// this codebase before this unit (confirmed by search). RECAFCO is a
// Kuwait-based company on a Sunday-Thursday work week, so "this week" is
// defined here as the most recent Sunday 00:00 through now — establishing,
// not assuming, a convention; documented here since nothing else in the
// codebase decides this today.
export type WorkerActivityPeriodTotal = { hours: number; amount: number; jobCardCount: number };

export type WorkerActivityJobCardBreakdown = {
  workOrderId: string;
  workOrderAssignmentId: string;
  workOrderNumber: string | null;
  assetLabel: string | null;
  issue: string;
  lastActivityAt: string;
  hoursToday: number;
  amountToday: number;
  hoursWeek: number;
  amountWeek: number;
  hoursMonth: number;
  amountMonth: number;
  currentSessionStatus: "Active" | "Paused" | null;
};

export type WorkerActivitySessionRow = {
  id: string;
  workOrderId: string;
  workOrderNumber: string | null;
  workerAssignmentId: string;
  assetLabel: string | null;
  startedAt: string;
  pausedAt: string | null;
  stoppedAt: string | null;
  durationMinutes: number;
  status: string;
  calculatedAmount: number;
  isManualEntry: boolean;
  correctionReason: string | null;
  // Manager Worker Time Correction Enhancement Unit 10C.1, Task 7: whoever
  // corrected this session, for the "Corrected by {name}" line — same
  // profiles_edited_by relation getSessionsForAssignment already resolves.
  editedByName: string | null;
};

export type WorkerActivityDetail = {
  today: WorkerActivityPeriodTotal;
  week: WorkerActivityPeriodTotal;
  month: WorkerActivityPeriodTotal;
  jobCards: WorkerActivityJobCardBreakdown[];
  recentSessions: WorkerActivitySessionRow[];
};

export async function getWorkerActivityDetail(db: DbClient, workerId: string): Promise<WorkerActivityDetail> {
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const weekStart = new Date(todayStart);
  weekStart.setDate(weekStart.getDate() - weekStart.getDay());
  const monthStart = new Date(todayStart.getFullYear(), todayStart.getMonth(), 1);

  const sessions = await db.workOrderWorkSession.findMany({
    where: { worker_id: workerId, started_at: { gte: monthStart } },
    orderBy: { started_at: "desc" },
    select: {
      id: true,
      work_order_id: true,
      worker_assignment_id: true,
      started_at: true,
      paused_at: true,
      stopped_at: true,
      status: true,
      duration_minutes: true,
      calculated_amount: true,
      is_manual_entry: true,
      correction_reason: true,
      profiles_edited_by: { select: { full_name: true } },
      work_orders: {
        select: {
          work_order_number: true,
          operator_complaint: true,
          description_of_work: true,
          assets: { select: { asset_name: true, plate_number: true } },
        },
      },
    },
  });

  let todayMinutes = 0, todayAmount = 0;
  let weekMinutes = 0, weekAmount = 0;
  let monthMinutes = 0, monthAmount = 0;
  const todayJobCards = new Set<string>();
  const weekJobCards = new Set<string>();
  const monthJobCards = new Set<string>();

  const jobCardMap = new Map<string, WorkerActivityJobCardBreakdown>();

  for (const s of sessions) {
    const assetLabel = s.work_orders.assets
      ? `${s.work_orders.assets.asset_name}${s.work_orders.assets.plate_number ? ` (${s.work_orders.assets.plate_number})` : ""}`
      : null;
    let jc = jobCardMap.get(s.work_order_id);
    if (!jc) {
      jc = {
        workOrderId: s.work_order_id,
        workOrderAssignmentId: s.worker_assignment_id,
        workOrderNumber: s.work_orders.work_order_number,
        assetLabel,
        issue: s.work_orders.operator_complaint || s.work_orders.description_of_work || "No issue description",
        lastActivityAt: s.started_at.toISOString(), // sessions are desc-ordered, so the first hit is the most recent
        hoursToday: 0, amountToday: 0, hoursWeek: 0, amountWeek: 0, hoursMonth: 0, amountMonth: 0,
        currentSessionStatus: null,
      };
      jobCardMap.set(s.work_order_id, jc);
    }

    // Cancelled sessions are kept in recentSessions (below) for audit
    // visibility but never counted toward hours/pay totals — same rule
    // every other labor total in this file already follows.
    if (s.status !== "Cancelled") {
      const minutes = s.duration_minutes;
      const amount = Number(s.calculated_amount);
      monthMinutes += minutes; monthAmount += amount; monthJobCards.add(s.work_order_id);
      jc.hoursMonth += minutes / 60; jc.amountMonth += amount;
      if (s.started_at >= weekStart) {
        weekMinutes += minutes; weekAmount += amount; weekJobCards.add(s.work_order_id);
        jc.hoursWeek += minutes / 60; jc.amountWeek += amount;
      }
      if (s.started_at >= todayStart) {
        todayMinutes += minutes; todayAmount += amount; todayJobCards.add(s.work_order_id);
        jc.hoursToday += minutes / 60; jc.amountToday += amount;
      }
    }

    // The most recent Active/Paused session per Job Card (sessions are
    // desc-ordered, so the first Active/Paused hit wins) — mirrors the same
    // "currently open session" derivation getWorkerActivitySummaries uses.
    if ((s.status === "Active" || s.status === "Paused") && jc.currentSessionStatus === null) {
      jc.currentSessionStatus = s.status;
    }
  }

  const jobCards = [...jobCardMap.values()]
    .map((jc) => ({
      ...jc,
      hoursToday: Math.round(jc.hoursToday * 100) / 100,
      amountToday: Math.round(jc.amountToday * 1000) / 1000,
      hoursWeek: Math.round(jc.hoursWeek * 100) / 100,
      amountWeek: Math.round(jc.amountWeek * 1000) / 1000,
      hoursMonth: Math.round(jc.hoursMonth * 100) / 100,
      amountMonth: Math.round(jc.amountMonth * 1000) / 1000,
    }))
    .sort((a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : -1));

  // Task 6 — latest 20 of the already month-scoped fetch, every status.
  const recentSessions: WorkerActivitySessionRow[] = sessions.slice(0, 20).map((s) => ({
    id: s.id,
    workOrderId: s.work_order_id,
    workOrderNumber: s.work_orders.work_order_number,
    workerAssignmentId: s.worker_assignment_id,
    assetLabel: s.work_orders.assets
      ? `${s.work_orders.assets.asset_name}${s.work_orders.assets.plate_number ? ` (${s.work_orders.assets.plate_number})` : ""}`
      : null,
    startedAt: s.started_at.toISOString(),
    pausedAt: s.paused_at?.toISOString() ?? null,
    stoppedAt: s.stopped_at?.toISOString() ?? null,
    durationMinutes: s.duration_minutes,
    status: s.status,
    calculatedAmount: Number(s.calculated_amount),
    isManualEntry: s.is_manual_entry,
    correctionReason: s.correction_reason,
    editedByName: s.profiles_edited_by?.full_name ?? null,
  }));

  return {
    today: { hours: Math.round((todayMinutes / 60) * 100) / 100, amount: Math.round(todayAmount * 1000) / 1000, jobCardCount: todayJobCards.size },
    week: { hours: Math.round((weekMinutes / 60) * 100) / 100, amount: Math.round(weekAmount * 1000) / 1000, jobCardCount: weekJobCards.size },
    month: { hours: Math.round((monthMinutes / 60) * 100) / 100, amount: Math.round(monthAmount * 1000) / 1000, jobCardCount: monthJobCards.size },
    jobCards,
    recentSessions,
  };
}

// ── Currently paused work (shared) ───────────────────────────────────────────
// Distinct paused workers and paused Job Cards for the dashboards, using the
// one definition in lib/work-orders/paused-work.ts. `scope` is the caller's
// visibility filter (and any other role scope); the open-work scope below is
// the same as the Daily Activity page's base list (not deleted, not Closed;
// an Active-bucket status, Closure Requested, or a running timer), and there
// is no sample cap — every eligible Job Card is counted.
export async function getPausedWorkSummary(db: DbClient, scope: Prisma.work_ordersWhereInput): Promise<PausedWorkSummary> {
  const assignments = await db.workOrderWorkerAssignment.findMany({
    where: {
      status: "active",
      work_orders: {
        is: {
          AND: [
            scope,
            { deleted_at: null },
            { status: { not: "Closed" } },
            {
              OR: [
                { status: { in: ACTIVE_JOB_CARD_STATUSES } },
                { status: CLOSURE_REQUESTED_STATUS },
                { work_order_work_sessions: { some: { status: "Active" } } },
              ],
            },
          ],
        },
      },
    },
    select: { id: true, work_order_id: true, worker_id: true, status: true },
  });
  if (assignments.length === 0) return summarizePausedWork([]);
  const periods = await db.workOrderWorkSession.findMany({
    where: { worker_assignment_id: { in: assignments.map((a) => a.id) }, status: { not: "Cancelled" }, is_manual_entry: false },
    select: { worker_assignment_id: true, status: true, is_manual_entry: true, started_at: true },
  });
  const byAssignment = new Map<string, typeof periods>();
  for (const p of periods) {
    const list = byAssignment.get(p.worker_assignment_id) ?? [];
    list.push(p);
    byAssignment.set(p.worker_assignment_id, list);
  }
  return summarizePausedWork(
    assignments.map((a) => ({
      workOrderId: a.work_order_id,
      workerId: a.worker_id,
      assignmentStatus: a.status,
      timerState: timerStateOf(byAssignment.get(a.id) ?? []),
    }))
  );
}
