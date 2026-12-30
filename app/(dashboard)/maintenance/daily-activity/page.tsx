import Link from "next/link";
import type { Prisma } from "@prisma/client";
import { Archive, Briefcase, CheckCircle2, Hourglass, PauseCircle, PlayCircle, Plus, Search } from "lucide-react";

import { EmptyState } from "@/components/ui/empty-state";
import { PageBreadcrumb } from "@/components/ui/page-breadcrumb";
import { DailyActivityBoard } from "@/components/work-orders/daily-activity-board";
import { PageBackButton } from "@/components/layout/page-back-button";
import { headerPrimaryBtn } from "@/components/layout/header-actions";
import { WorkOrderWizard } from "@/components/work-orders/work-order-wizard";
import { getAssetPickerOptions } from "@/lib/assets/picker-options";
import { withoutLaborCosts } from "@/lib/work-orders/hide-labor-costs";
import { getActiveWorkerProfilesForAssignment } from "@/lib/backend/workers/service";
import { WORKERS_SECTION_ID, type DailyActivityCardData, type DailyActivityChip } from "@/components/work-orders/daily-activity-card";
import { AutoRefresh } from "@/components/auto-refresh";
import { RealtimeRefresh } from "@/components/realtime/realtime-refresh";
import { requirePermission } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { canViewCosts as canViewCostsForContext, hasPermission } from "@/lib/security/permissions";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";
import { getRequestFacts } from "@/lib/backend/parts-requests/correction-state";
import { openRequestMessage, openRequestStatusLabel, openRequestStep } from "@/lib/parts-requests/request-correction";
import { formatJobCardDate, isJobCardEditable } from "@/lib/work-orders/job-card-edit";
import { editFromDailyActivityHref, readDailyActivityFilters } from "@/lib/work-orders/daily-activity-return";
import { REQUEST_FOR_JOB_LABEL, requestForJobHref } from "@/lib/work-orders/stock-need";
import { displayPartsRequestStatus } from "@/lib/display/parts-request-labels-display";
import { canManageOfflineInventory } from "@/lib/store/offline-inventory-data";
import { canReceiveIssueMaterials } from "@/lib/parts-requests/visibility";
import { ACTIVE_JOB_CARD_STATUSES, CLOSURE_REQUESTED_STATUS } from "@/lib/work-orders/simplified-status";
import {
  classifyDailyActivity,
  kuwaitDayRange,
  matchesDailyActivityFilter,
  parseDailyActivityStatusFilter,
  summarizeDailyActivity,
  type DailyActivityStatusFilter,
} from "@/lib/work-orders/daily-activity-status";
import { deriveMyAction } from "@/lib/work-orders/daily-activity-my-action";
import {
  getMaterialFulfillmentForWorkOrders,
  anyMaterialsIncomplete,
  summarizeMaterialAvailability,
  type MaterialFulfillment,
} from "@/lib/work-orders/material-fulfillment";
import { getWorkOrderLaborSummariesBulk, type DailyActivityLaborSummary } from "@/lib/work-orders/work-session-totals";
import { canRequestTimeCorrection, getWorkTimeSourceSummaries } from "@/lib/backend/work-orders/work-time-corrections";
import { getJobCardDatesBulk, jobCardTimingFrom } from "@/lib/work-orders/job-card-dates-data";
import { deriveEstimatedTotalHours } from "@/lib/work-orders/estimated-hours";
import { checkClosureRequirements, checkWorkersReadyForClosure, countedWorkers, workerClosureInput } from "@/lib/work-orders/closure-readiness";
import { getClosureRequirementFacts } from "@/lib/work-orders/closure-requirements-data";
import { canConfirmClosureRequirements } from "@/lib/backend/work-orders/closure-requirements";
import { ON_TEAM_ASSIGNMENT_STATUSES } from "@/lib/backend/workers/constants";

// Daily Activity / Active Job Cards Work Tracking Unit 9.
//
// A dedicated, lightweight monitoring page — everything a Data Entry/Manager
// needs to answer "what's happening right now across every open Job Card"
// from one screen: who's working, who's paused, what materials are blocking
// what, and what's ready to close. Deliberately NOT a replacement for the
// full Job Card detail page (Task 15) — no attachments, no audit trail, no
// print/QR here; every card links out to the real detail page for that.
//
// Task 11 — performance: this page never loops a per-Job-Card query. The
// three read paths are (1) one lean work_orders query (no attachments/audit/
// full parts-request-item history), (2) one bulk material-fulfillment read
// across every Job Card on the page, (3) one bulk work-session read across
// every Job Card on the page — see getMaterialFulfillmentForWorkOrders() and
// getWorkOrderLaborSummariesBulk() (both new, additive, in the existing
// lib/work-orders/* modules).
//
// Daily Activity Status Accuracy Unit: the derived fields are now computed
// for every Job Card in scope (up to COMPUTE_LIMIT), not just the first
// PAGE_SIZE, so the summary counts are exact; only the rendered list is
// capped at PAGE_SIZE.

const PAGE_SIZE = 50;
const COMPUTE_LIMIT = 500;

type SearchParamsShape = {
  q?: string;
  status?: string;
  team?: string;
  materials?: string;
  // "1" opens the existing New Job Card wizard over this page (same
  // ?new_job_card=1 convention as the Job Cards list).
  new_job_card?: string;
  // The Job Card to select (back from Edit Job Card); listed even when it no
  // longer matches the filters.
  card?: string;
};

// This page's own filters, kept when the New Job Card wizard opens/closes.
function dailyActivityHref(sp: SearchParamsShape, extra: Record<string, string> = {}) {
  const params = new URLSearchParams();
  for (const key of ["q", "status", "team", "materials"] as const) {
    if (sp[key]) params.set(key, sp[key]!);
  }
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  const qs = params.toString();
  return qs ? `/maintenance/daily-activity?${qs}` : "/maintenance/daily-activity";
}

type StatusFilter = DailyActivityStatusFilter;

// Empty-state copy per status filter — says what is genuinely empty instead
// of the old blanket "No active Job Cards to track."
const EMPTY_STATE_COPY: Record<StatusFilter, { title: string; message: string }> = {
  all: { title: "No open Job Cards", message: "There are no open Job Cards right now." },
  "needs-action": { title: "Nothing needs your action", message: "No open Job Card is waiting for something you can do right now. Use All Active to see every open Job Card." },
  working: { title: "Nobody is working right now", message: "No Job Card has a worker currently working." },
  paused: { title: "No paused Job Cards", message: "No Job Card has paused work right now." },
  "ready-closure": { title: "Nothing ready to close", message: "No Job Card has finished work waiting for a closure request." },
  "waiting-approval": { title: "Nothing waiting for approval", message: "No closure requests are waiting for a manager." },
  closed: { title: "No Job Cards closed today", message: "No Job Card has been closed today (Kuwait time)." },
  "materials-pending": { title: "No materials pending", message: "No open Job Card is waiting for materials." },
  "not-started": { title: "No Job Cards waiting to start", message: "Every open Job Card has started work." },
};

const STATUS_FILTER_LABEL: Record<StatusFilter, string> = {
  all: "Open Job Cards",
  "needs-action": "Needs My Action",
  working: "Working Now",
  paused: "Paused",
  "ready-closure": "Ready to Close",
  "waiting-approval": "Waiting for Approval",
  closed: "Closed Today",
  "materials-pending": "Materials Pending",
  "not-started": "Not Started",
};

const TEAM_FILTERS = ["Auto", "Mechanical", "Electrical", "Other"] as const;

// Daily Activity UI/UX Simplification Unit 9B, Task 9: this page now uses
// its own 5-state Materials wording (adding a distinct "Partially Available"
// state), scoped to this page only — the Job Card detail page keeps its
// existing 4-state chip (Unit 8C.2) unchanged, so this is a deliberate,
// task-directed divergence for Daily Activity's own quick-scan card, not a
// drift/bug.
const MATERIALS_FILTERS = ["all", "Materials Pending", "Ready to Issue", "Partially Available", "Materials Completed", "No Materials"] as const;

// Daily Activity New Job Card Visibility and Timestamp Polish Unit 10F.5.
//
// "Created: Today, 1:55 PM" / "Yesterday, 4:20 PM" / "Aug 9, 2026, 1:55 PM" —
// no existing helper in this codebase already produces this exact
// relative-day + time format (the previous formatDate here was date-only,
// with no other call site, so it's replaced rather than kept alongside;
// the Job Card detail page's own formatDateTimeValue is always the full
// date, never "Today"/"Yesterday"), so this is a new, narrowly-scoped
// helper, used only for createdLabel below.
// Manual Worker Time Entry / Job Card dates: Kuwait calendar day and time,
// explicitly (it used the server's own zone and day boundary before).
function formatCreatedLabel(v: Date | null | undefined): string {
  if (!v) return "-";
  const { start: todayStart } = kuwaitDayRange(new Date());
  const yesterdayStart = new Date(todayStart.getTime() - 24 * 3600_000);
  const time = v.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kuwait" });
  if (v >= todayStart) return `Today, ${time}`;
  if (v >= yesterdayStart) return `Yesterday, ${time}`;
  return `${v.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "Asia/Kuwait" })}, ${time}`;
}

// Task 2 — a Job Card reads as "new" for exactly one hour after creation;
// purely a display window, not a workflow/status concept.
const NEW_JOB_CARD_WINDOW_MS = 60 * 60 * 1000;
function isRecentlyCreated(v: Date | null | undefined): boolean {
  if (!v) return false;
  return Date.now() - v.getTime() < NEW_JOB_CARD_WINDOW_MS;
}

// Task 9 — five plain states instead of Unit 9's four, so "some available,
// some short" no longer hides under the same "Ready to Issue" label as
// "everything's available right now."
function materialsChipFor(
  hasAnyRequiredPartsTracking: boolean,
  hasAnyPartsRequests: boolean,
  materialsAvailability: ReturnType<typeof summarizeMaterialAvailability>,
  openPartsRequests: number,
  materialsIncomplete: boolean
): DailyActivityChip {
  if (!hasAnyPartsRequests && !hasAnyRequiredPartsTracking) return { label: "No Materials", tone: "gray" };
  // Material Fulfillment Status and Inventory Reservation Clarity Fix Unit
  // 10F.3, Task 1: fully-issued Required Materials always wins, checked
  // before the open-Materials-Request fallback below. A linked Materials
  // Request's own `status` column can lag behind actual issuance (it's
  // never touched by Offline Inventory Control's own direct Issue Material
  // action against work_order_required_parts — see
  // syncPartsRequestStatusAfterFullIssueInTx), so an open request must never
  // override what getMaterialFulfillmentForWorkOrders already proves true:
  // materialsIncomplete === false means every required row's remaining_qty
  // is 0.
  if (hasAnyRequiredPartsTracking && !materialsIncomplete) return { label: "Materials Completed", tone: "green" };
  if (materialsAvailability === "issuable") return { label: "Ready to Issue", tone: "blue" };
  if (materialsAvailability === "partial") return { label: "Partially Available", tone: "amber" };
  if (openPartsRequests > 0 || materialsIncomplete) return { label: "Materials Pending", tone: "red" };
  return { label: "Materials Completed", tone: "green" };
}

// Task 10 — Closure chip: matches the Job Card detail page's own 4 states
// (Not Ready/Ready/Requested/Closed); this page only ever loads non-Closed
// Job Cards. Unit 10G.54: Closure Requested is now always included (Task
// 1/2), not just reachable via the old "active session" exception.
function closureChipFor(status: string, closureReady: boolean): DailyActivityChip {
  if (status === "Closed") return { label: "Closed", tone: "green" };
  if (status === "Closure Requested") return { label: "Requested", tone: "amber" };
  return closureReady ? { label: "Ready", tone: "blue" } : { label: "Not Ready", tone: "gray" };
}

// Task 3 — one priority bucket per card, used both to sort the list (most
// important first) and to print a single small priority label on the card.
// Order matches the task's own numbered list exactly.
//
// Unit 10G.54, Task 2/5: "waiting-approval" added — a Closure Requested Job
// Card is deliberately its own bucket, checked before every other bucket
// (see priorityBucket below), since its materials/worker state will always
// otherwise evaluate as "closure" (ready) once a request has actually been
// submitted, and it is no longer something Data Entry can act on.
//
// Daily Activity Status Accuracy Unit: "closed" added for the Closed Today
// filter — always sorts last and is checked first in the ladder.
type PriorityBucket = "working" | "paused" | "materials" | "closure" | "waiting-approval" | "assigned-idle" | "unassigned" | "closed";
const PRIORITY_RANK: Record<PriorityBucket, number> = {
  working: 0,
  paused: 1,
  materials: 2,
  closure: 3,
  "waiting-approval": 4,
  "assigned-idle": 5,
  unassigned: 6,
  closed: 7,
};
// Daily Activity Status Color Cards Unit 10G.55, Task 2: this map now also
// doubles as the list row's one clear action/status line (card.priorityLabel
// — see components/work-orders/daily-activity-card.tsx's DailyActivityListRow),
// so these are full action-oriented sentences (the task's own exact
// wording), not the short noun-phrases this field held before this unit
// (it was computed but never actually rendered anywhere until now).
const PRIORITY_LABEL: Record<PriorityBucket, string> = {
  working: "Worker currently working",
  paused: "Worker paused - resume or finish work",
  materials: "Materials pending",
  closure: "Ready to request closure",
  "waiting-approval": "Waiting for Manager approval",
  "assigned-idle": "Work not started",
  unassigned: "No workers assigned yet",
  closed: "Job Card closed",
};

export default async function DailyActivityPage({
  searchParams,
}: {
  searchParams: Promise<SearchParamsShape>;
}) {
  const context = await requirePermission("work_orders.view");
  const sp = (await searchParams) ?? {};
  const search = (sp.q ?? "").trim().slice(0, 80);
  // Maintenance Data Entry opening the page plainly (sidebar, Reset) lands on
  // Needs My Action. Any explicit status / search / team / materials in the
  // URL — e.g. the creation popup's "Open in Daily Activity" (?q=<number>)
  // or a dashboard link — is honored as before. Other roles keep All Active.
  const isPlainVisit = !sp.status && !sp.q && !sp.team && !sp.materials;
  const defaultStatusFilter: StatusFilter = context.role?.slug === "maintenance_data_entry" ? "needs-action" : "all";
  const statusFilter: StatusFilter = isPlainVisit ? defaultStatusFilter : parseDailyActivityStatusFilter(sp.status);
  const teamFilter = TEAM_FILTERS.includes((sp.team ?? "") as (typeof TEAM_FILTERS)[number]) ? sp.team! : "";
  const materialsFilter = MATERIALS_FILTERS.includes((sp.materials ?? "all") as (typeof MATERIALS_FILTERS)[number]) ? (sp.materials ?? "all") : "all";

  const canViewCosts = canViewCostsForContext(context);
  const isManagerRole = context.role?.slug === "super_admin" || context.role?.slug === "maintenance_manager";
  const canManageSessions = (hasPermission(context, "work_orders.assign") || isManagerRole) ;
  const canEditAssignment = hasPermission(context, "work_orders.assign") || hasPermission(context, "work_orders.approve") || isManagerRole;
  const canRequestClosureRole =
    context.role?.slug === "super_admin" ||
    ["maintenance_data_entry", "maintenance_manager", "maintenance_supervisor"].includes(context.role?.slug ?? "");
  // Same gate the Job Card detail page's Materials section uses for its own
  // "Issue Material" row action (lib/store/offline-inventory-data.ts).
  const canIssueMaterials = canManageOfflineInventory(context);
  // Daily Activity Inline Materials Receive/Issue Modal Unit 10D, Task 11:
  // same gate storeIssueModalAction/issueMaterials already enforce
  // server-side for Receive Materials — kept separate from canIssueMaterials
  // above even though the two currently resolve to the same role set, since
  // they gate two different backend actions.
  const canReceiveMaterials = canReceiveIssueMaterials(context);
  // Compact Control Board Unit 9C, Task 6: same gate the Job Card detail
  // page's own Print button uses.
  const canPrint = hasPermission(context, "work_orders.print");
  // Same permission the Job Card edit page and upsertWorkOrderAction require.
  const canEditJobCards = hasPermission(context, "work_orders.manage");
  // No Workers / No Materials Required — same roles as Request Closure.
  const canConfirmRequirements = canConfirmClosureRequirements(context);
  // Request Materials for This Job opens the Job Card Materials Request form —
  // the same gate its server action enforces (createPartsRequest). Add
  // Materials is separate: it opens the Job Card's own Materials editor.
  const canCreateMaterialsRequest = hasPermission(context, "parts_requests.create") || canEditJobCards;
  // Create New Job Card — the same gate and wizard data as the Job Cards
  // list (canCreateJobCard / canAssignAtCreation there); the wizard and the
  // creation API are reused unchanged and re-check everything server-side.
  const canCreateJobCard = canEditJobCards;
  const showNewJobCardModal = sp.new_job_card === "1" && canCreateJobCard;
  const canAssignAtCreation = hasPermission(context, "work_orders.assign");
  const [newJobCardAssets, newJobCardActiveWorkers] = showNewJobCardModal
    ? await Promise.all([
        getAssetPickerOptions(),
        canAssignAtCreation ? getActiveWorkerProfilesForAssignment(context) : Promise.resolve([]),
      ])
    : [[], []];
  // Manual Worker Time Entry: Data Entry (with work_orders.assign) or Super
  // Admin — the same rule the server applies (canRequestTimeCorrection).
  const canRequestManualTime = canRequestTimeCorrection(context);

  const visibilityFilter = getWorkOrderVisibilityFilter(context);
  // Kept while a Job Card is edited, so Save and Cancel come back here.
  const returnFilters = readDailyActivityFilters((key) => sp[key as keyof SearchParamsShape]);

  // Task 1 exception: a non-Closed Job Card outside the normal Active bucket
  // (e.g. a legacy/edge-case status) still shows, with a warning badge, if
  // it has a currently-running work session — active work is never hidden.
  const activeSessionWorkOrders = await prisma.workOrderWorkSession.findMany({
    where: { status: "Active" },
    select: { work_order_id: true },
    distinct: ["work_order_id"],
  });
  const activeSessionWorkOrderIds = activeSessionWorkOrders.map((s) => s.work_order_id);

  const searchConditions: Prisma.work_ordersWhereInput[] = search
    ? [
        {
          OR: [
            { work_order_number: { contains: search, mode: "insensitive" } },
            { operator_complaint: { contains: search, mode: "insensitive" } },
            { description_of_work: { contains: search, mode: "insensitive" } },
            { assets: { asset_name: { contains: search, mode: "insensitive" } } },
            { assets: { asset_code: { contains: search, mode: "insensitive" } } },
            { assets: { plate_number: { contains: search, mode: "insensitive" } } },
            {
              work_order_worker_assignments: {
                some: { status: { in: ON_TEAM_ASSIGNMENT_STATUSES }, worker_profiles: { name: { contains: search, mode: "insensitive" } } },
              },
            },
          ],
        },
      ]
    : [];
  const teamConditions: Prisma.work_ordersWhereInput[] = teamFilter ? [{ worker_type: teamFilter }] : [];

  // Daily Activity Closure Requested Visibility Unit 10G.54, Task 1/2: a
  // Closure Requested Job Card was silently dropping off this page the
  // moment Data Entry submitted it — "Closure Requested" was never in
  // ACTIVE_JOB_CARD_STATUSES, and the only other way onto this page (an
  // Active work session) is now impossible to hold at the same time, since
  // Worker Timer and Closure Logic Hardening Unit 10G.53 made "every worker
  // Finished" a precondition for requesting closure in the first place.
  // Explicitly included here so it keeps showing (Task 5/6 below display it
  // differently, read-only, once selected).
  const where: Prisma.work_ordersWhereInput = {
    AND: [
      visibilityFilter,
      { deleted_at: null },
      { status: { not: "Closed" } },
      {
        OR: [
          { status: { in: ACTIVE_JOB_CARD_STATUSES } },
          { status: CLOSURE_REQUESTED_STATUS },
          ...(activeSessionWorkOrderIds.length ? [{ id: { in: activeSessionWorkOrderIds } }] : []),
        ],
      },
      ...searchConditions,
      ...teamConditions,
    ],
  };

  // Daily Activity Status Accuracy Unit — Closed Today. Closed date uses the
  // same source as the Closed Job Cards report (app/actions/closed-job-cards.ts):
  // the `approvals` row with status "Closed" written by both closure paths,
  // falling back to updated_at only for a legacy Closed row with no such
  // approval. "Today" is the Kuwait calendar day.
  const { start: kuwaitTodayStart, end: kuwaitTodayEnd } = kuwaitDayRange(new Date());
  const closedTodayWhere: Prisma.work_ordersWhereInput = {
    AND: [
      visibilityFilter,
      { deleted_at: null },
      { status: "Closed" },
      {
        OR: [
          { approvals: { some: { status: "Closed", decided_at: { gte: kuwaitTodayStart, lt: kuwaitTodayEnd } } } },
          { approvals: { none: { status: "Closed" } }, updated_at: { gte: kuwaitTodayStart, lt: kuwaitTodayEnd } },
        ],
      },
      ...searchConditions,
      ...teamConditions,
    ],
  };

  const jobCardSelect = {
    id: true,
    work_order_number: true,
    status: true,
    operator_complaint: true,
    description_of_work: true,
    worker_type: true,
    created_at: true,
    ordered_by: true,
    estimated_labor_hours: true,
    starting_datetime: true,
    ending_datetime: true,
    date_of_order: true,
    job_card_start_date: true,
    job_card_opened_at: true,
    job_card_end_date: true,
    work_completed_at: true,
    assets: { select: { asset_code: true, asset_name: true, plate_number: true } },
    departments: { select: { name: true } },
    work_order_assignments: { select: { id: true } },
    parts_requests: { select: { id: true, status: true } },
    // Latest closure decision — "Closure Returned" means the Manager sent the
    // request back for correction (remarks shown in the panel).
    approvals: {
      where: { status: { in: [CLOSURE_REQUESTED_STATUS, "Closure Returned"] } },
      orderBy: { decided_at: "desc" },
      take: 1,
      select: { status: true, comments: true, decided_at: true, decided_by: true },
    },
  } satisfies Prisma.work_ordersSelect;

  const [totalActiveCount, activeRows, closedTodayRows] = await Promise.all([
    prisma.work_orders.count({ where }),
    prisma.work_orders.findMany({ where, orderBy: { updated_at: "desc" }, take: COMPUTE_LIMIT, select: jobCardSelect }),
    prisma.work_orders.findMany({ where: closedTodayWhere, orderBy: { updated_at: "desc" }, take: COMPUTE_LIMIT, select: jobCardSelect }),
  ]);
  const jobCardRows = [...activeRows, ...closedTodayRows];

  const jobCardIds = jobCardRows.map((w) => w.id);
  // Manual materials / outside services per Job Card: not part of the
  // Inventory issue summary below, but listed with it (and counted, so a Job
  // Card that has just manual lines does not read "No materials added").
  const manualLinesByCard = new Map<string, { id: string; description: string; quantity: number; unit: string }[]>();
  for (const l of await prisma.workOrderRequiredPart.findMany({
    where: { work_order_id: { in: jobCardIds }, entry_type: "manual" },
    orderBy: [{ created_at: "asc" }, { id: "asc" }],
    select: { id: true, work_order_id: true, description: true, quantity_required: true, unit_of_measure: true },
  })) {
    const line = { id: l.id, description: l.description, quantity: Number(l.quantity_required), unit: l.unit_of_measure };
    manualLinesByCard.set(l.work_order_id, [...(manualLinesByCard.get(l.work_order_id) ?? []), line]);
  }
  const [fulfillmentMap, laborMap, timeSourceMap, datesMap, requirementFactsMap] = await Promise.all([
    getMaterialFulfillmentForWorkOrders(prisma, jobCardIds),
    getWorkOrderLaborSummariesBulk(prisma, jobCardIds),
    // Manual Worker Time Entry: minutes by source + entries waiting for the
    // Manager (no money), and the Created / Work Start / Work End dates.
    getWorkTimeSourceSummaries(prisma, jobCardIds),
    getJobCardDatesBulk(prisma, jobCardRows),
    // Workers / materials present, or confirmed not required.
    getClosureRequirementFacts(prisma, jobCardIds),
  ]);

  const emptyLaborSummary: DailyActivityLaborSummary = {
    workers: [],
    total_minutes: 0,
    total_hours: 0,
    total_amount: 0,
    has_active_session: false,
    today_minutes: 0,
    today_amount: 0,
    week_minutes: 0,
    week_amount: 0,
    month_minutes: 0,
    month_amount: 0,
  };
  const emptyFulfillment: MaterialFulfillment[] = [];

  // Open Materials Requests: returned for correction, or already covered by
  // stock (then Receive Materials would be the wrong next step).
  const requestFactsMap = await getRequestFacts(
    prisma,
    jobCardRows.flatMap((w) => w.parts_requests.filter((r) => ["Requested", "Approved", "Waiting Stock", "Partially Issued"].includes(r.status)).map((r) => r.id))
  );
  const canApproveRequests = context.role?.slug === "super_admin" || hasPermission(context, "parts_requests.approve");

  // ── Per-Job-Card derived fields (Task 3/6/8/9/10) ───────────────────────
  const computed = jobCardRows.map((wo) => {
    const detailHref = `/maintenance/work-orders/${wo.id}`;
    const fulfillment = fulfillmentMap.get(wo.id) ?? emptyFulfillment;
    const laborSummary = laborMap.get(wo.id) ?? emptyLaborSummary;
    const materialsAvailability = summarizeMaterialAvailability(fulfillment);
    const materialsIncomplete = anyMaterialsIncomplete(fulfillment);
    // Compact Control Board Unit 9C, Task 6: materials mini-section's plain
    // required/issued/remaining summary — a sum of the same per-row
    // fulfillment numbers already computed by getMaterialFulfillmentForWorkOrders,
    // nothing new calculated here.
    const materialsTotals = fulfillment.reduce(
      (acc, f) => ({
        required: acc.required + f.required_qty,
        issued: acc.issued + f.issued_qty,
        remaining: acc.remaining + f.remaining_qty,
      }),
      { required: 0, issued: 0, remaining: 0 }
    );
    const openPartsRequests = wo.parts_requests.filter((r) => !["Closed", "Cancelled", "Issued"].includes(r.status)).length;
    const pendingMaterialsRequestsCount = wo.parts_requests.filter((r) => r.status !== "Issued").length;
    const activeMaterialsRequest = wo.parts_requests.find((r) => ["Requested", "Approved", "Waiting Stock", "Partially Issued"].includes(r.status)) ?? null;

    const requestFacts = activeMaterialsRequest ? requestFactsMap.get(activeMaterialsRequest.id) ?? null : null;
    const requestStep = requestFacts
      ? openRequestStep({
          ...requestFacts,
          returned: requestFacts.returned !== null,
          jobCardLinesOpen: materialsIncomplete,
          jobCardStockOnHand: materialsAvailability === "issuable" || materialsAvailability === "partial",
        })
      : null;
    // Only the three correction steps; processing / receiving keep their own wording.
    const requestNote =
      requestFacts && (requestStep === "correct" || requestStep === "approve" || requestStep === "return")
        ? openRequestMessage(requestStep, requestFacts.number, requestFacts.status, canApproveRequests)
        : null;
    const canCorrect = requestStep === "correct" && canEditJobCards && isJobCardEditable(wo.status);
    const stockToIssue = materialsAvailability === "issuable" || materialsAvailability === "partial";
    // Missing quantity and no request open for it: ask for it.
    const canRequestShortage =
      canCreateMaterialsRequest && !activeMaterialsRequest && (materialsAvailability === "shortage" || materialsAvailability === "partial") && ACTIVE_JOB_CARD_STATUSES.includes(wo.status) && wo.status !== CLOSURE_REQUESTED_STATUS;

    const hasInternalTeam = laborSummary.workers.length > 0;
    const teamWorkers = countedWorkers(laborSummary.workers);
    const hasAssignment = hasInternalTeam || wo.work_order_assignments.length > 0;
    // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 4/8: the
    // one shared per-worker state check every closure surface in this app
    // uses — see lib/work-orders/closure-readiness.ts.
    const workersClosureCheck = checkWorkersReadyForClosure(
      teamWorkers.map(workerClosureInput)
    );

    const materialsChip = materialsChipFor(
      fulfillment.length > 0,
      wo.parts_requests.length > 0,
      materialsAvailability,
      openPartsRequests,
      materialsIncomplete
    );
    // Task 8 — Working/Paused/Finished read off workersClosureCheck instead
    // of has_active_session/anyWorkerPaused; "Sessions Recorded" retired in
    // favor of "Finished" once every worker is actually done.
    const workTimeChip: DailyActivityChip = teamWorkers.length === 0
      ? { label: "Not Started", tone: "gray" }
      : workersClosureCheck.workingWorkers.length > 0
        ? { label: "Working", tone: "blue" }
        : workersClosureCheck.pausedWorkers.length > 0
          ? { label: "Paused", tone: "amber" }
          : workersClosureCheck.notStartedWorkers.length === 0
            ? { label: "Finished", tone: "green" }
            : { label: "Not Started", tone: "gray" };
    const assignmentChip: DailyActivityChip = hasAssignment ? { label: "Assigned", tone: "green" } : { label: "Not assigned", tone: "gray" };

    // Task 10 — mirrors (read-only, never calls) the same backend closure
    // guards the Job Card detail page's Closure panel already mirrors: no
    // pending Materials Request, required materials fully issued, and every
    // assigned worker Finished (Task 4 — Working/Paused/Not-Started all
    // block, not just an actively-running session). Completion-note
    // requirement is handled at request time on the Job Card itself (Task
    // 9's own note, Unit 9).
    //
    // Manual Worker Time Entry: manual time or corrections still waiting for
    // the Manager also block (the server refuses the closure request too).
    const timeSource = timeSourceMap.get(wo.id) ?? null;
    const pendingTimeReviews = (timeSource?.pendingManualEntries ?? 0) + (timeSource?.pendingCorrections ?? 0);
    // No workers / no materials is never "done" by itself — each must be
    // present or confirmed not required (same rule as the closure guard).
    const requirementFacts = requirementFactsMap.get(wo.id);
    const requirements = checkClosureRequirements({
      workerCount: teamWorkers.length,
      workersNotRequired: requirementFacts?.workersNotRequired ?? null,
      materialsPresent: requirementFacts?.materialsPresent ?? false,
      materialsNotRequired: requirementFacts?.materialsNotRequired ?? null,
    });
    const closureReady =
      pendingMaterialsRequestsCount === 0 && !materialsIncomplete && workersClosureCheck.ready && requirements.ready && pendingTimeReviews === 0;
    const closureChip = closureChipFor(wo.status, closureReady);
    const closureReasons: string[] = [];
    if (pendingMaterialsRequestsCount > 0) closureReasons.push(requestNote ?? "Materials pending");
    if (materialsIncomplete) closureReasons.push("Required materials not fully issued");
    closureReasons.push(...workersClosureCheck.reasons);
    closureReasons.push(...requirements.reasons);
    if (pendingTimeReviews > 0) {
      closureReasons.push(`Older worker time entries waiting for the Manager's decision (${pendingTimeReviews}).`);
    }

    // Daily Activity Closure Requested Visibility Unit 10G.54, Task 6: once
    // a closure request is pending, Data Entry should not keep changing
    // work activity on this Job Card — every mutating action below (Process
    // Materials, Request Closure again, Assign Workers, worker session
    // controls) is gated on this being false, until a Manager either closes
    // it or workflow later adds a send-back/correction path.
    const isClosureRequested = wo.status === CLOSURE_REQUESTED_STATUS;
    // Daily Activity Status Accuracy Unit: Closed Today rows are read-only
    // here — no materials, assignment, session, or closure action.
    const isClosed = wo.status === "Closed";
    const workerRows = laborSummary.workers.map((w) => ({ assignmentStatus: w.assignment_status, sessionStatus: w.status, manualMinutes: w.manual_minutes }));
    // The Manager sent the last closure request back (returnJobCardClosure).
    const latestClosureDecision = wo.approvals[0] ?? null;
    const closureReturned = !isClosed && !isClosureRequested && latestClosureDecision?.status === "Closure Returned";
    // Needs My Action — from the same readiness and permission flags that
    // decide which buttons the panel shows (daily-activity-my-action.ts).
    const myAction = deriveMyAction({
      status: wo.status,
      closureReady,
      workers: workerRows,
      requirements: { workers: requirements.workers, materials: requirements.materials },
      materialsNeedProcessing: materialsIncomplete && stockToIssue && requestFacts?.returned == null,
      materialsNextStep:
        requestStep === "correct"
          ? canCorrect ? "Correct the returned request" : null
          : requestStep === "approve" || (requestFacts?.returned == null && requestFacts?.status === "Requested")
            ? canApproveRequests ? "Approve the Materials Request" : null
            : canRequestShortage
              ? "Request the missing materials"
              : materialsIncomplete && requestStep === "receive" && canReceiveMaterials
                ? "Receive the materials when they arrive"
                : null,
      closureReturned,
      pendingTimeReviews,
      can: {
        requestClosure: canRequestClosureRole,
        manageSessions: canManageSessions,
        assignWorkers: canEditAssignment,
        addMaterials: canCreateMaterialsRequest,
        confirmNotRequired: canConfirmRequirements,
        processMaterials: canIssueMaterials && canReceiveMaterials,
        reviewClosure: isManagerRole,
        reviewTime: isManagerRole,
      },
    });
    const activity = classifyDailyActivity({
      status: wo.status,
      workers: workerRows,
      closureReady,
      materialsPending: materialsChip.label === "Materials Pending",
      workersNotRequired: requirements.workers === "not_required",
      needsMyAction: myAction !== null,
    });

    // Process Materials issues the stock on hand; it never receives. Shown
    // only while something can be issued. Same two gates as its server action.
    const canProcessMaterials = canIssueMaterials && canReceiveMaterials;
    const showProcessMaterials = materialsIncomplete && stockToIssue && canProcessMaterials && !isClosureRequested && !isClosed && requestFacts?.returned == null;
    const materialsActionHref = canCorrect ? editFromDailyActivityHref(wo.id, returnFilters, "materials") : canRequestShortage ? requestForJobHref(wo.id) : activeMaterialsRequest ? `/store/parts-requests/${activeMaterialsRequest.id}` : `${detailHref}#parts`;
    const materialsActionLabel = showProcessMaterials
      ? "Process Materials"
      : canCorrect
        ? "Correct Job Card"
      : canRequestShortage
        ? REQUEST_FOR_JOB_LABEL
      : requestNote || (activeMaterialsRequest && materialsIncomplete)
        ? "View Request"
      : materialsChip.label === "Materials Completed"
        ? "Materials Completed"
        : "View Materials";

    // Task 1's own three example messages, chosen by the same job-card-level
    // availability rollup materialsChip is already built from: every
    // remaining line already in stock (issuable), none in stock (shortage),
    // or a genuine mix of both (partial) — Task 10's exact completed wording
    // once nothing is left to do.
    // Nothing on the shelf: what the open request waits for, with its number.
    const arrivingMessage = requestFacts ? openRequestMessage(requestFacts.needsApproval ? "await_approval" : "receive", requestFacts.number, requestFacts.status, canApproveRequests) : null;
    const materialAlert =
      requestNote ??
      (      materialsChip.label === "Materials Completed" && fulfillment.length > 0
        ? "All required materials have been issued for this Job Card."
        : materialsAvailability === "issuable"
          ? "All materials are available. Review and issue materials."
          : materialsAvailability === "shortage"
            ? activeMaterialsRequest
              ? arrivingMessage ?? "Materials are not in stock yet. Issue them after the delivery is received."
              : "Materials are not in stock. Request the missing quantity."
            : materialsAvailability === "partial"
              ? activeMaterialsRequest
                ? "Part of the materials is in stock. Issue it now; the rest is on the open request."
                : "Part of the materials is in stock. Issue it now and request the missing quantity."
              : null);

    const isUnusualActiveSession = !ACTIVE_JOB_CARD_STATUSES.includes(wo.status) && laborSummary.has_active_session;

    const issue = wo.operator_complaint || wo.description_of_work || "No issue description";
    const assetLabel = wo.assets ? `${wo.assets.asset_code} — ${wo.assets.asset_name}${wo.assets.plate_number ? ` (${wo.assets.plate_number})` : ""}` : null;
    const workTeam = wo.departments?.name ?? wo.worker_type ?? null;

    // Task 3 — one priority bucket, doubling as the sort key and the card's
    // small priority label. Order matches the task's numbered list exactly.
    //
    // Unit 10G.54, Task 2/5: Closure Requested is checked first and wins
    // outright — its materials/worker state will otherwise always evaluate
    // as "closure" (ready), which is exactly the stale "Ready for Closure"
    // read this unit fixes.
    //
    // Daily Activity Status Accuracy Unit: Closed wins first, and "closure"
    // now uses the same Ready to Close rule as the summary card/filter
    // (activity.isReadyToClose — needs at least one Finished worker), so a
    // never-started Job Card no longer reads "Ready to request closure".
    const priorityBucket: PriorityBucket = isClosed
      ? "closed"
      : isClosureRequested
        ? "waiting-approval"
        : workTimeChip.label === "Working"
          ? "working"
          : workTimeChip.label === "Paused"
            ? "paused"
            : materialsChip.label === "Materials Pending"
              ? "materials"
              : activity.isReadyToClose
                ? "closure"
                : hasAssignment
                  ? "assigned-idle"
                  : "unassigned";

    // Compact Control Board Final UI Polish Unit 9D, Task 7 — exactly one
    // Next Action per card, in the same priority order as Unit 9B, with
    // wording matched to the task's own examples. Paused/Not-Started now
    // scroll to the Workers section right below in the SAME panel (a plain
    // in-page anchor, gated by nothing — it's just a scroll, and the real
    // Start/Resume button inside is still gated by canManageSessions) rather
    // than navigating away to the full Job Card detail page. Working still
    // gets no button — with several workers a card-level button can't say
    // which one to pause, and that control is one scroll away regardless.
    const assignHref = `${detailHref}?editAssignment=1#assignment`;
    const closureHref = `${detailHref}#closure-panel`;
    const workersAnchorHref = `#${WORKERS_SECTION_ID}`;
    // Unit 10F.3, Task 2: "Materials Completed" gets its own tier — same
    // materials-first priority the Pending/Ready-to-Issue/Partially
    // Available branches below already have — instead of silently falling
    // through to the assignment/work-time ladder with no acknowledgement
    // that materials are done. Never "Materials are pending..." for this
    // Job Card once materialsChip reads "Materials Completed" (Task 1 fix).
    // Unit 10G.54, Task 6: exact wording — a short "next action" clause
    // plus the fuller explanatory sentence, no button (there is nothing
    // left for Data Entry to do until a Manager acts).
    const nextAction: { message: string; buttonLabel: string | null; href: string | null } = isClosed
      ? { message: "Job Card closed.", buttonLabel: null, href: null }
      : isClosureRequested
        ? {
            message:
              "Waiting for Manager approval. This Job Card has been submitted for closure approval. The Maintenance Manager will review and close it.",
            buttonLabel: null,
            href: null,
          }
        : materialsChip.label === "Materials Completed" && fulfillment.length > 0
          ? closureReady
            ? { message: "Ready for closure.", buttonLabel: canRequestClosureRole ? "Request Closure" : null, href: canRequestClosureRole ? closureHref : null }
            : { message: "Materials are completed. Continue work tracking or request closure when ready.", buttonLabel: null, href: null }
          : fulfillment.length > 0 && materialsIncomplete
            // Unit 10G.23 — one unified "Process Materials" next action,
            // replacing what used to be three separate chip-label branches
            // (Materials Pending / Ready to Issue / Partially Available)
            // each with their own button label ("Receive Materials" /
            // "Issue Material" / "Issue Available").
            ? { message: materialAlert ?? "Materials need action.", buttonLabel: showProcessMaterials || requestNote || canRequestShortage || activeMaterialsRequest ? materialsActionLabel : null, href: materialsActionHref }
            : materialsChip.label === "Materials Pending"
              // No work_order_required_parts tracking on this Job Card at
              // all (created before Required Materials existed, or has none)
              // — Process Materials has nothing to act on; falls back to the
              // pre-existing Materials-Request-based messaging, unchanged.
              ? { message: requestNote ?? "Materials are pending. Review the request to resolve it.", buttonLabel: materialsActionLabel, href: materialsActionHref }
              // No workers and not confirmed as not required: Assign Workers
              // (Not Required sits next to it in the panel).
              : requirements.workers === "missing"
                ? { message: "No workers assigned. Assign workers or confirm that they are not required.", buttonLabel: canEditAssignment ? "Assign Workers" : null, href: canEditAssignment ? assignHref : null }
                : hasInternalTeam && workTimeChip.label === "Not Started"
                  ? { message: "Workers assigned. Start work when the team begins.", buttonLabel: "Track Work", href: workersAnchorHref }
                  : workTimeChip.label === "Working"
                    ? { message: "Work is in progress.", buttonLabel: null, href: null }
                    : workTimeChip.label === "Paused"
                      ? { message: "Worker is paused. Resume work when ready.", buttonLabel: "Resume Work", href: workersAnchorHref }
                      : requirements.materials === "missing"
                        ? { message: "No materials added yet.", buttonLabel: null, href: null }
                        : closureReady
                          ? { message: "Ready for closure.", buttonLabel: canRequestClosureRole ? "Request Closure" : null, href: canRequestClosureRole ? closureHref : null }
                          : { message: "No action needed right now.", buttonLabel: null, href: null };

    return {
      wo,
      fulfillment,
      materialsTotals,
      laborSummary,
      // Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 7:
      // converted to a plain number here (not left as wo.estimated_labor_hours,
      // a Prisma Decimal) — matches this codebase's existing convention of
      // never passing a raw Decimal instance down into a rendering
      // component (see the edit page's own .toNumber() calls). Same fallback
      // as the detail page and Closure Review, so the totals agree.
      estimatedHours: deriveEstimatedTotalHours({
        savedHours: wo.estimated_labor_hours !== null ? Number(wo.estimated_labor_hours) : null,
        workerEstimates: laborSummary.workers.map((w) => w.estimated_hours),
        status: wo.status,
      }).hours,
      materialsChip,
      workTimeChip,
      assignmentChip,
      closureChip,
      closureReady,
      closureReasons,
      requirements,
      hasAssignment,
      materialsActionHref,
      materialsActionLabel,
      showProcessMaterials,
      materialAlert,
      isUnusualActiveSession,
      isClosureRequested,
      isClosed,
      activity,
      timeSource,
      dates: datesMap.get(wo.id) ?? null,
      timing: datesMap.has(wo.id) ? jobCardTimingFrom(wo, datesMap.get(wo.id)!, closureReady) : null,
      issue,
      assetLabel,
      workTeam,
      priorityBucket,
      nextAction,
      myAction,
      requestNote,
      openRequest:
        activeMaterialsRequest && !isClosed
          ? {
              number: requestFacts?.number ?? null,
              statusLabel: requestFacts ? openRequestStatusLabel({ ...requestFacts, returned: requestFacts.returned !== null }) : displayPartsRequestStatus(activeMaterialsRequest.status),
              href: `/store/parts-requests/${activeMaterialsRequest.id}`,
              next: isClosureRequested
                ? "Waiting for the Manager's closure decision."
                : requestFacts && requestStep
                  ? // Stock on hand has its own line above; here only what the request waits for.
                    requestStep === "process" || requestStep === "receive" || requestStep === "await_approval"
                    ? arrivingMessage
                    : openRequestMessage(requestStep, requestFacts.number, requestFacts.status, canApproveRequests)
                  : null,
            }
          : null,
      closureReturn: closureReturned && latestClosureDecision ? latestClosureDecision : null,
      detailHref,
    };
  });

  // ── Task 4 — quick filters (status-derived/materials-derived signals
  // aren't stored columns, so these apply after the bulk compute above;
  // search/team filters above are already real DB WHERE clauses). ─────────
  //
  // Unit 10G.54, Task 4/5: "ready-closure" now explicitly excludes a Job
  // Card that has already moved to Closure Requested — its materials/worker
  // state still reads "ready" (that's exactly why it could be requested),
  // but it must no longer show under "Ready for Closure" once actually
  // requested (its own "waiting-approval" filter below is where it belongs).
  //
  // Daily Activity Status Accuracy Unit: one scope, two uses. `scoped` is
  // every Job Card matching search + team + materials (but NOT the status
  // filter); the summary counts are computed over `scoped`, and the list is
  // `scoped` narrowed by the SAME matchesDailyActivityFilter() rule — so a
  // summary card's number is always exactly the number of rows its filter
  // shows. Closed Today rows only ever match the "closed" filter.
  const scoped = computed.filter((c) => materialsFilter === "all" || c.materialsChip.label === materialsFilter);
  const filtered = scoped.filter((c) => matchesDailyActivityFilter(c.activity, statusFilter));

  // Task 3 — most important first: sort by priority bucket, then fall back
  // to the existing updated_at-desc order (already the fetch order) for
  // ties within the same bucket — a stable sort, so this only ever
  // re-groups, never shuffles, cards that share a priority.
  //
  // Needs My Action sorts by the action's own rank first (Ready to Close,
  // paused/active work, missing worker/material decisions, not started,
  // other), then the same bucket order, then the fetch order. A Job Card
  // whose number exactly matches the search (e.g. the creation popup's
  // "Open in Daily Activity") always comes first and is pre-selected.
  const exactMatchId = search
    ? (filtered.find((c) => c.wo.work_order_number?.toLowerCase() === search.toLowerCase())?.wo.id ?? null)
    : null;
  const sorted = [...filtered].sort(
    (a, b) =>
      Number(b.wo.id === exactMatchId) - Number(a.wo.id === exactMatchId) ||
      (statusFilter === "needs-action" ? (a.myAction?.rank ?? 9) - (b.myAction?.rank ?? 9) : 0) ||
      PRIORITY_RANK[a.priorityBucket] - PRIORITY_RANK[b.priorityBucket]
  );
  // Back from Edit Job Card: that Job Card stays selected. When the saved
  // change moved it out of this filter it is still listed first, with a note.
  const returnedCard = sp.card ? (computed.find((c) => c.wo.id === sp.card) ?? null) : null;
  const returnedCardOutsideFilter = returnedCard !== null && !filtered.includes(returnedCard);
  const firstPage = sorted.slice(0, PAGE_SIZE);
  const visible = returnedCard && !firstPage.includes(returnedCard) ? [returnedCard, ...firstPage] : firstPage;
  const selectFirstId = returnedCard?.wo.id ?? exactMatchId;

  // ── Task 2 — summary cards: distinct Job Card counts over `scoped` (see
  // above). Worker headcounts are a secondary line only. The old Paused
  // card summed raw "Paused" session rows per worker, which also counted
  // workers already Finished from a paused state — see
  // lib/work-orders/daily-activity-status.ts. ─────────────────────────────
  const summary = summarizeDailyActivity(scoped.map((c) => c.activity));
  const totalLaborAmountToday = computed.reduce((n, c) => n + c.laborSummary.today_amount, 0);
  const hasScopeFilter = Boolean(search || teamFilter || materialsFilter !== "all");
  const hasAnyFilter = hasScopeFilter || statusFilter !== defaultStatusFilter;
  const scopeFilterLabels = [
    search ? `Search “${search}”` : null,
    teamFilter ? `Work Team: ${teamFilter}` : null,
    materialsFilter !== "all" ? `Materials: ${materialsFilter}` : null,
  ].filter((v): v is string => Boolean(v));
  const computeLimited = totalActiveCount > activeRows.length;
  const emptyCopy = EMPTY_STATE_COPY[statusFilter];

  // Task 2 — summary cards double as filter shortcuts. Preserves the
  // search/team/materials filters already in effect, only ever changes
  // `status` — clicking "Paused Workers" while a search is active narrows
  // that same search to paused workers, it doesn't clear it.
  // "all" is written out (status=all) whenever it is not this viewer's
  // default, so All Active stays All Active for Data Entry.
  function statusHref(next: StatusFilter | "all"): string {
    const params = new URLSearchParams();
    if (search) params.set("q", search);
    if (next !== "all" || defaultStatusFilter !== "all") params.set("status", next);
    if (teamFilter) params.set("team", teamFilter);
    if (materialsFilter !== "all") params.set("materials", materialsFilter);
    const qs = params.toString();
    return qs ? `/maintenance/daily-activity?${qs}` : "/maintenance/daily-activity";
  }

  // ── Task 7/13 — serializable per-card data bag handed to the client
  // DailyActivityBoard for the split-screen list + selected-card panel. All
  // values here are plain strings/numbers/booleans/arrays (already true of
  // every field above), nothing new is computed in this step besides
  // resolving the display-status label/tone that the old per-card JSX used
  // to compute inline.
  const returnedByIds = [...new Set(visible.map((c) => c.closureReturn?.decided_by).filter((id): id is string => Boolean(id)))];
  const returnedByName = new Map(
    (returnedByIds.length ? await prisma.profiles.findMany({ where: { id: { in: returnedByIds } }, select: { id: true, full_name: true } }) : []).map(
      (p) => [p.id, p.full_name]
    )
  );

  const boardCards: DailyActivityCardData[] = visible.map((c) => {
    return {
      id: c.wo.id,
      workOrderNumber: c.wo.work_order_number,
      status: c.wo.status,
      // Daily Activity Status Accuracy Unit, Issue 4: plain-language display
      // label + one-line description (e.g. "Paused — Work has been paused.");
      // display only, the stored status is untouched.
      displayStatus: c.activity.plainStatus.label,
      displayStatusTone: c.activity.plainStatus.tone,
      statusDescription: c.activity.plainStatus.description,
      isUnusualActiveSession: c.isUnusualActiveSession,
      assetLabel: c.assetLabel,
      issue: c.issue,
      createdLabel: formatCreatedLabel(c.wo.created_at),
      // Task 2 — drives the list row's "NEW" badge; a pure display window,
      // not a workflow/status concept, so it's derived here rather than
      // stored anywhere.
      isNewJobCard: isRecentlyCreated(c.wo.created_at),
      workTeam: c.workTeam,
      assignmentChip: c.assignmentChip,
      materialsChip: c.materialsChip,
      workTimeChip: c.workTimeChip,
      closureChip: c.closureChip,
      closureReasons: c.closureReasons,
      materialAlert: c.materialAlert,
      materialsActionLabel: c.materialsActionLabel,
      materialsActionHref: c.materialsActionHref,
      showProcessMaterials: c.showProcessMaterials,
      materialsTotals: c.materialsTotals,
      manualRequirementCount: manualLinesByCard.get(c.wo.id)?.length ?? 0,
      manualLines: manualLinesByCard.get(c.wo.id) ?? [],
      // Unit 10G.14, Task 4 — per-line fulfillment rows, so the selected
      // Job Card panel can show each required material's own Required /
      // Available / Issued / Status, not just the job-card-wide totals sum.
      fulfillment: c.fulfillment,
      priorityBucket: c.priorityBucket,
      priorityLabel: PRIORITY_LABEL[c.priorityBucket],
      nextAction: c.nextAction,
      // Unit 10G.54, Task 6: once closure is requested, Data Entry can no
      // longer assign workers, manage worker sessions, or request closure
      // again on this Job Card — every one of these was previously gated
      // only on the underlying materials/worker/assignment state, which
      // still reads "ready"/"assignable" even after the request is already
      // in, since none of that state itself changes at request time.
      showAssignWorkers: (!c.hasAssignment || c.requirements.workers === "missing") && canEditAssignment && !c.isClosureRequested && !c.isClosed,
      canEditTeam: canEditAssignment && !c.isClosureRequested && !c.isClosed,
      showRequestClosure: c.closureReady && canRequestClosureRole && !c.isClosureRequested && !c.isClosed,
      // Review Closure & Approve — strictly the real Closure Requested
      // status (never "ready for closure") plus the same Manager/Super
      // Admin role check getClosureReviewDetailAction/approveJobCardClosure
      // enforce server-side; no new permission.
      showReviewClosure: c.isClosureRequested && isManagerRole,
      laborSummary: canViewCosts ? c.laborSummary : withoutLaborCosts(c.laborSummary),
      canManageSessions: canManageSessions && !c.isClosed && !c.isClosureRequested,
      isManager: isManagerRole,
      canViewCosts,
      detailHref: c.detailHref,
      // Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 7.
      estimatedHours: c.estimatedHours,
      // Manual Worker Time Entry — minutes only (no rates/cost) and dates.
      timeSummary: c.timeSource
        ? {
            automaticMinutes: c.timeSource.automaticMinutes,
            manualMinutes: c.timeSource.manualMinutes,
            correctedPeriods: c.timeSource.correctedPeriods,
            pendingManualEntries: c.timeSource.pendingManualEntries,
            pendingCorrections: c.timeSource.pendingCorrections,
            pendingByAssignment: c.timeSource.pendingByAssignment,
            manualMinutesByAssignment: c.timeSource.manualMinutesByAssignment,
            hoursReviewByAssignment: c.timeSource.hoursReviewByAssignment,
          }
        : null,
      dates: c.dates,
      timing: c.timing,
      canRequestManualTime: canRequestManualTime && !c.isClosed && !c.isClosureRequested,
      // Job Card Start / End Date (typed calendar dates, not worker time)
      // and the Edit Job Card button — the edit page and its save action
      // re-check permission, visibility and status.
      requestDates: {
        dateOfOrder: formatJobCardDate(c.wo.date_of_order),
        start: formatJobCardDate(c.wo.job_card_start_date),
        end: formatJobCardDate(c.wo.job_card_end_date),
      },
      canEditJobCard: canEditJobCards && isJobCardEditable(c.wo.status),
      editHref: editFromDailyActivityHref(c.wo.id, returnFilters),
      openRequest: c.openRequest,
      // Workers / materials present, confirmed not required, or missing —
      // and the controls to resolve a missing one (existing Assign Workers
      // and Job Card Materials Request flows; Not Required). Each action
      // re-checks permission and status on the server.
      requirements: {
        workers: c.requirements.workers,
        materials: c.requirements.materials,
        workersConfirmation: c.requirements.workersConfirmation,
        materialsConfirmation: c.requirements.materialsConfirmation,
        canConfirmNotRequired: canConfirmRequirements && !c.isClosureRequested && !c.isClosed,
        addMaterialsHref:
          canEditJobCards && isJobCardEditable(c.wo.status) ? editFromDailyActivityHref(c.wo.id, returnFilters, "materials") : null,
        // Separate from Add Materials: asks for supply for this job. Not while
        // a request is open (the server allows one at a time).
        requestMaterialsHref:
          canCreateMaterialsRequest && !c.isClosureRequested && !c.isClosed && !c.openRequest
            ? requestForJobHref(c.wo.id)
            : null,
      },
      // Needs My Action — the one action this viewer can take (list row).
      myActionMessage: c.myAction?.message ?? null,
      requestNote: c.requestNote,
      // Manager's "Return for Correction" remarks while still unresolved.
      closureReturn: c.closureReturn
        ? {
            remarks: c.closureReturn.comments,
            byName: c.closureReturn.decided_by ? (returnedByName.get(c.closureReturn.decided_by) ?? null) : null,
            at: c.closureReturn.decided_at.toISOString(),
          }
        : null,
    };
  });

  return (
    <>
      {/* Paused while the New Job Card wizard is open (auto-refresh.tsx:
          not for pages with unsaved form state). */}
      <AutoRefresh intervalMs={20000} enabled={!showNewJobCardModal} />
      <RealtimeRefresh watch={["job_card.", "work_order.", "materials_request.", "offline_inventory.", "material_ledger."]} />
      {showNewJobCardModal ? (
        <WorkOrderWizard
          currentUserId={context.userId}
          assets={newJobCardAssets}
          preselectedAssetId={null}
          dismissHref={dailyActivityHref(sp)}
          activeWorkers={newJobCardActiveWorkers}
          canAssignAtCreation={canAssignAtCreation}
        />
      ) : null}

      {/* Compact Control Board Unit 9C, Task 1: a slim, page-local header
          instead of the shared <PageHeader/> — that component's fixed
          py-4/py-6 + text-2xl/3xl sizing is deliberately roomy for normal
          pages, but this page's whole point is fitting more on one screen.
          Left untouched so every other page keeps its existing header. */}
      <div className="border-b border-[#DDE2EA] bg-white px-4 py-2.5 sm:px-6">
        <PageBreadcrumb items={[{ label: "Daily Activity" }]} />
        <div className="mt-0.5 flex flex-wrap items-start justify-between gap-2 border-l-4 border-[#ED1C24] pl-3">
          <div>
            <h1 className="text-lg font-black leading-tight text-[#111827] sm:text-xl">Daily Activity</h1>
            <p className="mt-0.5 text-xs leading-snug text-[#6B7280] sm:text-sm">
              Monitor active Job Cards, workers, materials, and closure readiness. Open a Job Card for full details.
            </p>
          </div>
          {/* Back + Create New Job Card only — other modules are in the
              sidebar. Create opens the existing New Job Card wizard here. */}
          <div className="flex flex-wrap items-center gap-2">
            <PageBackButton />
            {canCreateJobCard ? (
              <Link href={dailyActivityHref(sp, { new_job_card: "1" })} scroll={false} className={headerPrimaryBtn}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                Create New Job Card
              </Link>
            ) : null}
          </div>
        </div>
      </div>

      <div className="space-y-2 p-3 lg:p-4">
        {/* Summary cards (Task 4) — compact horizontal cards, still clickable
            shortcuts into the filters below. Daily Activity Summary
            Simplification Unit 10G.15: "Labor Hours Today" removed — this
            page is for monitoring/controlling active Job Cards, not labor
            reporting (labor hours still live on Worker Activity, the
            Manager dashboard, Job Card detail, Closure Review, and
            Reports). The remaining 4 cards now get 2x2 on mobile/tablet and
            one full-width row on desktop, with roomier spacing/sizing at
            lg to fill the space the removed card left behind. */}
        {/* Daily Activity Status Accuracy Unit, Issue 2/3/5: six Job Card
            count cards, each a link into the matching filter below (same
            matchesDailyActivityFilter() rule, same scope). 2 per row on
            phones, 3 on tablet/small desktop, all 6 in one row on xl. Labor
            Cost Today (cost-gated) moved to a slim line underneath so the
            six cards stay a clean grid. */}
        {scopeFilterLabels.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900" role="status">
            <span className="font-bold">Counts include only:</span>
            <span>{scopeFilterLabels.join(" · ")}</span>
            <Link href="/maintenance/daily-activity" className="ml-auto inline-flex min-h-8 items-center rounded-md border border-blue-300 bg-white px-3 font-bold text-blue-800 transition hover:bg-blue-100">
              Reset filters
            </Link>
          </div>
        ) : null}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:gap-3 xl:grid-cols-6">
          <SummaryCardLink href={statusHref("all")} label="Open Job Cards" value={summary.open} icon={Briefcase} tone="blue" active={statusFilter === "all"} />
          <SummaryCardLink
            href={statusHref("working")}
            label="Working Now"
            value={summary.working}
            detail={`${summary.workersWorking} worker${summary.workersWorking === 1 ? "" : "s"} working`}
            icon={PlayCircle}
            tone="green"
            active={statusFilter === "working"}
          />
          <SummaryCardLink
            href={statusHref("paused")}
            label="Paused"
            value={summary.paused}
            detail={`${summary.workersPaused} worker${summary.workersPaused === 1 ? "" : "s"} paused`}
            icon={PauseCircle}
            tone="amber"
            active={statusFilter === "paused"}
          />
          <SummaryCardLink href={statusHref("ready-closure")} label="Ready to Close" value={summary.readyToClose} detail="Work finished" icon={CheckCircle2} tone="teal" active={statusFilter === "ready-closure"} />
          <SummaryCardLink
            href={statusHref("waiting-approval")}
            label="Waiting for Approval"
            value={summary.waitingApproval}
            detail="Sent to manager"
            icon={Hourglass}
            tone="yellow"
            active={statusFilter === "waiting-approval"}
          />
          <SummaryCardLink href={statusHref("closed")} label="Closed Job Cards" value={summary.closed} detail="Closed today" icon={Archive} tone="gray" active={statusFilter === "closed"} />
        </div>
        {canViewCosts || computeLimited ? (
          <p className="flex flex-wrap gap-x-4 px-0.5 text-xs text-[#6B7280]">
            {canViewCosts ? (
              <span>
                Labor cost today: <strong className="text-[#111827]">{totalLaborAmountToday.toFixed(3)} KWD</strong>
              </span>
            ) : null}
            {computeLimited ? <span>Counts cover the latest {activeRows.length} of {totalActiveCount} open Job Cards. Narrow with search or Work Team.</span> : null}
          </p>
        ) : null}

        {/* Filters (Task 5) — one tight row: quick status chips, search,
            Work Team/Materials dropdowns, Reset. Wraps on narrow screens
            rather than stacking into separate rows. Status Accuracy Unit:
            chip labels now match the summary cards exactly; Closed Today
            added. */}
        <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-[#DDE2EA] bg-white p-2 shadow-sm">
          {/* Needs My Action — Job Cards with an action this viewer can take
              (Data Entry's default view). Count = the rows it shows. */}
          <FilterChip
            href={statusHref("needs-action")}
            label="Needs My Action"
            active={statusFilter === "needs-action"}
            urgent
            count={summary.needsMyAction}
          />
          <FilterChip href={statusHref("all")} label="All Active" active={statusFilter === "all"} />
          <FilterChip href={statusHref("working")} label="Working Now" active={statusFilter === "working"} />
          <FilterChip href={statusHref("paused")} label="Paused" active={statusFilter === "paused"} />
          <FilterChip href={statusHref("ready-closure")} label="Ready to Close" active={statusFilter === "ready-closure"} />
          <FilterChip href={statusHref("waiting-approval")} label="Waiting for Approval" active={statusFilter === "waiting-approval"} />
          <FilterChip href={statusHref("closed")} label="Closed Today" active={statusFilter === "closed"} />
          <FilterChip href={statusHref("materials-pending")} label="Materials Pending" active={statusFilter === "materials-pending"} urgent />
          <FilterChip href={statusHref("not-started")} label="Not Started" active={statusFilter === "not-started"} />

          <form className="flex flex-1 flex-wrap items-center gap-1.5">
            {/* A search from Needs My Action looks across All Active, so a
                specific Job Card is always found. */}
            <input type="hidden" name="status" value={statusFilter === "needs-action" ? "all" : statusFilter} />
            <div className="relative min-w-[180px] flex-1">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#9CA3AF]" aria-hidden="true" />
              <input
                type="text"
                name="q"
                defaultValue={search}
                placeholder="Search Job Card #, asset, plate, worker, issue…"
                className="focus-ring w-full rounded-md border border-[#E5E7EB] py-1 pl-7 pr-2 text-xs"
              />
            </div>
            <select name="team" defaultValue={teamFilter} className="focus-ring rounded-md border border-[#E5E7EB] px-2 py-1 text-xs">
              <option value="">All Work Teams</option>
              {TEAM_FILTERS.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
            <select name="materials" defaultValue={materialsFilter} className="focus-ring rounded-md border border-[#E5E7EB] px-2 py-1 text-xs">
              <option value="all">All Materials</option>
              {MATERIALS_FILTERS.filter((m) => m !== "all").map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <button
              type="submit"
              aria-label="Search"
              className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-md bg-[#ED1C24] px-2 text-white transition hover:bg-[#c8181e]"
            >
              <Search className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <Link
              href="/maintenance/daily-activity"
              className={`inline-flex min-h-7 items-center justify-center rounded-md border px-2 text-xs font-bold transition ${
                hasAnyFilter ? "border-[#E5E7EB] text-[#4B5563] hover:bg-gray-50" : "cursor-default border-transparent text-[#D1D5DB]"
              }`}
              aria-disabled={!hasAnyFilter}
            >
              Reset
            </Link>
          </form>
        </div>

        {/* Task 4/7 — split control board: compact left list, full-detail
            right panel for only the ONE selected Job Card. Client component
            (selection is local UI state, not URL/DB state). */}
        {/* Status Accuracy Unit: the empty state names the filter that is
            actually empty, and only mentions other filters when some are
            really applied (with a Reset right there). */}
        {boardCards.length === 0 ? (
          <EmptyState
            title={emptyCopy.title}
            message={
              hasScopeFilter
                ? `No “${STATUS_FILTER_LABEL[statusFilter]}” Job Cards match ${scopeFilterLabels.join(" · ")}. Reset filters to see everything.`
                : emptyCopy.message
            }
            action={
              statusFilter === "needs-action" ? (
                <Link href={statusHref("all")} className="inline-flex min-h-9 items-center rounded-md border border-[#E5E7EB] bg-white px-3 text-xs font-bold text-[#111827] transition hover:bg-gray-50">
                  Show All Active
                </Link>
              ) : hasAnyFilter ? (
                <Link href="/maintenance/daily-activity" className="inline-flex min-h-9 items-center rounded-md border border-[#E5E7EB] bg-white px-3 text-xs font-bold text-[#111827] transition hover:bg-gray-50">
                  Reset filters
                </Link>
              ) : undefined
            }
          />
        ) : (
          <>
            {returnedCardOutsideFilter ? (
              <p role="status" className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">
                <strong>{returnedCard?.wo.work_order_number ?? "This Job Card"}</strong> no longer matches “{STATUS_FILTER_LABEL[statusFilter]}”{hasScopeFilter ? " and the other filters" : ""}. It is shown because you just opened it.
              </p>
            ) : null}
            <DailyActivityBoard key={selectFirstId ?? "board"} cards={boardCards} canPrint={canPrint} initialSelectedId={selectFirstId} />
          </>
        )}

        {filtered.length > firstPage.length ? (
          <p className="text-center text-xs text-[#9CA3AF]">
            Showing the first {firstPage.length} of {filtered.length} matching Job Cards. Narrow with search or filters to find others.
          </p>
        ) : null}
      </div>
    </>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────

// Task 4 — a real link into the matching quick filter, with a highlighted
// ring when that filter is the one active. Uses a blue (not red) ring for
// "active filter" — Unit 9D's "fewer red highlights unless action/attention
// is needed" — red on this page is reserved for materials-pending/blocked
// states, not for "this is the filter you picked."
//
// Status Accuracy Unit, Issue 5: large number, short label, optional small
// detail line; tone colors match the list row's state colors
// (daily-activity-card.tsx PRIORITY_CARD_STYLE) so a card and its rows read
// as the same state.
type SummaryTone = "green" | "amber" | "teal" | "yellow" | "blue" | "gray";
const SUMMARY_ICON_TONE: Record<SummaryTone, string> = {
  green: "bg-[#16A34A]",
  amber: "bg-[#F59E0B]",
  teal: "bg-[#0D9488]",
  yellow: "bg-[#EAB308]",
  blue: "bg-[#2563EB]",
  gray: "bg-[#64748B]",
};

function SummaryCardLink({
  href,
  label,
  value,
  detail,
  icon: Icon,
  tone,
  active,
}: {
  href: string;
  label: string;
  value: number;
  detail?: string;
  icon: typeof Briefcase;
  tone: SummaryTone;
  active: boolean;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "true" : undefined}
      className={`flex min-h-[72px] min-w-0 items-center gap-2.5 rounded-lg border px-3 py-2.5 transition hover:border-[#2563EB] hover:shadow-sm lg:px-4 lg:py-3 ${
        active ? "border-[#2563EB] bg-blue-50/60 ring-2 ring-[#93C5FD]" : "border-[#E5E7EB] bg-white"
      }`}
    >
      <div className={`inline-flex shrink-0 rounded-md p-1.5 text-white ${SUMMARY_ICON_TONE[tone]}`}>
        <Icon className="h-4 w-4 lg:h-5 lg:w-5" aria-hidden="true" />
      </div>
      <div className="min-w-0">
        <p className="text-2xl font-black leading-none text-[#111827] lg:text-3xl">{value}</p>
        <p className="mt-1 truncate text-xs font-bold leading-tight text-[#374151]">{label}</p>
        {detail ? <p className="truncate text-[11px] leading-tight text-[#6B7280]">{detail}</p> : null}
      </div>
    </Link>
  );
}

// Task 5 — quick filter chip (pill link), highlighted when active. Only the
// "Materials Pending" chip (the one genuinely urgent filter) turns red when
// active — every other chip uses blue, per Unit 9D's "fewer red highlights
// unless action/attention is needed."
function FilterChip({
  href,
  label,
  active,
  urgent = false,
  count,
}: {
  href: string;
  label: string;
  active: boolean;
  urgent?: boolean;
  // Optional count badge (Needs My Action) — same number as its list.
  count?: number;
}) {
  const activeClass = urgent ? "border-[#ED1C24] bg-[#ED1C24] text-white" : "border-[#2563EB] bg-[#2563EB] text-white";
  return (
    <Link
      href={href}
      aria-current={active ? "true" : undefined}
      className={`inline-flex min-h-7 items-center justify-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-bold transition ${
        active ? activeClass : "border-[#E5E7EB] bg-white text-[#4B5563] hover:border-[#2563EB] hover:text-[#2563EB]"
      }`}
    >
      {label}
      {count !== undefined ? (
        <span className={`rounded-full px-1.5 text-[11px] leading-5 ${active ? "bg-white/25 text-white" : "bg-[#ED1C24] text-white"}`}>{count}</span>
      ) : null}
    </Link>
  );
}
