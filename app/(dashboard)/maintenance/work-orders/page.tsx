import Link from "next/link";
import { getWorkTimeFingerprint } from "@/lib/backend/work-orders/manager-work-hours";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Clock3,
  DollarSign,
  Eye,
  FileText,
  Package,
  Plus,
  Printer,
  ShieldAlert,
  TrendingUp,
  Wrench,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Prisma } from "@prisma/client";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { PageBackButton } from "@/components/layout/page-back-button";
import { headerPrimaryBtn } from "@/components/layout/header-actions";
import { StatusBadge } from "@/components/ui/status-badge";
import { requirePermission, type CurrentUserContext } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { canViewCosts } from "@/lib/reports/data";
import {
  OPEN_PR_STATUSES,
  displayPartsRequestStatus,
} from "@/lib/display/parts-request-labels";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";
import { getReviewedWorkOrderIds } from "@/lib/work-orders/review-status";
import { getPendingClarificationForWorkOrder } from "@/lib/backend/workflows/queries";
import {
  OPEN_JOB_CARD_STATUSES,
  ACTIVE_JOB_CARD_STATUSES,
  getPendingCorrectionWorkOrderIds,
  displaySimplifiedStatus,
  simplifiedStatusTone,
  NEEDS_UPDATE_LABEL,
  NEEDS_UPDATE_TONE,
} from "@/lib/work-orders/simplified-status";
import { AutoRefresh } from "@/components/auto-refresh";
import { RealtimeRefresh } from "@/components/realtime/realtime-refresh";
// Job Cards Direct Detail Navigation Unit 10G.26: RepairOrderQuickView (the
// quick-view popup previously opened by clicking a row here) is no longer
// used on this page — only its QuickViewData type is still needed, since
// JobCardOpenedModal/JobCardSubmittedModal below still take that same shape.
// The component itself is untouched and still used by the Dashboard and
// Materials Requests pages — do not remove it globally.
import type { QuickViewData } from "@/components/work-orders/repair-order-quick-view";
import { QuickViewRow } from "@/components/work-orders/quick-view-row";
import { JobCardCreatedModal } from "@/components/work-orders/job-card-created-modal";
import { JobCardOpenedModal } from "@/components/work-orders/job-card-opened-modal";
import { JobCardSubmittedModal } from "@/components/work-orders/job-card-submitted-modal";
import { canReceiveIssueMaterials } from "@/lib/parts-requests/visibility";
import { getMaterialFulfillmentForWorkOrder, summarizeMaterialAvailability } from "@/lib/work-orders/material-fulfillment";
import { WorkOrderWizard } from "@/components/work-orders/work-order-wizard";
import { getAssetPickerOptions } from "@/lib/assets/picker-options";
import { getActiveWorkerProfilesForAssignment } from "@/lib/backend/workers/service";
import { getTechnicianPickerOptions } from "@/lib/technicians/picker-options";
import { listDeletedJobCards } from "@/lib/backend/work-orders/job-card-deletion";
import { DeletedJobCardsHistory } from "@/components/work-orders/deleted-job-cards-history";
import { formatJobCardDate } from "@/lib/work-orders/job-card-edit";
import { formatKuwaitDate } from "@/lib/format/kuwait-time";
import { ON_TEAM_ASSIGNMENT_STATUSES } from "@/lib/backend/workers/constants";
import { getClosureReadinessForWorkOrders } from "@/lib/work-orders/closure-readiness-data";
import { getJobCardCostTotalsBulk } from "@/lib/work-orders/job-card-cost-summary";
import type { JobCardCostColumns } from "@/lib/reports/job-card-cost-columns";

// ── Constants ─────────────────────────────────────────────────────────────────

const PAGE_SIZE = 25;
// High Cost tab: Total Job Card Cost (KWD) at or above this.
const HIGH_COST_THRESHOLD_KWD = 500;

// Maintenance Workflow Redesign Unit 9 — Job Cards are fully closed only from
// "Closed"; legacy pre-Unit3 terminal strings are kept here defensively so any
// historical row is still treated as done (no action buttons, no "overdue").
const TERMINAL_STATUSES = [
  "Closed",
  // Legacy pre-Unit3 statuses — defensive fallback only, see lib/display/work-order-labels.ts.
  "Cancelled", "Rejected",
  "Completed by Technician", "Verified by Supervisor", "Confirmed by Requester",
];

const OVERDUE_DAYS = 7;

// Statuses whose Next Action hint reads "Ready to close" — checked against the
// shared closure conditions (getClosureReadinessForWorkOrders) first.
const CLOSURE_HINT_STATUSES = ["In Progress", "Reopened"];

type Tab = { label: string; status: string };

// Approval Workflow Unit 4 — Closure Approval Only: four plain, user-facing
// tabs (Draft/Active/Closure Requested/Closed) replace the prior five-tab
// set — there is no Manager approval before starting a Job Card any more,
// so "Submitted" and "Approved" are no longer their own tabs (folded into
// "Active" — see ACTIVE_JOB_CARD_STATUSES). "Correction Requested" is still
// not a tab (a pending correction is visible under "All" plus a small
// secondary "Needs Update" badge, see NEEDS_UPDATE_LABEL). "New" is reused
// as the "Draft" tab's status key — it already maps to Created via
// getStatusMap(), no change needed there.
// getStatusMap()'s other keys (Review/Submitted/Approved/Materials/Assigned/
// ReadyToAssign/"In Progress"/Open/Correction) are kept, unrendered, so any
// old bookmarked ?status=... link still resolves rows instead of erroring.
const SIMPLIFIED_JOB_CARD_TABS: Tab[] = [
  { label: "All",               status: "" },
  { label: "Draft",             status: "New" },
  { label: "Active",            status: "Active" },
  { label: "Closure Requested", status: "ClosureRequested" },
  { label: "Closed",            status: "Closed" },
];

// Single, role-independent mapping from tab/bucket keys → the DB status
// strings each bucket covers (Task 2):
//   New         — Created only
//   Review      — Under Review only
//   Approved    — Approved only
//   Materials   — Waiting Materials, Partially Issued, Materials Issued
//   Assigned    — Assigned only
//   In Progress — In Progress only
//   Closed      — Closed only
// Any status not listed here falls back to a single-value filter, so an old
// bookmarked/dashboard link with a raw legacy status string (?status=Draft,
// ?status=Rejected, etc.) still resolves to *something* instead of erroring —
// it will just always show under no bucket's badge (0 results), which is
// correct since no live record can hold that value under the locked Unit 3
// status model.
function getStatusMap(): Record<string, string[]> {
  return {
    New:          ["Created"],
    // Legacy/back-compat only — no new Job Card can reach "Under Review"
    // (Approval Workflow Unit 4: no Manager approval before starting).
    Review:       ["Under Review"],
    Submitted:    ["Under Review"],
    // Legacy/back-compat only — "Approved" is no longer its own bucket, it's
    // folded into ACTIVE_JOB_CARD_STATUSES below (Approval Workflow Unit 4).
    Approved:     ["Approved"],
    // Approval Workflow Unit 4: everything from "Approved" (the landing
    // status when Data Entry starts a Job Card) through materials moving/
    // assigned/in-progress collapses into the "Active" tab/KPI.
    Active:       ACTIVE_JOB_CARD_STATUSES,
    ClosureRequested: ["Closure Requested"],
    Materials:    ["Waiting Materials", "Partially Issued", "Materials Issued"],
    // Job Cards Ready-to-Assign Label and KPI Cleanup Task 1: a virtual
    // bucket, not a tab — only reachable via the "Ready to Assign" KPI card's
    // href — so its drill-down list matches the KPI's own status set
    // (Approved + Materials Issued) instead of just "Approved" alone. Note
    // this list filter is status-only (matches every existing tab's
    // behavior): it doesn't re-check the "not yet assigned"/"no blocking
    // materials request" refinement the KPI count itself applies, so it can
    // show a superset of the counted rows — the same known imprecision the
    // "Waiting Materials" KPI vs. "Materials" tab already has.
    ReadyToAssign: ["Approved", "Materials Issued"],
    Assigned:     ["Assigned"],
    "In Progress": ["In Progress"],
    Closed:       ["Closed"],
    // Legacy/back-compat tab keys — no longer rendered as tabs (Job Card
    // Status Simplification Task 4), kept so an old bookmarked/dashboard
    // link still resolves rows instead of erroring.
    Open:         OPEN_JOB_CARD_STATUSES,
  };
}

// Task 9 — wording for a status tab that has zero matching Job Cards, used
// only when no other filter (search/date/etc.) is also in play.
const TAB_EMPTY_STATE: Record<string, { title: string; message: string }> = {
  New: {
    title: "No draft Job Cards.",
    message: "Job Cards not yet started will appear here.",
  },
  ClosureRequested: {
    title: "No closure requests.",
    message: "Job Cards waiting for Manager approval to close will appear here.",
  },
  Submitted: {
    title: "No Job Cards submitted for review.",
    message: "Newly submitted Job Cards will appear here.",
  },
  Correction: {
    title: "No Job Cards need correction.",
    message: "Job Cards sent back for correction or added materials will appear here.",
  },
  Open: {
    title: "No open Job Cards.",
    message: "Approved Job Cards being worked on will appear here.",
  },
  Review: {
    title: "No Job Cards under review.",
    message: "New submitted Job Cards will appear here.",
  },
  Approved: {
    title: "No approved Job Cards.",
    message: "Job Cards approved by Manager, not yet closed, will appear here.",
  },
  Active: {
    title: "No active Job Cards.",
    message: "Job Cards with materials moving, assigned, or work in progress will appear here.",
  },
  Materials: {
    title: "No Job Cards waiting for materials.",
    message: "Job Cards blocked by materials will appear here.",
  },
  Assigned: {
    title: "No assigned Job Cards.",
    message: "Job Cards assigned to a technician will appear here.",
  },
  "In Progress": {
    title: "No Job Cards in progress.",
    message: "Job Cards being worked on will appear here.",
  },
  Closed: {
    title: "No closed Job Cards yet.",
    message: "Closed Job Cards will appear here.",
  },
};

function expandStatuses(tabStatus: string, combined: Record<string, string[]>): string[] {
  return combined[tabStatus] ?? [tabStatus];
}

// ── Types ─────────────────────────────────────────────────────────────────────

type SP = {
  page?: string;
  search?: string;
  status?: string;
  dept?: string;
  worker_type?: string;
  date_from?: string;
  date_to?: string;
  needs_action?: string;
  ceo_tab?: string;
  cost_min?: string;
  preview?: string;
  success?: string;
  warning?: string;
  mr_warning?: string;
  assign_warning?: string;
  jc?: string;
  scope?: string;
  created?: string;
  new_job_card?: string;
  asset_id?: string;
  // "1" shows the read-only Deleted Job Cards history — Super Admin audit
  // access only; no link to it is shown on this page any more.
  deleted?: string;
};

type PageProps = {
  searchParams?: Promise<SP>;
};

type StatusSummary = { status: string; _count: { _all: number } };

// ── URL helpers ───────────────────────────────────────────────────────────────

function buildHref(params: Partial<SP>): string {
  const p = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v) p.set(k, String(v)); });
  const q = p.toString();
  return q ? `/maintenance/work-orders?${q}` : "/maintenance/work-orders";
}

function tabHref(sp: SP, status: string): string {
  const merged: SP = { ...sp, status, page: "" };
  return buildHref(merged);
}

function pageHref(sp: SP, page: number): string {
  return buildHref({ ...sp, page: String(page) });
}

// ── Role-based needs-action filter ────────────────────────────────────────────

function getNeedsActionFilter(context: CurrentUserContext) {
  const p = context.permissions;
  const isAdmin = context.role?.slug === "super_admin";

  if (isAdmin || p.includes("work_orders.approve")) {
    // Approval Workflow Unit 4: the one Manager-facing decision point left is
    // approving a pending closure request. "Under Review" kept for backward
    // compatibility with any pre-existing row still sitting there (no new
    // Job Card can reach it — there is no approval before starting any more).
    return { status: { in: ["Closure Requested", "Under Review"] } };
  }
  if (p.includes("work_orders.assign")) {
    return { status: { in: ["Approved", "Materials Issued"] } };
  }
  if (p.includes("store.issue")) {
    return { status: { in: ["Waiting Materials", "Partially Issued"] } };
  }
  if (p.includes("purchase_requests.manage")) {
    // Purchase is explicitly out of scope for the simplified Job Card/
    // Materials Request model (Unit 3 locked decision) — kept as a no-op
    // filter rather than removed, since the Purchase Officer role/module is
    // untouched by this redesign.
    return { status: "Waiting for Purchase" as const };
  }
  if (p.includes("work_orders.manage")) {
    return { status: "Created" as const, created_by: context.userId };
  }
  return { status: { in: [] as string[] } };
}

// ── Per-row specific action button label ─────────────────────────────────────

// Job Card Action Clarity Fix Task 1: `hasAssignment` covers both
// `work_order_assignments` (legacy technician/Freelancer/Company) and active
// `work_order_worker_assignments` roster rows (Unit 7 Internal Team) — the
// caller already computes this per-row from the same `_count`/relation data
// used for the Assignment column, so this stays a pure label function.
function getRowActLabel(status: string, context: CurrentUserContext, hasAssignment: boolean): string | null {
  const p = context.permissions;
  const isAdmin = context.role?.slug === "super_admin";
  const canApprove = isAdmin || p.includes("work_orders.approve");
  const canAssign = isAdmin || p.includes("work_orders.assign");
  // Data Entry Dashboard/Tabs/Material Tracking Alignment Task 4: the Close
  // button used to piggyback on canApprove/canAssign, which happened to work
  // for every role tested so far but doesn't reflect the real permission
  // gating the Close action — checks work_orders.close explicitly instead,
  // per this task's "use existing permissions" rule.
  const canClose = isAdmin || p.includes("work_orders.close");
  // Data Entry Job Card Progress Update and Close Action Unit: generic
  // Assigned -> In Progress capability for Data Entry/Engineer/Manager
  // (excludes Technician here — Technician has its own dedicated Start
  // Work/Mark Completed flow on /technician/jobs, not this list's row action).
  const isTechnician = context.role?.slug === "technician";
  const canUpdateProgress = !isTechnician && (isAdmin || p.includes("work_orders.update"));
  // Simplified Workflow Correction Unit Task 2: work_orders.review
  // (Engineer) no longer grants the Review action button — Supervisor/
  // Manager (work_orders.approve) is the only reviewer in the active flow.
  if (canApprove && status === "Under Review") return "Review";
  // Job Card Action Clarity Fix Task 1: once a Job Card already has workers
  // assigned (internal roster or legacy technician/Freelancer/Company), the
  // row action is "Track Work" (direct link to Work Time Tracking on the
  // detail page — see the href override at the render site below), not a
  // second "Assign" — offering Assign again when someone's already assigned
  // just invites a confusing duplicate-assignment click.
  if (canAssign && ["Approved", "Partially Issued", "Materials Issued"].includes(status)) {
    return hasAssignment ? "Track Work" : "Assign Workers";
  }
  if (canUpdateProgress && status === "Assigned") return "Mark Work Started";
  if (p.includes("store.issue") && ["Waiting Materials", "Partially Issued"].includes(status)) return "Materials";
  // Simplified Job Card Approval Workflow Unit Task 4/9: Close is now valid
  // from any Open backend status, not just In Progress (status-rules.ts
  // transitions widened to match) — Data Entry or Supervisor/Manager can
  // close as soon as work is done, without an intermediate assignment step.
  if (canClose && OPEN_JOB_CARD_STATUSES.includes(status)) return "Close";
  // Legacy pre-Unit3 statuses — defensive fallback only.
  if (canApprove && ["Submitted", "Pending Approval"].includes(status)) return "Review";
  if (p.includes("store.issue") && ["Waiting for Parts", "Waiting for Purchase"].includes(status)) return "Materials";
  if (canClose &&
    ["Completed by Technician", "Verified by Supervisor", "Confirmed by Requester"].includes(status)) return "Close";
  return null;
}

// ── Next action label ─────────────────────────────────────────────────────────

function getNextAction(
  status: string,
  context: CurrentUserContext,
  hasPendingCorrection?: boolean,
  // Job Card Work Tracking Entry Points and Assignment Visibility Unit 8B,
  // Task 2: optional — every existing call site keeps working unchanged if
  // omitted, but the two "Ready to assign" cases below use it to apply the
  // task's exact priority ladder instead of a single static label.
  // closureReady: the shared closure check for this row (In Progress /
  // Reopened only) — "Ready to close" only when it passes.
  flags?: { hasInternalTeam: boolean; hasPendingMaterials: boolean; hasActiveSession: boolean; closureReady?: boolean }
): { label: string; mine: boolean } {
  const p = context.permissions;
  const isAdmin = context.role?.slug === "super_admin";
  const canApprove = isAdmin || p.includes("work_orders.approve");
  const canAssign = isAdmin || p.includes("work_orders.assign");
  const canClose = isAdmin || p.includes("work_orders.close");
  const isTechnician = context.role?.slug === "technician";
  const canUpdateProgress = !isTechnician && (isAdmin || p.includes("work_orders.update"));

  // A pending correction always wins over whatever the raw status implies
  // (Task 1/10) — a Job Card can have advanced into the Open bucket
  // (materials-only correction) while still waiting on Data Entry to
  // resubmit, and that must never look like a normal "ready to work" row.
  if (hasPendingCorrection) {
    return { label: "Correction requested — waiting on Data Entry", mine: p.includes("work_orders.manage") };
  }

  // Task 2's exact priority ladder — Active work session beats Materials
  // pending beats Workers assigned beats the plain "Ready to assign"
  // fallback. Only applied where the old text was literally "Ready to
  // assign" (Approved / Materials Issued below) — every other status
  // keeps its own, already-specific wording untouched.
  function readyToAssignOrBetter(): { label: string; mine: boolean } {
    if (flags?.hasActiveSession) return { label: "Work in progress", mine: false };
    if (flags?.hasPendingMaterials) return { label: "Materials pending", mine: false };
    if (flags?.hasInternalTeam) return { label: "Workers assigned", mine: false };
    return { label: "Ready to assign", mine: canAssign };
  }

  switch (status) {
    case "Created":           return { label: "Submit for review",        mine: p.includes("work_orders.manage") };
    // Plain status hint, not a command — this text isn't clickable (the real
    // action lives in the Action column), so it reads as "what's needed" not
    // "click here to do this". Data Entry Job Card Action Clarity Fix Task 1:
    // a reviewer/approver still sees the actionable "Needs review" (their
    // Action column button says "Review"); anyone without that permission
    // (Data Entry, Store, Viewer/Auditor) sees an explanatory, non-actionable
    // sentence instead, so a bare Job Cards list row makes clear *why* no
    // update button is offered rather than looking like a missing feature.
    // Simplified Workflow Correction Unit Task 2/6: the Engineer review step
    // is retired — Supervisor/Manager decides directly (canReview/
    // work_orders.review no longer grants the actionable hint here). The
    // hasPendingCorrection case is handled above this switch.
    case "Under Review":
      return { label: canApprove ? "Needs review" : "Waiting Supervisor / Manager Review", mine: canApprove };
    // Job Cards Ready-to-Assign Label and KPI Cleanup Task 3: "Assign
    // technician" read like an instruction aimed at whoever's viewing the
    // row, even for roles that can't act on it — "Ready to assign" is a
    // status statement instead, matching the new "Ready to Assign" KPI's
    // wording. The Action-column button (a separate label) still says "Assign".
    case "Approved":          return readyToAssignOrBetter();
    case "Waiting Materials":  return { label: "Waiting for materials",    mine: false };
    case "Partially Issued":  return { label: "Materials partially received", mine: canAssign };
    case "Materials Issued":  return readyToAssignOrBetter();
    case "Assigned":          return { label: canUpdateProgress ? "Ready to start" : "Technician to start", mine: canUpdateProgress };
    case "In Progress":
      if (flags?.closureReady === false) return { label: "Work in progress", mine: false };
      return { label: canClose ? "Ready to close" : "Work in progress", mine: canClose };
    case "Closed":             return { label: "Job card closed",          mine: false };
    // Legacy pre-Unit3 statuses — defensive fallback only.
    case "Draft":              return { label: "Submit for review",        mine: p.includes("work_orders.manage") };
    case "Submitted":
    case "Pending Approval":  return { label: "Needs review",             mine: canApprove };
    case "Parts Issued":      return { label: "Ready to assign",          mine: canAssign };
    case "Waiting for Parts":
    case "Waiting for Purchase": return { label: "Waiting for materials", mine: false };
    case "Completed by Technician":
    case "Verified by Supervisor":
    case "Confirmed by Requester": return { label: "Awaiting manager closure", mine: canClose };
    case "Rejected":          return { label: "Legacy status",             mine: false };
    case "Cancelled":         return { label: "Legacy status",             mine: false };
    case "Reopened":
      if (flags?.closureReady === false) return { label: "Work in progress", mine: false };
      return { label: "Ready to close", mine: canClose };
    default:                  return { label: status,                     mine: false };
  }
}

// ── Tone helpers ──────────────────────────────────────────────────────────────

function statusTone(s: string): "green" | "amber" | "red" | "blue" | "gray" {
  if (["Closed", "Approved", "Materials Issued"].includes(s)) return "green";
  if (s.includes("Waiting") || s === "Partially Issued" || s === "Under Review") return "amber";
  if (["Assigned", "In Progress"].includes(s)) return "blue";
  if (s === "Created") return "gray";
  // Legacy pre-Unit3 statuses — defensive fallback only.
  if (["Verified by Supervisor", "Confirmed by Requester", "Completed by Technician"].includes(s)) return "green";
  if (["Submitted", "Pending Approval"].includes(s)) return "amber";
  if (["Rejected", "Cancelled"].includes(s)) return "red";
  if (["Parts Issued"].includes(s)) return "blue";
  return "gray";
}

function formatDate(v: Date | string | null | undefined): string {
  if (!v) return "-";
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function ageInDays(createdAt: Date): number {
  return Math.floor((Date.now() - createdAt.getTime()) / 86_400_000);
}

// Kuwait time of day ("2:05 PM") — named explicitly so the server's own time
// zone never shifts the Created Date column.
function formatTime(v: Date | string | null | undefined): string {
  if (!v) return "";
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kuwait" });
}

// Materials column text — reuses the same Requested/Received grouping as
// the Materials Request list page, so wording stays consistent across both
// pages instead of exposing a bare icon.
// Performance Optimization Unit 3, Task 3: takes the pre-aggregated
// { total, openCount } summary (computed once per page via a single groupBy,
// see materialsSummaryByWoId below) instead of the full per-row
// parts_requests array — a work order with many linked Materials Requests no
// longer means loading every one of them just to count/classify them here.
function materialsColumnText(summary: { total: number; openCount: number }): string {
  if (summary.total === 0) return "No Materials Request";
  if (summary.openCount > 0) {
    return summary.openCount === 1 ? "1 Materials Request open" : `${summary.openCount} Materials Requests open`;
  }
  return summary.total === 1 ? "Materials received" : "All received";
}

function countFor(summaries: StatusSummary[], statuses: string[]): number {
  return summaries.filter((s) => statuses.includes(s.status)).reduce((n, s) => n + s._count._all, 0);
}

// ── Dev-only debug panel — Task 8 (JobCard-Creation-Visibility-HardFix-01) ────
// Shown only when NODE_ENV !== "production" and the list rendered empty, to
// help diagnose "created but not visible" reports without a debugger attached.
function DebugPanel({
  userId,
  roleSlug,
  scope,
  totalInDb,
  createdByUser,
  resultCount,
}: {
  userId: string;
  roleSlug: string;
  scope: string;
  totalInDb: number | null;
  createdByUser: number | null;
  resultCount: number;
}) {
  return (
    <div className="mx-auto mt-8 max-w-md rounded-md border border-dashed border-amber-300 bg-amber-50 p-3 text-left text-xs text-amber-900">
      <p className="mb-1.5 font-black uppercase tracking-wide">Debug (dev only)</p>
      <dl className="space-y-0.5 font-mono">
        <div className="flex justify-between gap-3"><dt>userId</dt><dd className="truncate">{userId}</dd></div>
        <div className="flex justify-between gap-3"><dt>role</dt><dd>{roleSlug || "(none)"}</dd></div>
        <div className="flex justify-between gap-3"><dt>scope</dt><dd>{scope}</dd></div>
        <div className="flex justify-between gap-3"><dt>total in DB</dt><dd>{totalInDb ?? "—"}</dd></div>
        <div className="flex justify-between gap-3"><dt>created by user</dt><dd>{createdByUser ?? "—"}</dd></div>
        <div className="flex justify-between gap-3"><dt>query result count</dt><dd>{resultCount}</dd></div>
      </dl>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Main page
// ─────────────────────────────────────────────────────────────────────────────

export default async function WorkOrdersPage({ searchParams }: PageProps) {
  const context = await requirePermission("work_orders.view");
  const sp = (await searchParams) ?? {};

  const page       = Math.max(1, Number(sp.page ?? 1) || 1);
  const search     = (sp.search ?? "").replace(/[%,()]/g, " ").trim().slice(0, 80);
  const status     = (sp.status ?? "").trim();
  const deptId     = /^[0-9a-f-]{36}$/i.test(sp.dept ?? "") ? sp.dept! : "";
  const workerType = (sp.worker_type ?? "").trim();
  const dateFrom   = (sp.date_from ?? "").trim();
  const dateTo     = (sp.date_to ?? "").trim();
  const needsAction = sp.needs_action === "1";
  const ceoTab  = (sp.ceo_tab  ?? "").trim();
  const costMin = (sp.cost_min ?? "").trim();

  // ── CEO / Management: executive-focused early return ──────────────────────
  if (context.role?.slug === "ceo_management") {
    const canSeeCosts = canViewCosts(context);
    const visibilityFilter = getWorkOrderVisibilityFilter(context);
    const ceoBase: Prisma.work_ordersWhereInput[] = [{ deleted_at: null }, visibilityFilter];

    const overdueThreshold = new Date();
    overdueThreshold.setDate(overdueThreshold.getDate() - OVERDUE_DAYS);

    // Tab-specific conditions stacked on top of visibility + user filters
    const tabConditions: Prisma.work_ordersWhereInput[] = [...ceoBase];
    if (ceoTab === "decisions") {
      tabConditions.push({ purchase_requests: { some: { status: "Pending CEO Approval" } } });
    } else if (ceoTab === "high_risk") {
      tabConditions.push({ priority: { in: ["High", "Urgent"] }, status: { notIn: TERMINAL_STATUSES } });
    } else if (ceoTab === "blocked") {
      tabConditions.push({ status: { in: ["Waiting for Parts", "Waiting for Purchase"] } });
    } else if (ceoTab === "overdue") {
      tabConditions.push({ created_at: { lt: overdueThreshold }, status: { notIn: TERMINAL_STATUSES } });
    }
    // High Cost tab and Cost min filter on the Total Job Card Cost — the same
    // number the Cost column shows and the Job Card print's Final Job Card
    // Cost (getJobCardCostTotalsBulk), not the saved total_work_order_cost,
    // which leaves out worker time, issued material and indirect cost. That
    // total is not a database column, so these two filters are applied below.
    const costFloors: number[] = [];
    if (ceoTab === "high_cost" && canSeeCosts) costFloors.push(HIGH_COST_THRESHOLD_KWD);
    // User-applied filters
    if (search) tabConditions.push({ OR: [
      { work_order_number: { contains: search, mode: "insensitive" } },
      { ordered_by:         { contains: search, mode: "insensitive" } },
      { operator_complaint: { contains: search, mode: "insensitive" } },
      { assets: { asset_name: { contains: search, mode: "insensitive" } } },
    ] });
    if (deptId)   tabConditions.push({ requested_by_department_id: deptId });
    if (dateFrom || dateTo) tabConditions.push({
      created_at: {
        ...(dateFrom ? { gte: new Date(dateFrom) }                    : {}),
        ...(dateTo   ? { lte: new Date(dateTo + "T23:59:59.999Z") }   : {}),
      },
    });
    if (canSeeCosts && costMin) {
      const costMinNum = parseFloat(costMin);
      if (!Number.isNaN(costMinNum)) costFloors.push(costMinNum);
    }
    const costFloor = costFloors.length ? Math.max(...costFloors) : null;

    const ceoWhere: Prisma.work_ordersWhereInput = { AND: tabConditions };
    const ceoSelect = {
      id: true,
      work_order_number: true,
      date_of_order: true,
      created_at: true,
      ordered_by: true,
      maintenance_type: true,
      priority: true,
      status: true,
      job_location: true,
      total_labor_cost: true,
      total_material_cost: true,
      assets: { select: { asset_code: true, asset_name: true, plate_number: true } },
      departments: { select: { name: true } },
      purchase_requests: { select: { id: true, status: true, estimated_total: true } },
    } satisfies Prisma.work_ordersSelect;

    // One page of Job Cards plus its count. Without a cost floor: database
    // paging, and cost totals for the 25 rows shown only. With one: every
    // matching Job Card's total in one bulk pass (a fixed number of queries,
    // never one per row), filtered on that total, then paged — so the count,
    // the pages and the Cost column all use the same number.
    const loadCeoPage = async () => {
      if (costFloor === null) {
        const [rows, total] = await Promise.all([
          prisma.work_orders.findMany({ where: ceoWhere, orderBy: { created_at: "desc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, select: ceoSelect }),
          prisma.work_orders.count({ where: ceoWhere }),
        ]);
        const costs = canSeeCosts ? await getJobCardCostTotalsBulk(rows) : new Map<string, JobCardCostColumns>();
        return { rows: rows.map((wo) => ({ ...wo, totalJobCardCost: costs.get(wo.id)?.totalCost ?? null })), total };
      }
      const candidates = await prisma.work_orders.findMany({
        where: ceoWhere,
        orderBy: { created_at: "desc" },
        select: { id: true, total_labor_cost: true, total_material_cost: true },
      });
      const costs = await getJobCardCostTotalsBulk(candidates);
      const matching = candidates.filter((c) => (costs.get(c.id)?.totalCost ?? 0) >= costFloor);
      const pageIds = matching.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((c) => c.id);
      const pageRows = pageIds.length ? await prisma.work_orders.findMany({ where: { id: { in: pageIds } }, select: ceoSelect }) : [];
      const byId = new Map(pageRows.map((r) => [r.id, r]));
      return {
        rows: pageIds.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r)).map((wo) => ({ ...wo, totalJobCardCost: costs.get(wo.id)?.totalCost ?? null })),
        total: matching.length,
      };
    };

    // "Cost Exposure" card: active (non-terminal) Job Cards whose Total Job
    // Card Cost is at or above the High Cost threshold — same total, one bulk
    // pass, only for a viewer who may see costs. (It used to show a fixed 0.)
    const countHighCostActive = async () => {
      if (!canSeeCosts) return 0;
      const active = await prisma.work_orders.findMany({
        where: { AND: [...ceoBase, { status: { notIn: TERMINAL_STATUSES } }] },
        select: { id: true, total_labor_cost: true, total_material_cost: true },
      });
      const costs = await getJobCardCostTotalsBulk(active);
      return active.filter((c) => (costs.get(c.id)?.totalCost ?? 0) >= HIGH_COST_THRESHOLD_KWD).length;
    };

    const [
      { rows: ceoWorkOrders, total: ceoCount },
      highCostActiveCount,
      decisionsCount, highRiskCount, blockedCount, overdueCount, ceoFinanceCount,
      ceoDepts,
    ] = await Promise.all([
      loadCeoPage(),
      countHighCostActive(),
      prisma.work_orders.count({ where: { AND: [...ceoBase, { purchase_requests: { some: { status: "Pending CEO Approval" } } }] } }),
      prisma.work_orders.count({ where: { AND: [...ceoBase, { priority: { in: ["High", "Urgent"] }, status: { notIn: TERMINAL_STATUSES } }] } }),
      prisma.work_orders.count({ where: { AND: [...ceoBase, { status: { in: ["Waiting for Parts", "Waiting for Purchase"] } }] } }),
      prisma.work_orders.count({ where: { AND: [...ceoBase, { created_at: { lt: overdueThreshold }, status: { notIn: TERMINAL_STATUSES } }] } }),
      prisma.work_orders.count({ where: { AND: [...ceoBase, { purchase_requests: { some: { status: { in: ["Pending Finance Approval", "Pending CEO Approval"] } } } }] } }),
      prisma.departments.findMany({ where: { is_active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);

    const ceoTotalPages  = Math.max(1, Math.ceil(ceoCount / PAGE_SIZE));
    const ceoHasFilters  = !!(search || deptId || dateFrom || dateTo || costMin || ceoTab);

    return (
      <>
        <PageHeader
          title="Executive Work Orders"
          description="High-risk work orders, blocked operations, and items needing executive attention."
          actions={<PageBackButton />}
        />
        <div className="space-y-4 p-4 lg:p-6">

          {/* Executive KPI cards */}
          <section className="grid gap-3 grid-cols-2 sm:grid-cols-3 lg:grid-cols-6">
            <KpiCard title="Needs CEO Decision"        value={decisionsCount}  href="?ceo_tab=decisions" tone={decisionsCount  > 0 ? "red"   : "gray"} icon={ShieldAlert}   detail="CEO approval required"             urgent={decisionsCount > 0} />
            <KpiCard title="High Risk Work"            value={highRiskCount}   href="?ceo_tab=high_risk" tone={highRiskCount   > 0 ? "amber" : "gray"} icon={Zap}           detail="High/urgent open work orders"      urgent={highRiskCount > 0} />
            <KpiCard title="Blocked Operations"        value={blockedCount}    href="?ceo_tab=blocked"   tone={blockedCount    > 0 ? "amber" : "gray"} icon={Package}       detail="Waiting for materials or purchase" />
            <KpiCard title="Overdue Critical"          value={overdueCount}    href="?ceo_tab=overdue"   tone={overdueCount    > 0 ? "red"   : "gray"} icon={AlertTriangle} detail={`Open ${OVERDUE_DAYS}+ days`}      urgent={overdueCount > 0} />
            <KpiCard title="Cost Exposure"             value={highCostActiveCount}               href={canSeeCosts ? "?ceo_tab=high_cost" : "/reports/work-orders?report=cost-exposure"} tone="blue"  icon={canSeeCosts ? DollarSign : Eye} detail={canSeeCosts ? "High-cost active work orders" : "View cost report"} />
            <KpiCard title="Waiting Finance/Purchase"  value={ceoFinanceCount} href="?ceo_tab=decisions" tone={ceoFinanceCount > 0 ? "amber" : "gray"} icon={TrendingUp}    detail="Finance or CEO approval pending" />
          </section>

          {/* Executive quick filters */}
          <section className="rounded-md border border-[#E5E7EB] bg-white px-4 py-3 shadow-sm">
            <p className="mb-2.5 text-xs font-black uppercase text-[#4B5563]">
              Executive Filters — CEO / Management
            </p>
            <div className="flex flex-wrap gap-2">
              {([
                { label: "CEO Decisions", tab: "decisions" },
                { label: "High Risk",     tab: "high_risk" },
                { label: "Blocked",       tab: "blocked"   },
                { label: "Overdue",       tab: "overdue"   },
                ...(canSeeCosts ? [{ label: "High Cost", tab: "high_cost" }] : []),
              ] as { label: string; tab: string }[]).map((f) => (
                <Link
                  key={f.tab}
                  href={`/maintenance/work-orders?ceo_tab=${f.tab}`}
                  className={`rounded-md px-3 py-1.5 text-xs font-bold transition ${
                    ceoTab === f.tab
                      ? "bg-[#ED1C24] text-white"
                      : "border border-[#E5E7EB] text-[#111827] hover:border-[#ED1C24] hover:bg-red-50 hover:text-[#ED1C24]"
                  }`}
                >
                  {f.label}
                </Link>
              ))}
              {ceoTab && (
                <Link href="/maintenance/work-orders" className="rounded-md border border-[#E5E7EB] px-3 py-1.5 text-xs font-bold text-[#4B5563] hover:bg-gray-50">
                  Clear tab
                </Link>
              )}
            </div>
          </section>

          {/* CEO filter form */}
          <CeoFilterSection sp={sp} departments={ceoDepts} canSeeCosts={canSeeCosts} />

          {/* CEO tabs */}
          <CeoTabBar ceoTab={ceoTab} sp={sp} decisionsCount={decisionsCount} highRiskCount={highRiskCount} blockedCount={blockedCount} overdueCount={overdueCount} totalCount={ceoCount} />

          {/* Executive work orders table */}
          <section className="overflow-hidden rounded-b-md border border-t-0 border-[#E5E7EB] bg-white shadow-sm">
            <div className="flex items-center justify-between border-b border-[#E5E7EB] bg-gray-50 px-4 py-3">
              <div>
                <p className="text-xs font-black uppercase text-[#4B5563]">Executive work order items</p>
                <p className="mt-0.5 text-sm font-semibold text-[#111827]">
                  {ceoCount.toLocaleString()} {ceoHasFilters ? "matching" : "executive"} items
                  {ceoHasFilters && (
                    <Link href="/maintenance/work-orders" className="ml-2 text-xs font-bold text-[#ED1C24] underline">Clear filters</Link>
                  )}
                </p>
              </div>
              {decisionsCount > 0 && !ceoTab && (
                <StatusBadge label={`${decisionsCount} need CEO decision`} tone="red" />
              )}
            </div>
            {ceoWorkOrders.length > 0 ? (
              <CeoWorkOrderTable workOrders={ceoWorkOrders} canSeeCosts={canSeeCosts} overdueThreshold={overdueThreshold} />
            ) : (
              <div className="px-4 py-10">
                <EmptyState
                  title="No executive work order items need attention right now."
                  message={ceoHasFilters ? "Try adjusting or clearing the filters." : "All executive-relevant work orders are up to date."}
                  action={
                    ceoHasFilters
                      ? <Link href="/maintenance/work-orders"><Button variant="secondary">Clear filters</Button></Link>
                      : undefined
                  }
                />
              </div>
            )}
          </section>

          {/* Pagination */}
          <div className="flex items-center justify-between rounded-md border border-[#E5E7EB] bg-white p-3 text-sm font-semibold text-[#4B5563]">
            <span>Page {page} of {ceoTotalPages} &nbsp;·&nbsp; {ceoCount.toLocaleString()} items</span>
            <div className="flex gap-2">
              {page > 1 && (
                <Link href={buildHref({ ...sp, page: String(page - 1) })} className="rounded-md border border-[#E5E7EB] px-3 py-2 text-[#111827] hover:bg-gray-50">Previous</Link>
              )}
              {page < ceoTotalPages && (
                <Link href={buildHref({ ...sp, page: String(page + 1) })} className="rounded-md border border-[#E5E7EB] px-3 py-2 text-[#111827] hover:bg-gray-50">Next</Link>
              )}
            </div>
          </div>

        </div>
      </>
    );
  }
  // ── End CEO early-return ──────────────────────────────────────────────────

  const dateFilter =
    dateFrom || dateTo
      ? {
          ...(dateFrom ? { gte: new Date(dateFrom) }               : {}),
          ...(dateTo   ? { lte: new Date(dateTo + "T23:59:59.999Z") } : {}),
        }
      : undefined;

  // ── Visibility filter: scope every query to what this role may see ────────
  // getWorkOrderVisibilityFilter() itself now guarantees "OR I created it" for
  // every role (JobCard-Creation-Visibility-HardFix-01 Task 3) — no per-page
  // widening needed any more. scope=created (set on the post-create redirect,
  // see upsertWorkOrderAction) is kept only as a marker for the debug log and
  // for a "My Job Cards" default, not as a visibility mechanism.
  const visibilityFilter = getWorkOrderVisibilityFilter(context);
  const scopeCreated = sp.scope === "created";

  const roleSlug = context.role?.slug ?? "";
  const isNormalUser = ["maintenance_data_entry", "department_requester"].includes(roleSlug);
  const statusMap = getStatusMap();

  // Filters shared between the table and the tab/KPI status counts —
  // everything except the status/tab condition itself and needsAction (a
  // separate toggle orthogonal to tabs). Tab counts are built from this same
  // base so a search/date/department filter narrows both the table and the
  // tab counts identically — no second count-vs-row mismatch on top of the
  // "Review" tab bug fixed below.
  const nonStatusConditions: Prisma.work_ordersWhereInput[] = [
    { deleted_at: null },
    visibilityFilter,
  ];
  if (deptId)     nonStatusConditions.push({ requested_by_department_id: deptId });
  if (workerType) nonStatusConditions.push({ worker_type: workerType });
  if (dateFilter) nonStatusConditions.push({ date_of_order: dateFilter });
  if (search)     nonStatusConditions.push({
    OR: [
      { work_order_number: { contains: search, mode: "insensitive" } },
      { ordered_by:         { contains: search, mode: "insensitive" } },
      { job_location:       { contains: search, mode: "insensitive" } },
      { operator_complaint: { contains: search, mode: "insensitive" } },
      { assets: { asset_code:   { contains: search, mode: "insensitive" } } },
      { assets: { asset_name:   { contains: search, mode: "insensitive" } } },
      { assets: { plate_number: { contains: search, mode: "insensitive" } } },
      // Task 8: also match by requested material name on a linked Materials Request.
      { parts_requests: { some: { parts_request_items: { some: { description: { contains: search, mode: "insensitive" } } } } } },
    ],
  });
  const nonStatusWhere: Prisma.work_ordersWhereInput = { AND: nonStatusConditions };

  // Job Card Status Simplification Task: a pending correction is now a
  // secondary "Needs Update" badge on whatever the Job Card's real lifecycle
  // status already is, never its own tab/KPI bucket — but the underlying id
  // set is still resolved up front, both for that per-row badge and because
  // the ?status=Correction filter itself stays reachable (e.g. the Manager/
  // Data Entry dashboards' "View Corrections" links) even though it's no
  // longer a visible tab. A correction request stays attached to the Job
  // Card's underlying maintenance_manager_review step even if the record's
  // own status has since moved into the Open bucket (e.g. Materials
  // Issued), so both id sets are checked together.
  // Performance Optimization Unit 3, Task 3: these two id lookups are
  // independent of each other — Promise.all instead of two sequential awaits.
  const [underReviewIdsAll, openIdsAll] = await Promise.all([
    prisma.work_orders.findMany({
      where: { AND: [...nonStatusConditions, { status: "Under Review" }] },
      select: { id: true },
    }).then((rows) => rows.map((r) => r.id)),
    prisma.work_orders.findMany({
      where: { AND: [...nonStatusConditions, { status: { in: OPEN_JOB_CARD_STATUSES } }] },
      select: { id: true },
    }).then((rows) => rows.map((r) => r.id)),
  ]);
  const correctionIdSet = await getPendingCorrectionWorkOrderIds([...underReviewIdsAll, ...openIdsAll]);

  // Full WHERE for the list: shared filters + the status/tab condition +
  // needsAction stacked as AND.
  const listConditions: Prisma.work_ordersWhereInput[] = [...nonStatusConditions];
  if (status === "Materials") {
    // Show job cards that have at least one open materials request (not just those with WO status "Waiting Materials")
    listConditions.push({ parts_requests: { some: { status: { in: OPEN_PR_STATUSES } } } });
  } else if (status === "Correction") {
    listConditions.push({ id: { in: [...correctionIdSet] } });
  } else if (status) {
    // Bug fix: this used to push `{ status }` (the raw tab key from the URL,
    // e.g. "Review" or "New") instead of the actual mapped DB status
    // (`statusList[0]`, e.g. "Under Review" or "Created") whenever a tab
    // maps to exactly one status. That's why the "Review" tab showed a
    // correct count (computed separately via the same statusMap through
    // tabCount/groupBy) but the table itself always came back empty — no
    // work_order row has status literally "Review". Tabs whose key happens
    // to equal the real status string (Approved/Assigned/In Progress/Closed)
    // were unaffected by coincidence only.
    const statusList = expandStatuses(status, statusMap);
    listConditions.push(statusList.length === 1 ? { status: statusList[0] } : { status: { in: statusList } });
  }
  if (needsAction) listConditions.push(getNeedsActionFilter(context));
  const where: Prisma.work_ordersWhereInput = { AND: listConditions };

  const [workOrders, count, statusSummaries] =
    await Promise.all([
      prisma.work_orders.findMany({
        where,
        orderBy: { created_at: "desc" },
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        select: {
          id: true,
          work_order_number: true,
          date_of_order: true,
          created_at: true,
          // The saved date-only Job Card fields (same columns the New / Edit
          // Job Card forms write) — never derived from worker sessions or
          // the closure approval.
          job_card_start_date: true,
          job_card_end_date: true,
          ordered_by: true,
          maintenance_type: true,
          worker_type: true,
          status: true,
          job_location: true,
          created_by: true,
          operator_complaint: true,
          assets: { select: { id: true, asset_code: true, asset_name: true, plate_number: true } },
          work_order_assignments: {
            select: {
              assignment_type: true,
              external_name: true,
              external_company: true,
              profiles: { select: { full_name: true } },
            },
          },
          // Job Card Work Tracking Entry Points and Assignment Visibility
          // Unit 8B, Task 1/2/8: two more fields on this same already-paginated
          // page-level query (not a new round trip, not a per-row query) — the
          // Unit 7 Internal Team roster (work_order_worker_assignments) and
          // Unit 8 active work sessions are otherwise invisible here, which is
          // exactly why "Not assigned"/no work-in-progress signal could show
          // even when a Job Card actually has both.
          _count: {
            select: {
              work_order_worker_assignments: { where: { status: { in: ON_TEAM_ASSIGNMENT_STATUSES } } },
              work_order_work_sessions: { where: { status: "Active" } },
            },
          },
        },
      }),
      prisma.work_orders.count({ where }),
      prisma.work_orders.groupBy({
        by: ["status"],
        where: nonStatusWhere,
        _count: { _all: true },
      }),
    ]);

  const totalPages = Math.max(1, Math.ceil(count / PAGE_SIZE));

  // Performance Optimization Unit 3, Task 3: replaces the previous
  // `parts_requests: { select: { status: true } }` on the main list query
  // (which loaded every linked Materials Request's row for every one of the
  // 25 work orders on the page, unbounded per row) with one groupBy scoped to
  // just this page's work order ids, aggregated in SQL.
  const pageWorkOrderIds = workOrders.map((w) => w.id);
  const materialsStatusCounts = pageWorkOrderIds.length
    ? await prisma.parts_requests.groupBy({
        by: ["work_order_id", "status"],
        where: { work_order_id: { in: pageWorkOrderIds } },
        _count: { _all: true },
      })
    : [];
  const materialsSummaryByWoId = new Map<string, { total: number; openCount: number }>();
  for (const row of materialsStatusCounts) {
    if (!row.work_order_id) continue;
    const entry = materialsSummaryByWoId.get(row.work_order_id) ?? { total: 0, openCount: 0 };
    entry.total += row._count._all;
    if (row.status !== "Issued") entry.openCount += row._count._all;
    materialsSummaryByWoId.set(row.work_order_id, entry);
  }
  // "Ready to close" hint — only for rows whose hint depends on it, using the
  // same closure conditions as Daily Activity / the closure guard (workers
  // finished, materials done, workers / materials present or confirmed not
  // required, no time waiting for the Manager).
  const closureHintIds = workOrders.filter((w) => CLOSURE_HINT_STATUSES.includes(w.status)).map((w) => w.id);
  const closureReadinessById = await getClosureReadinessForWorkOrders(prisma, closureHintIds);

  // ── Quick-view preview data ───────────────────────────────────────────────
  // `created` (set on the post-create redirect) is a fallback source for the
  // id in case `preview` is ever missing — Task 6/7 (JobCard-Creation-
  // Visibility-HardFix-01): the success modal must never depend on a single
  // query param surviving the round trip.
  const rawPreviewParam = sp.preview || sp.created;
  const previewId =
    rawPreviewParam && /^[0-9a-f-]{36}$/i.test(rawPreviewParam) ? rawPreviewParam : null;

  const canAssignModal =
    context.role?.slug === "super_admin" ||
    context.permissions.includes("work_orders.assign") ||
    context.permissions.includes("work_orders.approve");

  const [previewWO, prData, techsForModal, previewMaterialFulfillment] = previewId
    ? await Promise.all([
        prisma.work_orders.findFirst({
          where: {
            AND: [{ id: previewId }, { deleted_at: null }, visibilityFilter],
          },
          select: {
            id: true,
            work_order_number: true,
            status: true,
            maintenance_type: true,
            worker_type: true,
            operator_complaint: true,
            description_of_work: true,
            ordered_by: true,
            date_of_order: true,
            created_at: true,
            job_location: true,
            created_by: true,
            assets: {
              select: {
                id: true,
                asset_code: true,
                asset_name: true,
                category: true,
                brand: true,
                model: true,
                plate_number: true,
                status: true,
                location: true,
                condition: true,
                criticality: true,
              },
            },
            departments: { select: { name: true } },
            work_order_assignments: {
              select: {
                assignment_type: true,
                external_name: true,
                external_company: true,
                external_contact_person: true,
                external_phone: true,
                external_trade: true,
                profiles: { select: { full_name: true } },
              },
            },
            // Simplify Assignment Picker and Started Modal Unit 7D, Task 9:
            // one more field on this same existing query — no new round trip
            // — so the success modal can tell "Internal Team assigned" apart
            // from "nothing assigned yet" (the legacy work_order_assignments
            // relation above only covers technician/Freelancer/Company).
            // Job Card Work Tracking Entry Points and Assignment Visibility
            // Unit 8B, Task 3: active-session count, same additive pattern.
            _count: {
              select: {
                work_order_required_parts: true,
                work_order_attachments: true,
                work_order_worker_assignments: { where: { status: { in: ON_TEAM_ASSIGNMENT_STATUSES } } },
                work_order_work_sessions: { where: { status: "Active" } },
              },
            },
          },
        }),
        prisma.parts_requests.findMany({
          where: { work_order_id: previewId },
          select: {
            id: true,
            parts_request_number: true,
            status: true,
            updated_at: true,
            parts_request_items: { select: { id: true, description: true, quantity_requested: true, issued_quantity: true } },
          },
          orderBy: { created_at: "desc" },
          take: 20,
        }),
        canAssignModal
          ? getTechnicianPickerOptions()
          : Promise.resolve([] as Array<{ id: string; full_name: string }>),
        // Job Card Action Clarity Fix Task 3: Required Materials vs. Offline
        // Inventory fulfillment for the ONE previewed Job Card only — this
        // is the same per-Job-Card query the full detail page already runs
        // (lib/work-orders/material-fulfillment.ts), safe here because it's
        // gated behind previewId (a single row), never run per list row.
        getMaterialFulfillmentForWorkOrder(prisma, previewId),
      ])
    : [
        null,
        [] as Array<{ id: string; parts_request_number: string | null; status: string; parts_request_items: { id: string; description: string; quantity_requested: unknown; issued_quantity: unknown }[] }>,
        [] as Array<{ id: string; full_name: string }>,
        [] as Awaited<ReturnType<typeof getMaterialFulfillmentForWorkOrder>>,
      ];

  const isAdmin = context.role?.slug === "super_admin";

  // New Job Card Modal Wizard Refactor: opened via ?new_job_card=1, same
  // convention as ?preview below — overlaid on top of this list page rather
  // than navigating to the old standalone full page.
  const canCreateJobCard = isAdmin || context.permissions.includes("work_orders.manage");
  const showNewJobCardModal = sp.new_job_card === "1" && canCreateJobCard;
  const newJobCardAssets = showNewJobCardModal ? await getAssetPickerOptions() : [];
  // Optional Work Assignment During Job Card Creation Unit 7C, Task 10.
  const canAssignAtCreation = isAdmin || context.permissions.includes("work_orders.assign");
  const newJobCardActiveWorkers =
    showNewJobCardModal && canAssignAtCreation ? await getActiveWorkerProfilesForAssignment(context) : [];

  // The previewed Job Card may not be one of the rows currently on this page
  // (e.g. opened via a direct/bookmarked ?preview= link), so its reviewed
  // status is looked up on its own rather than assumed to be in reviewedIds.
  // The two lookups below only depend on previewWO (not on each other), so
  // they run concurrently rather than as sequential awaits.
  const [previewReviewed, previewPendingClarification] = await Promise.all([
    previewWO && previewWO.status === "Under Review"
      ? getReviewedWorkOrderIds([previewWO.id]).then((ids) => ids.has(previewWO.id))
      : Promise.resolve(false),
    // Looked up independently (not reused from correctionIdSet above) so the
    // popup is correct even for a directly-linked/bookmarked preview id that
    // isn't part of this page's current tab/pagination scope. Uses the same
    // single-record query as the Job Card detail page's correction banner
    // (Data Entry Correction Note Visibility Cleanup Task 1) so the quick-view
    // popup and the full detail page never disagree about the note's content.
    previewWO ? getPendingClarificationForWorkOrder(previewWO.id) : Promise.resolve(null),
  ]);
  const previewHasPendingCorrection = previewPendingClarification !== null;
  const previewCorrectionRequester = previewPendingClarification?.requested_by
    ? await prisma.profiles.findUnique({
        where: { id: previewPendingClarification.requested_by },
        select: { full_name: true },
      })
    : null;
  // Close Job Card's stale-hours check (read with the rest of the preview).
  const previewTimeFingerprint = previewWO ? await getWorkTimeFingerprint(prisma, previewWO.id) : null;
  const drawerData: QuickViewData | null = previewWO
    ? {
        id: previewWO.id,
        timeFingerprint: previewTimeFingerprint,
        work_order_number: previewWO.work_order_number,
        status: previewWO.status,
        displayStatus: displaySimplifiedStatus(previewWO.status),
        maintenance_type: previewWO.maintenance_type,
        worker_type: previewWO.worker_type,
        operator_complaint: previewWO.operator_complaint,
        description_of_work: previewWO.description_of_work,
        ordered_by: previewWO.ordered_by,
        date_of_order: previewWO.date_of_order?.toISOString() ?? null,
        created_at: previewWO.created_at.toISOString(),
        job_location: previewWO.job_location,
        assets: previewWO.assets
          ? {
              id: previewWO.assets.id,
              asset_code: previewWO.assets.asset_code,
              asset_name: previewWO.assets.asset_name,
              category: previewWO.assets.category,
              brand: previewWO.assets.brand,
              model: previewWO.assets.model,
              plate_number: previewWO.assets.plate_number,
              status: previewWO.assets.status,
              location: previewWO.assets.location,
              condition: previewWO.assets.condition,
              criticality: previewWO.assets.criticality,
            }
          : null,
        department_name: previewWO.departments?.name ?? null,
        technician_names: previewWO.work_order_assignments
          .filter((a) => a.assignment_type === "INTERNAL_TECHNICIAN" && a.profiles?.full_name)
          .map((a) => a.profiles!.full_name),
        technicians: techsForModal,
        primary_assignment: previewWO.work_order_assignments[0]
          ? {
              assignment_type: previewWO.work_order_assignments[0].assignment_type,
              external_name: previewWO.work_order_assignments[0].external_name ?? null,
              external_company: previewWO.work_order_assignments[0].external_company ?? null,
              external_contact_person: previewWO.work_order_assignments[0].external_contact_person ?? null,
              external_phone: previewWO.work_order_assignments[0].external_phone ?? null,
              external_trade: previewWO.work_order_assignments[0].external_trade ?? null,
            }
          : null,
        required_parts_count: previewWO._count.work_order_required_parts,
        // Job Card Work Tracking Entry Points and Assignment Visibility
        // Unit 8B, Task 3/4.
        internalTeamCount: previewWO._count.work_order_worker_assignments,
        hasActiveWorkSession: previewWO._count.work_order_work_sessions > 0,
        // Job Card Action Clarity Fix Task 3.
        materialsAvailability: summarizeMaterialAvailability(previewMaterialFulfillment),
        parts_requests_count: prData.length,
        open_parts_requests_count: prData.filter((pr) =>
          OPEN_PR_STATUSES.includes(pr.status)
        ).length,
        last_parts_request_status: prData[0]
          ? displayPartsRequestStatus(prData[0].status)
          : null,
        all_parts_requests: prData.map((pr) => ({
          id: pr.id,
          parts_request_number: pr.parts_request_number,
          status: pr.status,
          version: pr.updated_at.toISOString(),
          items: pr.parts_request_items.map((item) => ({
            id: item.id,
            description: item.description,
            quantity_requested: Number(item.quantity_requested),
            issued_quantity: Number(item.issued_quantity),
          })),
        })),
        attachment_count: previewWO._count.work_order_attachments,
        roleSlug: context.role?.slug ?? "",
        canApprove:
          isAdmin || context.permissions.includes("work_orders.approve"),
        canAssign:
          isAdmin || context.permissions.includes("work_orders.assign"),
        canManage:
          isAdmin || context.permissions.includes("work_orders.manage"),
        canReview:
          isAdmin || context.permissions.includes("work_orders.review"),
        canRequestCorrection:
          isAdmin || context.permissions.includes("work_orders.request_correction"),
        // Approval Workflow Unit 4: direct "Close Job Card" is now
        // Manager-only (matches closeWorkOrder()'s own role check) — Data
        // Entry uses Request Closure instead (full detail page).
        canClose:
          isAdmin || context.role?.slug === "maintenance_manager",
        canUpdateProgress:
          isAdmin || context.permissions.includes("work_orders.update"),
        canReceiveMaterials: canReceiveIssueMaterials(context),
        canCreateParts:
          isAdmin ||
          context.permissions.includes("parts_requests.create") ||
          context.permissions.includes("work_orders.manage"),
        reviewed: previewReviewed,
        hasPendingCorrection: previewHasPendingCorrection,
        pendingCorrectionNote: previewPendingClarification
          ? {
              question: previewPendingClarification.question,
              requestedByName: previewCorrectionRequester?.full_name ?? null,
              requestedAt: previewPendingClarification.requested_at.toISOString(),
            }
          : null,
        isCreator: previewWO.created_by === context.userId,
        closeHref: buildHref({ ...sp, preview: undefined }),
        previewParamName: "preview",
      }
    : null;

  // Simplify Assignment Picker and Started Modal Unit 7D, Task 9: covers all
  // three assignment types — the legacy work_order_assignments relation
  // (technician self-service/Freelancer/External Company) plus the Unit 7
  // Internal Team roster count added to the previewWO query above.
  const previewHasAssignment = previewWO
    ? previewWO.work_order_assignments.length > 0 || previewWO._count.work_order_worker_assignments > 0
    : false;
  const previewHasRequiredMaterials = (previewWO?._count.work_order_required_parts ?? 0) > 0;

  // ── Job Card creation success modal ───────────────────────────────────────
  // A newly created Job Card redirects here with ?success=job-card-created — the
  // modal must render purely off that param, independent of whether the preview
  // fetch (drawerData) actually found the record, so a visibility/timing edge
  // case never hides the confirmation (Job Cards-CreateSuccess-UX-02 Task 2).
  const showCreatedModal = sp.success === "job-card-created";
  const createdDismissHref = buildHref({
    ...sp,
    preview: undefined,
    success: undefined,
    warning: undefined,
    jc: undefined,
    scope: undefined,
    created: undefined,
  });

  // Manager Approval Success Popup and Materials Awaiting Receipt Flow Task
  // 1/2: approveJobCardAndMaterialsAction now returns here (or to the
  // dashboard/Materials Requests list, whichever the Manager approved from)
  // with ?success=job-card-opened&preview=<id> instead of forcing navigation
  // to the full detail page — reuses the same drawerData already fetched for
  // the ?preview= quick-view, no separate query needed.
  const showOpenedModal = sp.success === "job-card-opened" && Boolean(drawerData);
  const openedDismissHref = buildHref({ ...sp, preview: undefined, success: undefined });

  // Draft Submit UX Cleanup Task 1/2: same pattern as showOpenedModal above —
  // submitWorkOrderAction now returns here with ?success=job-card-submitted
  // instead of forcing navigation to the full detail page.
  const showSubmittedModal = sp.success === "job-card-submitted" && Boolean(drawerData);
  const submittedDismissHref = buildHref({ ...sp, preview: undefined, success: undefined });

  // Approval Workflow Unit 4: the four simplified counts — mirror
  // SIMPLIFIED_JOB_CARD_TABS exactly. A pending correction no longer carves
  // records out of Active — it's a secondary per-row badge now (see
  // correctionIdSet usage in the row render below), so these are plain
  // status-array counts, same pattern as draft/closed.
  const totalWOs        = statusSummaries.reduce((n, s) => n + s._count._all, 0);
  const draftCount      = countFor(statusSummaries, ["Created"]);
  const activeCount     = countFor(statusSummaries, ACTIVE_JOB_CARD_STATUSES);
  const closureRequestedCount = countFor(statusSummaries, ["Closure Requested"]);
  const closed          = countFor(statusSummaries, ["Closed"]);

  const hasFilters = search || status || deptId || workerType || dateFrom || dateTo || needsAction;
  // Non-tab filters — used to decide whether a zero-result table gets the
  // tab-specific empty state (Task 9) or the generic "adjust your filters" one.
  const hasNonTabFilters = Boolean(search || deptId || workerType || dateFrom || dateTo || needsAction);

  const activeTabs: Tab[] = SIMPLIFIED_JOB_CARD_TABS;
  // The specific status tab currently selected, if any — used to word the
  // list header simply, e.g. "9 awaiting review job cards" (Task 8). Stays
  // null for "My Job Cards" (status === "") and for raw/unmapped status
  // values reached via an old bookmark or dashboard link.
  const activeTab = status ? SIMPLIFIED_JOB_CARD_TABS.find((t) => t.status === status) ?? null : null;

  // ── Debug log — visibility scope, search params, and record counts ──────
  // Task 8 (JobCard-CreateSuccess-UX-02): kept lightweight and dev-only so it
  // never becomes noisy in production, but always covers the fields needed to
  // diagnose a "created but not visible" report — role/department, the exact
  // where-clause scope, searchParams, result counts, and the preview fetch.
  if (process.env.NODE_ENV === "development") {
    console.log("[WO-VISIBILITY]", {
      userId: context.userId,
      roleSlug,
      departmentId: context.department?.id ?? "(none)",
      searchParams: sp,
      scopeCreated,
      scope: Object.keys(visibilityFilter).length === 0 ? "ALL" : JSON.stringify(visibilityFilter),
      totalVisible: totalWOs,
      statusSummaries: statusSummaries.map((s) => `${s.status}:${s._count._all}`).join(", "),
      previewId,
      previewFound: !!drawerData,
    });
  }

  // ── Onboarding empty state — no job cards in scope ───────────────────────
  if (totalWOs === 0) {
    const isManagerRole = roleSlug === "maintenance_manager";

    // Dev-only debug counts for the panel below — Task 8. Only queried when
    // actually needed (empty state, non-production) so this never adds cost
    // to the normal path.
    let debugTotalInDb: number | null = null;
    let debugCreatedByUser: number | null = null;
    if (process.env.NODE_ENV !== "production") {
      [debugTotalInDb, debugCreatedByUser] = await Promise.all([
        prisma.work_orders.count({ where: { deleted_at: null } }),
        prisma.work_orders.count({ where: { deleted_at: null, created_by: context.userId } }),
      ]);
    }

    // Three distinct personas — Task 9 (JobCard-Creation-Visibility-HardFix-01).
    // Never shows the old "awaiting your team" framing right after a create
    // redirect; the success modal (rendered below, independent of this branch)
    // is the actual confirmation the user needs at that moment.
    let emptyTitle: string;
    let emptyMessage: string;
    if (isNormalUser) {
      emptyTitle = "No Job Cards created yet.";
      emptyMessage = "Your submitted Job Cards will appear here.";
    } else if (isManagerRole) {
      emptyTitle = "No Job Cards awaiting review.";
      emptyMessage = "New submitted Job Cards will appear here.";
    } else {
      emptyTitle = "No Job Cards found.";
      emptyMessage = "Create a Job Card to start tracking maintenance work.";
    }
    const showCreateButtons = !isManagerRole;

    return (
      <>
        {showNewJobCardModal && (
          <WorkOrderWizard
            currentUserId={context.userId}
            assets={newJobCardAssets}
            preselectedAssetId={sp.asset_id ?? null}
            dismissHref={buildHref({ ...sp, new_job_card: undefined, asset_id: undefined })}
            activeWorkers={newJobCardActiveWorkers}
            canAssignAtCreation={canAssignAtCreation}
          />
        )}
        {showCreatedModal && (
          <JobCardCreatedModal
            jobCardId={previewId}
            jobCardNumber={drawerData?.work_order_number ?? sp.jc ?? null}
            isDraft={drawerData?.status === "Created"}
            assetName={drawerData?.assets?.asset_name ?? null}
            issue={drawerData?.operator_complaint ?? null}
            attachmentWarning={sp.warning === "attachments-failed"}
            materialsRequestWarning={sp.mr_warning === "1"}
            assignmentWarning={sp.assign_warning === "1"}
            hasAssignment={previewHasAssignment}
            hasRequiredMaterials={previewHasRequiredMaterials}
            dismissHref={createdDismissHref}
          />
        )}
        <PageHeader
          title="Job Cards"
          description="Track job cards, technician work, waiting materials, and repair history."
          actions={
            <>
              <PageBackButton />
              {canCreateJobCard ? (
                <Link href={buildHref({ ...sp, new_job_card: "1" })} className={headerPrimaryBtn}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Create New Job Card
                </Link>
              ) : null}
            </>
          }
        />
        <div className="p-4 lg:p-6">
          <div className="mx-auto flex max-w-md flex-col items-center gap-6 py-20 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-full border border-[#E5E7EB] bg-[#F5F6F8]">
              <ClipboardList className="h-8 w-8 text-[#9CA3AF]" aria-hidden="true" />
            </div>
            <div>
              <h2 className="text-lg font-black text-[#111827]">{emptyTitle}</h2>
              <p className="mt-2 text-sm leading-relaxed text-[#4B5563]">{emptyMessage}</p>
            </div>
            {showCreateButtons && (
              <div className="flex flex-col gap-3 sm:flex-row">
                <Link
                  href={buildHref({ ...sp, new_job_card: "1" })}
                  className="inline-flex items-center gap-2 rounded-md bg-[#ED1C24] px-5 py-2.5 text-sm font-bold text-white transition hover:bg-[#c8181e]"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Create Job Card
                </Link>
                <Link
                  href="/assets"
                  className="inline-flex items-center gap-2 rounded-md border border-[#E5E7EB] bg-white px-5 py-2.5 text-sm font-bold text-[#111827] transition hover:bg-gray-50"
                >
                  View Assets
                </Link>
              </div>
            )}
          </div>
          {process.env.NODE_ENV !== "production" && (
            <DebugPanel
              userId={context.userId}
              roleSlug={roleSlug}
              scope={scopeCreated ? "created" : "normal"}
              totalInDb={debugTotalInDb}
              createdByUser={debugCreatedByUser}
              resultCount={totalWOs}
            />
          )}
        </div>
      </>
    );
  }

  // Job Card deletion requests are no longer part of the operational
  // workflow, so the Pending Deletion Requests section and its history link
  // are gone from this page. The read-only Deleted Job Cards history stays
  // reachable by Super Admin at ?deleted=1 for audit; nothing is queried for
  // anyone else and no historical record is touched.
  const showDeletedHistory = context.role?.slug === "super_admin" && sp.deleted === "1";
  const deletedJobCards = showDeletedHistory ? await listDeletedJobCards(context) : [];

  return (
    <>
      <AutoRefresh intervalMs={15000} />
      <RealtimeRefresh watch={["job_card.", "work_order.", "materials_request.", "store_materials."]} />
      {showNewJobCardModal ? (
        <WorkOrderWizard
          currentUserId={context.userId}
          assets={newJobCardAssets}
          preselectedAssetId={sp.asset_id ?? null}
          dismissHref={buildHref({ ...sp, new_job_card: undefined, asset_id: undefined })}
          activeWorkers={newJobCardActiveWorkers}
          canAssignAtCreation={canAssignAtCreation}
        />
      ) : showCreatedModal ? (
        <JobCardCreatedModal
          jobCardId={previewId}
          jobCardNumber={drawerData?.work_order_number ?? sp.jc ?? null}
          isDraft={drawerData?.status === "Created"}
          assetName={drawerData?.assets?.asset_name ?? null}
          issue={drawerData?.operator_complaint ?? null}
          attachmentWarning={sp.warning === "attachments-failed"}
          materialsRequestWarning={sp.mr_warning === "1"}
          assignmentWarning={sp.assign_warning === "1"}
          hasAssignment={previewHasAssignment}
          hasRequiredMaterials={previewHasRequiredMaterials}
          dismissHref={createdDismissHref}
        />
      ) : showOpenedModal && drawerData ? (
        <JobCardOpenedModal data={drawerData} dismissHref={openedDismissHref} />
      ) : showSubmittedModal && drawerData ? (
        <JobCardSubmittedModal data={drawerData} dismissHref={submittedDismissHref} />
      ) : null}
      <PageHeader
        title="Job Cards"
        description="Search, filter, and track Job Cards."
        actions={
          <>
            {/* Back + Create New Job Card only — other modules are in the
                sidebar. The button shows only to users the wizard opens for
                (canCreateJobCard), so it is never a dead button. */}
            <PageBackButton />
            {canCreateJobCard ? (
              <Link href={buildHref({ ...sp, new_job_card: "1" })} className={headerPrimaryBtn}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                Create New Job Card
              </Link>
            ) : null}
          </>
        }
      />

      <div className="space-y-3 p-4 lg:p-6">
        {/* ── Operational KPI cards ─────────────────────────────────────────── */}
        {/* Job Card Status Simplification Task 3: five plain, user-facing
            statuses (Draft/Submitted/Approved/Active/Closed) — "Correction
            Requested" is no longer a headline KPI (a pending correction is a
            secondary "Needs Update" badge on the affected row instead, still
            reachable via the Correction Requested/Data Entry banners
            elsewhere), and "Open" is split into "Approved"/"Active".
            Job Cards Summary Card Size Polish Unit 10G.17: was
            lg:grid-cols-6 for exactly 5 cards, leaving an empty 6th slot and
            each card narrower than it needed to be — now lg:grid-cols-5 so
            all 5 share the row evenly, plus a wider gap (gap-3 → gap-4) for
            "clean gap between cards" at every breakpoint. Mobile/tablet
            wrapping (grid-cols-2 / sm:grid-cols-3) is unchanged — both
            already matched this unit's "2-column mobile" / "2-3 column
            tablet" targets. */}
        <section className="grid gap-4 grid-cols-2 sm:grid-cols-3 lg:grid-cols-5">
          <JobCardsSummaryCard
            title="All Job Cards"
            value={totalWOs}
            href="/maintenance/work-orders"
            tone="blue"
            icon={ClipboardList}
            detail={isNormalUser ? "All my job cards" : "All maintenance job cards"}
          />
          <JobCardsSummaryCard
            title="Draft"
            value={draftCount}
            href={buildHref({ status: "New" })}
            tone="gray"
            icon={FileText}
            detail="Not yet started"
          />
          <JobCardsSummaryCard
            title="Active"
            value={activeCount}
            href={buildHref({ status: "Active" })}
            tone="blue"
            icon={Wrench}
            detail="Started — work in progress"
          />
          <JobCardsSummaryCard
            title="Closure Requested"
            value={closureRequestedCount}
            href={buildHref({ status: "ClosureRequested" })}
            tone={closureRequestedCount > 0 ? "amber" : "gray"}
            icon={Clock3}
            detail="Waiting on Manager to approve closing"
            urgent={closureRequestedCount > 0}
          />
          <JobCardsSummaryCard
            title="Closed"
            value={closed}
            href={buildHref({ status: "Closed" })}
            tone="green"
            icon={CheckCircle2}
            detail="Closed job cards"
          />
        </section>

        {showDeletedHistory ? <DeletedJobCardsHistory rows={deletedJobCards} /> : null}

        {/* ── Filters ───────────────────────────────────────────────────────── */}
        <FilterSection sp={sp} />

        {/* ── Status tabs ──────────────────────────────────────────────────── */}
        <div className="overflow-x-auto rounded-t-md border border-[#E5E7EB] bg-white shadow-sm">
          <div className="flex min-w-max">
            {activeTabs.map((tab) => {
              const isActive = tab.status === "" ? !status : status === tab.status;
              const itemCount =
                tab.status === "" ? totalWOs :
                tab.status === "New" ? draftCount :
                tab.status === "Active" ? activeCount :
                tab.status === "ClosureRequested" ? closureRequestedCount :
                tab.status === "Closed" ? closed : 0;
              return (
                <Link
                  key={tab.status || "all"}
                  href={tabHref(sp, tab.status)}
                  className={`flex min-h-[48px] cursor-pointer items-center gap-2 whitespace-nowrap border-b-2 px-4 text-sm font-bold transition ${
                    isActive
                      ? "border-[#ED1C24] bg-red-50/60 text-[#ED1C24]"
                      : "border-transparent text-[#111827] hover:bg-gray-50"
                  }`}
                >
                  {tab.label}
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-bold ${
                      isActive ? "bg-[#ED1C24] text-white" : "bg-gray-100 text-[#4B5563]"
                    }`}
                  >
                    {itemCount}
                  </span>
                </Link>
              );
            })}
          </div>
        </div>

        {/* ── Work orders table ─────────────────────────────────────────────── */}
        <section className="overflow-hidden rounded-b-md border border-t-0 border-[#E5E7EB] bg-white shadow-sm">
          <div className="flex items-center justify-between border-b border-[#E5E7EB] bg-gray-50 px-4 py-3">
            <div>
              <p className="text-xs font-black uppercase text-[#4B5563]">Job Card Records</p>
              <p className="mt-0.5 text-sm font-semibold text-[#111827]">
                {count.toLocaleString()} {activeTab ? `${activeTab.label.toLowerCase()} ` : hasFilters ? "matching " : "total "}job cards
                {hasFilters && (
                  <Link href="/maintenance/work-orders" className="ml-2 text-xs font-bold text-[#ED1C24] underline">
                    Clear filters
                  </Link>
                )}
              </p>
            </div>
          </div>

          <div className="overflow-x-auto">
            {/* Headers: bold 13px charcoal on a light-gray band, one shared
                padding/alignment. Cells use px-3 so all 10 columns fit a
                normal desktop width; narrower screens keep the existing
                horizontal scroll inside this wrapper. */}
            <table className="w-full min-w-[1000px] text-left text-sm">
              <thead className="border-b border-[#E5E7EB] bg-[#F3F4F6] text-[13px] font-bold leading-tight text-[#1F2937] [&_th]:px-3 [&_th]:py-3 [&_th]:align-middle">
                <tr>
                  <th>Created Date</th>
                  <th>Job Card</th>
                  <th>Asset / Equipment / Vehicle</th>
                  <th>Issue</th>
                  <th>Materials</th>
                  <th>Status</th>
                  <th>Assignment</th>
                  <th>Job Card Open Date</th>
                  <th>Job Card Closed Date</th>
                  <th className="text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E7EB]">
                {workOrders.length > 0 ? (
                  workOrders.map((wo) => {
                    // Job Card Work Tracking Entry Points and Assignment
                    // Visibility Unit 8B, Task 1/2: the Internal Team roster
                    // (Unit 7) is checked first — it's a completely separate
                    // table from work_order_assignments below, so a Job Card
                    // assigned only through Unit 7C's wizard/the detail page's
                    // "Assign Internal Team" panel was previously invisible
                    // here and fell through to "Not assigned".
                    const internalTeamCount = wo._count.work_order_worker_assignments;
                    const hasActiveSession = wo._count.work_order_work_sessions > 0;
                    // Job Card Action Clarity Fix Task 1: same assignment
                    // detection the Assignment column already uses below
                    // (internalTeamCount from the roster + legacy
                    // work_order_assignments), reused here so the Action
                    // button and the Assignment column never disagree.
                    const rowHasAssignment = internalTeamCount > 0 || wo.work_order_assignments.length > 0;
                    const actLabel   = getRowActLabel(wo.status, context, rowHasAssignment);
                    const nextAct    = getNextAction(
                      wo.status,
                      context,
                      correctionIdSet.has(wo.id),
                      {
                        hasInternalTeam: internalTeamCount > 0,
                        hasPendingMaterials: (materialsSummaryByWoId.get(wo.id)?.openCount ?? 0) > 0,
                        hasActiveSession,
                        closureReady: closureReadinessById.get(wo.id)?.ready,
                      }
                    );
                    const isTerminal = TERMINAL_STATUSES.includes(wo.status);
                    const age        = ageInDays(wo.created_at);
                    const isOverdue  = age > OVERDUE_DAYS && !isTerminal;
                    const assignedDisplay = (() => {
                      if (internalTeamCount > 0) {
                        return `${internalTeamCount} worker${internalTeamCount === 1 ? "" : "s"} assigned`;
                      }
                      if (!wo.work_order_assignments.length) return null;
                      const a = wo.work_order_assignments[0];
                      if (a.assignment_type === "FREELANCER") return `Freelancer: ${a.external_name ?? ""}`;
                      if (a.assignment_type === "EXTERNAL_COMPANY") return `Company: ${a.external_company ?? ""}`;
                      const names = wo.work_order_assignments
                        .filter((x) => x.profiles != null)
                        .map((x) => x.profiles!.full_name);
                      return names.join(", ") || null;
                    })();

                    const rowBg = (() => {
                      // Legacy pre-Unit3 statuses (Rejected/Cancelled) — defensive fallback only.
                      if (wo.status === "Rejected" || wo.status === "Cancelled") return "bg-red-50/50 hover:bg-red-50";
                      if (isOverdue) return "bg-red-50/30 hover:bg-red-50";
                      if (["Waiting Materials", "Partially Issued", "Waiting for Parts", "Waiting for Purchase"].includes(wo.status)) return "bg-amber-50/40 hover:bg-amber-50";
                      if (["Assigned", "In Progress", "Approved", "Materials Issued", "Parts Issued"].includes(wo.status)) return "bg-blue-50/30 hover:bg-blue-50";
                      if (["Closed", "Completed by Technician", "Verified by Supervisor", "Confirmed by Requester"].includes(wo.status)) return "bg-green-50/30 hover:bg-green-50";
                      return "hover:bg-gray-50";
                    })();

                    // Job Cards Direct Detail Navigation Unit 10G.26: was
                    // `?preview=<id>` (opened the quick-view popup on this
                    // same page); now the real Job Card detail route —
                    // clicking the Job Card number, anywhere else on the
                    // row, or the row's own Action button all navigate
                    // straight there, same as the existing Full Details
                    // button already did.
                    const detailHref = `/maintenance/work-orders/${wo.id}`;

                    return (
                      <QuickViewRow key={wo.id} href={detailHref} className={rowBg}>
                        {/* Created Date — actual date/time in Kuwait time, no
                            relative "Created today"/"X days ago" wording. */}
                        <td className="whitespace-nowrap px-3 py-3">
                          <p className="text-xs font-semibold text-[#111827]">{formatKuwaitDate(wo.created_at, "-")}</p>
                          <p className="text-xs text-[#6B7280]">{formatTime(wo.created_at)}</p>
                          {isOverdue && <p className="text-xs font-bold text-[#DC2626]">Overdue</p>}
                        </td>

                        {/* Repair order */}
                        <td className="px-3 py-3">
                          <Link
                            href={detailHref}
                            className="block truncate font-bold text-[#111827] hover:text-[#ED1C24]"
                          >
                            {wo.work_order_number ?? "Unnumbered"}
                          </Link>
                          <p className="truncate text-xs text-[#4B5563]">{wo.ordered_by}</p>
                          <p className="text-xs text-[#9CA3AF]">{formatDate(wo.date_of_order)}</p>
                        </td>

                        {/* Asset / Equipment / Vehicle */}
                        <td className="px-3 py-3">
                          {wo.assets ? (
                            <Link href={`/assets/${wo.assets.id}`} className="group/asset block">
                              <p className="font-semibold text-[#111827] transition group-hover/asset:text-[#ED1C24]">
                                {wo.assets.asset_name}
                              </p>
                              <p className="text-xs text-[#4B5563]">
                                {wo.assets.asset_code}
                                {wo.assets.plate_number ? ` · ${wo.assets.plate_number}` : ""}
                              </p>
                            </Link>
                          ) : (
                            <span className="text-xs text-[#9CA3AF]">No asset linked</span>
                          )}
                        </td>

                        {/* Issue */}
                        <td className="max-w-[180px] px-3 py-3">
                          {wo.operator_complaint ? (
                            <p className="line-clamp-2 text-xs text-[#111827]">{wo.operator_complaint}</p>
                          ) : (
                            <span className="text-xs text-[#9CA3AF]">—</span>
                          )}
                        </td>

                        {/* Materials — plain wording instead of a bare icon */}
                        <td className="px-3 py-3">
                          <p className="text-xs text-[#111827]">{materialsColumnText(materialsSummaryByWoId.get(wo.id) ?? { total: 0, openCount: 0 })}</p>
                        </td>

                        {/* Status — simplified user-facing status (Job Card
                            Status Simplification Task 5): Draft/Submitted/
                            Approved/Active/Closed, never the raw backend
                            "Under Review" wording. A pending correction no
                            longer replaces this with "Correction Requested"
                            — it shows as a small secondary "Needs Update"
                            badge next to the normal primary status instead. */}
                        <td className="px-3 py-3">
                          <div className="flex flex-wrap items-center gap-1">
                            {(() => {
                              const simplified = displaySimplifiedStatus(wo.status);
                              return <StatusBadge label={simplified} tone={simplifiedStatusTone(simplified)} />;
                            })()}
                            {correctionIdSet.has(wo.id) && (
                              <StatusBadge label={NEEDS_UPDATE_LABEL} tone={NEEDS_UPDATE_TONE} />
                            )}
                          </div>
                          {!isTerminal && (
                            <p className={`mt-1 text-xs ${nextAct.mine ? "font-bold text-[#ED1C24]" : "text-[#9CA3AF]"}`}>
                              {nextAct.label}
                            </p>
                          )}
                        </td>

                        {/* Assignment */}
                        <td className="px-3 py-3">
                          {assignedDisplay ? (
                            <span className="text-sm text-[#111827]">{assignedDisplay}</span>
                          ) : (
                            <span className="text-xs text-[#9CA3AF]">Not assigned</span>
                          )}
                        </td>

                        {/* Job Card Start / End Date — the saved date-only
                            fields, shown as their own calendar date (no time
                            zone applied), "Not entered" when blank. */}
                        <td className="whitespace-nowrap px-3 py-3">
                          {wo.job_card_start_date ? (
                            <span className="text-xs font-semibold text-[#111827]">{formatJobCardDate(wo.job_card_start_date)}</span>
                          ) : (
                            <span className="text-xs text-[#9CA3AF]">Not entered</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3">
                          {wo.job_card_end_date ? (
                            <span className="text-xs font-semibold text-[#111827]">{formatJobCardDate(wo.job_card_end_date)}</span>
                          ) : (
                            <span className="text-xs text-[#9CA3AF]">Not entered</span>
                          )}
                        </td>

                        {/* Action */}
                        <td className="whitespace-nowrap px-3 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            <Link
                              href={`/maintenance/work-orders/${wo.id}`}
                              className="inline-block rounded-md border border-[#E5E7EB] px-3 py-2 text-center text-xs font-bold text-[#111827] transition hover:bg-gray-50"
                            >
                              Full Details
                            </Link>
                            {/* Job Card Action Clarity Fix Task 1: "Track
                                Work" jumps straight to the Job Card detail
                                page's Work Time Tracking section. Job Cards
                                Direct Detail Navigation Unit 10G.26: every
                                other actLabel button (Review/Assign Workers/
                                Mark Work Started/Close/Materials) used to
                                open the same-page quick-view popup via
                                `?preview=`; now it navigates straight to the
                                Job Card detail page too — same target as
                                Full Details above — whose own Next Action
                                panel (Overview tab) already surfaces
                                whichever of those actions applies, so
                                nothing that popup offered is lost. */}
                            {actLabel === "Track Work" ? (
                              <Link
                                href={`/maintenance/work-orders/${wo.id}#work-time-tracking`}
                                className="inline-block rounded-md bg-[#ED1C24] px-3 py-2 text-center text-xs font-bold text-white transition hover:bg-[#c8181e]"
                              >
                                {actLabel}
                              </Link>
                            ) : actLabel ? (
                              <Link
                                href={detailHref}
                                className="inline-block rounded-md bg-[#ED1C24] px-3 py-2 text-center text-xs font-bold text-white transition hover:bg-[#c8181e]"
                              >
                                {actLabel}
                              </Link>
                            ) : null}
                            {!isNormalUser && context.permissions.includes("work_orders.print") && (
                              <Link
                                href={`/maintenance/work-orders/${wo.id}/print`}
                                className="flex items-center justify-center rounded-md border border-[#E5E7EB] p-2 hover:bg-gray-50"
                                title="Print job card"
                              >
                                <Printer className="h-4 w-4" aria-hidden="true" />
                              </Link>
                            )}
                          </div>
                        </td>
                      </QuickViewRow>
                    );
                  })
                ) : (
                  <tr>
                    <td colSpan={10} className="px-4 py-10">
                      {/* Tab-specific empty state when a status tab alone yields
                          nothing (Task 9); falls back to the generic filters
                          message once search/date/other filters are also involved. */}
                      {!hasNonTabFilters && activeTab && TAB_EMPTY_STATE[activeTab.status] ? (
                        <EmptyState
                          title={TAB_EMPTY_STATE[activeTab.status].title}
                          message={TAB_EMPTY_STATE[activeTab.status].message}
                        />
                      ) : (
                        <EmptyState
                          title={activeTab ? "No Job Cards found for this status." : "No Job Cards found."}
                          message="Clear the filters or adjust your search to see job cards. You can also create a new job card."
                          action={
                            <div className="flex gap-3">
                              <Link href="/maintenance/work-orders">
                                <Button variant="secondary">Clear filters</Button>
                              </Link>
                              <Link
                                href={buildHref({ ...sp, new_job_card: "1" })}
                                className="inline-flex items-center gap-1.5 rounded-md bg-[#ED1C24] px-3 py-2 text-sm font-bold text-white hover:bg-[#c8181e]"
                              >
                                <Plus className="h-4 w-4" aria-hidden="true" />
                                New Job Card
                              </Link>
                            </div>
                          }
                        />
                      )}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* ── Pagination ────────────────────────────────────────────────────── */}
        <div className="flex items-center justify-between rounded-md border border-[#E5E7EB] bg-white p-3 text-sm font-semibold text-[#4B5563]">
          <span>
            Page {page} of {totalPages} &nbsp;·&nbsp; {count.toLocaleString()} job cards
          </span>
          <div className="flex gap-2">
            {page > 1 && (
              <Link href={pageHref(sp, page - 1)} className="rounded-md border border-[#E5E7EB] px-3 py-2 text-[#111827] hover:bg-gray-50">
                Previous
              </Link>
            )}
            {page < totalPages && (
              <Link href={pageHref(sp, page + 1)} className="rounded-md border border-[#E5E7EB] px-3 py-2 text-[#111827] hover:bg-gray-50">
                Next
              </Link>
            )}
          </div>
        </div>

      </div>
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Section components
// ─────────────────────────────────────────────────────────────────────────────

function FilterSection({ sp }: { sp: SP }) {
  return (
    <form method="GET" action="/maintenance/work-orders" className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm">
      {/* The date range filters work_orders.date_of_order (the Job Card's
          Date of Order, a date-only column, both ends inclusive) — unchanged;
          the labels and helper text only make that visible. */}
      <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_170px_170px_auto]">
        <input
          name="search"
          defaultValue={sp.search ?? ""}
          placeholder="Search job card, asset, vehicle plate, requester, material…"
          aria-label="Search Job Cards"
          className="focus-ring w-full rounded-md border border-[#E5E7EB] px-3 py-2 text-sm"
        />

        <label className="flex flex-col gap-1">
          <span className="text-xs font-bold text-[#1F2937]">From Date</span>
          <input
            name="date_from"
            type="date"
            defaultValue={sp.date_from ?? ""}
            aria-describedby="job-card-date-filter-help"
            className="focus-ring rounded-md border border-[#E5E7EB] px-3 py-2 text-sm text-[#4B5563]"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-xs font-bold text-[#1F2937]">To Date</span>
          <input
            name="date_to"
            type="date"
            defaultValue={sp.date_to ?? ""}
            aria-describedby="job-card-date-filter-help"
            className="focus-ring rounded-md border border-[#E5E7EB] px-3 py-2 text-sm text-[#4B5563]"
          />
        </label>

        <div className="flex gap-2">
          <Button type="submit" variant="secondary" className="flex-1">Apply</Button>
          <Link href="/maintenance/work-orders" className="inline-flex min-h-10 items-center justify-center rounded-md border border-[#E5E7EB] px-3 text-sm font-semibold text-[#4B5563] hover:bg-gray-50">
            Reset
          </Link>
        </div>
      </div>
      <p id="job-card-date-filter-help" className="mt-2 text-xs text-[#6B7280]">
        Filter by Job Card Date of Order (the date under each Job Card number). From and To dates are both included.
      </p>
    </form>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Primitive components
// ─────────────────────────────────────────────────────────────────────────────

function KpiCard({
  title, value, href, tone, icon: Icon, detail, urgent,
}: {
  title: string;
  value: number;
  href: string;
  tone: "green" | "amber" | "red" | "blue" | "gray";
  icon: LucideIcon;
  detail: string;
  urgent?: boolean;
}) {
  const iconBg = {
    green: "bg-[#16A34A]",
    amber: "bg-[#F59E0B]",
    red:   "bg-[#ED1C24]",
    blue:  "bg-[#2563EB]",
    gray:  "bg-[#111827]",
  }[tone];

  return (
    <Link
      href={href}
      className={`rounded-md border bg-white p-4 shadow-sm transition hover:border-[#ED1C24] hover:shadow-md ${urgent && value > 0 ? "border-amber-300" : "border-[#E5E7EB]"}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className={`rounded-md p-2 text-white ${iconBg}`}>
          <Icon className="h-4 w-4" aria-hidden="true" />
        </div>
        <span className={`text-2xl font-black ${urgent && value > 0 ? "text-[#ED1C24]" : "text-[#111827]"}`}>
          {value.toLocaleString("en-US")}
        </span>
      </div>
      <p className="mt-3 text-xs font-black uppercase text-[#4B5563]">{title}</p>
      <p className="mt-0.5 text-xs leading-5 text-[#4B5563]">{detail}</p>
    </Link>
  );
}

// Job Cards Summary Card Size Polish Unit 10G.17 — a page-scoped sibling of
// KpiCard (which stays untouched above; it's also reused by the Executive/
// CEO section further down this file, out of scope for this unit) used only
// by the 5 Job Cards status cards. Same tone map, same href/click behavior,
// same value — this is a sizing/hierarchy pass only. Icon and count both
// grew (h-4 w-4 → h-5 w-5 icon, text-2xl → text-3xl count), the label
// darkened + moved off the muted gray it shared with the subtitle so it
// reads as its own tier ("Make the label readable"), and the subtitle
// stayed small/muted underneath it ("keep subtitle smaller"). `min-h-[104px]`
// plus `flex flex-col justify-between` gives every card the same floor
// height (mid-point of the requested ~90–110px band) regardless of how long
// a given subtitle is, so the row stays visually level.
function JobCardsSummaryCard({
  title, value, href, tone, icon: Icon, detail, urgent,
}: {
  title: string;
  value: number;
  href: string;
  tone: "green" | "amber" | "red" | "blue" | "gray";
  icon: LucideIcon;
  detail: string;
  urgent?: boolean;
}) {
  const iconBg = {
    green: "bg-[#16A34A]",
    amber: "bg-[#F59E0B]",
    red:   "bg-[#ED1C24]",
    blue:  "bg-[#2563EB]",
    gray:  "bg-[#111827]",
  }[tone];

  return (
    <Link
      href={href}
      className={`flex min-h-[104px] flex-col justify-between rounded-md border bg-white p-4 shadow-sm transition hover:border-[#ED1C24] hover:shadow-md ${urgent && value > 0 ? "border-amber-300" : "border-[#E5E7EB]"}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className={`rounded-md p-2.5 text-white ${iconBg}`}>
          <Icon className="h-5 w-5" aria-hidden="true" />
        </div>
        <span className={`text-3xl font-black leading-none ${urgent && value > 0 ? "text-[#ED1C24]" : "text-[#111827]"}`}>
          {value.toLocaleString("en-US")}
        </span>
      </div>
      <div className="mt-3">
        <p className="text-xs font-black uppercase tracking-wide text-[#111827]">{title}</p>
        <p className="mt-0.5 text-xs leading-5 text-[#6B7280]">{detail}</p>
      </div>
    </Link>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// CEO sub-components
// ─────────────────────────────────────────────────────────────────────────────

type CeoWO = {
  id: string;
  work_order_number: string | null;
  date_of_order: Date | null;
  created_at: Date;
  ordered_by: string | null;
  maintenance_type: string;
  priority: string;
  status: string;
  job_location: string | null;
  // Total Job Card Cost (print's Final Job Card Cost); null without cost permission.
  totalJobCardCost: number | null;
  assets: { asset_code: string; asset_name: string; plate_number: string | null } | null;
  departments: { name: string } | null;
  purchase_requests: { id: string; status: string; estimated_total: Prisma.Decimal | null }[];
};

function getCeoReason(wo: CeoWO, overdueThreshold: Date): string {
  if (wo.purchase_requests.some((pr) => pr.status === "Pending CEO Approval"))
    return "Waiting CEO approval";
  if (wo.status === "Waiting for Purchase") return "Blocked by purchase";
  if (wo.status === "Waiting for Parts")    return "Blocked by materials";
  const age = ageInDays(wo.created_at);
  if (!TERMINAL_STATUSES.includes(wo.status) && wo.created_at < overdueThreshold)
    return `Overdue ${age} days`;
  if (wo.priority === "Urgent" || wo.priority === "High") return "High-risk open work";
  return "Executive visibility";
}

function CeoTabBar({
  ceoTab, sp, decisionsCount, highRiskCount, blockedCount, overdueCount, totalCount,
}: {
  ceoTab: string;
  sp: SP;
  decisionsCount: number;
  highRiskCount: number;
  blockedCount: number;
  overdueCount: number;
  totalCount: number;
}) {
  const tabs = [
    { label: "All Executive Items",  tab: "",           count: totalCount },
    { label: "Needs CEO Decision",   tab: "decisions",  count: decisionsCount },
    { label: "High Risk",            tab: "high_risk",  count: highRiskCount },
    { label: "Blocked",              tab: "blocked",    count: blockedCount },
    { label: "Overdue",              tab: "overdue",    count: overdueCount },
  ];
  return (
    <div className="overflow-x-auto rounded-t-md border border-[#E5E7EB] bg-white shadow-sm">
      <div className="flex min-w-max">
        {tabs.map((t) => {
          const isActive = ceoTab === t.tab;
          const href = buildHref({ ...sp, ceo_tab: t.tab, page: "" });
          return (
            <Link
              key={t.tab || "all"}
              href={href}
              className={`flex items-center gap-1.5 whitespace-nowrap px-3 py-2.5 text-xs font-bold transition ${
                isActive
                  ? "border-b-2 border-[#ED1C24] text-[#ED1C24]"
                  : "border-b-2 border-transparent text-[#4B5563] hover:text-[#111827]"
              }`}
            >
              {t.label}
              {t.count > 0 && (
                <span className={`rounded-full px-1.5 py-0.5 text-xs ${isActive ? "bg-[#ED1C24] text-white" : "bg-gray-100 text-[#4B5563]"}`}>
                  {t.count}
                </span>
              )}
            </Link>
          );
        })}
      </div>
    </div>
  );
}

function CeoFilterSection({
  sp, departments, canSeeCosts,
}: {
  sp: SP;
  departments: { id: string; name: string }[];
  canSeeCosts: boolean;
}) {
  return (
    <form method="GET" action="/maintenance/work-orders" className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm">
      {sp.ceo_tab && <input type="hidden" name="ceo_tab" value={sp.ceo_tab} />}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {/* Search */}
        <div className="sm:col-span-2">
          <input
            name="search"
            defaultValue={sp.search ?? ""}
            placeholder="Work order no., asset, requester…"
            className="focus-ring w-full rounded-md border border-[#E5E7EB] px-3 py-2 text-sm"
          />
        </div>

        {/* Department */}
        <select name="dept" defaultValue={sp.dept ?? ""} className="focus-ring rounded-md border border-[#E5E7EB] px-3 py-2 text-sm">
          <option value="">All departments</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>

        {/* Executive Stage */}
        <select name="ceo_tab" defaultValue={sp.ceo_tab ?? ""} className="focus-ring rounded-md border border-[#E5E7EB] px-3 py-2 text-sm">
          <option value="">All executive items</option>
          <option value="decisions">Needs CEO Decision</option>
          <option value="high_risk">High Risk</option>
          <option value="blocked">Blocked Operations</option>
          <option value="overdue">Overdue</option>
          {canSeeCosts && <option value="high_cost">High Cost</option>}
        </select>

        {/* Date range */}
        <input name="date_from" type="date" defaultValue={sp.date_from ?? ""} className="focus-ring rounded-md border border-[#E5E7EB] px-3 py-2 text-sm text-[#4B5563]" title="Date from" />
        <input name="date_to"   type="date" defaultValue={sp.date_to   ?? ""} className="focus-ring rounded-md border border-[#E5E7EB] px-3 py-2 text-sm text-[#4B5563]" title="Date to" />

        {/* Cost min — only if cost visibility */}
        {canSeeCosts && (
          <input
            name="cost_min"
            type="number"
            min={0}
            step={50}
            defaultValue={sp.cost_min ?? ""}
            placeholder="Min cost (KWD)"
            className="focus-ring rounded-md border border-[#E5E7EB] px-3 py-2 text-sm"
          />
        )}

        <div className="flex gap-2">
          <Button type="submit" variant="secondary" className="flex-1">Apply</Button>
          <Link href="/maintenance/work-orders" className="inline-flex min-h-10 items-center justify-center rounded-md border border-[#E5E7EB] px-3 text-sm font-semibold text-[#4B5563] hover:bg-gray-50">
            Reset
          </Link>
        </div>
      </div>
    </form>
  );
}

function CeoWorkOrderTable({
  workOrders, canSeeCosts, overdueThreshold,
}: {
  workOrders: CeoWO[];
  canSeeCosts: boolean;
  overdueThreshold: Date;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[1080px] text-left text-sm">
        <thead className="bg-gray-50 text-xs font-black uppercase text-[#4B5563]">
          <tr>
            <th className="px-4 py-3">Reference No.</th>
            <th className="px-4 py-3">Department</th>
            <th className="px-4 py-3">Asset / Vehicle</th>
            <th className="px-4 py-3">Reason / Description</th>
            <th className="px-4 py-3">Why CEO Sees This</th>
            <th className="px-4 py-3">Current Stage</th>
            <th className="px-4 py-3">Age</th>
            {canSeeCosts && <th className="px-4 py-3">Cost</th>}
            <th className="px-4 py-3 text-right">Action</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[#E5E7EB]">
          {workOrders.map((wo) => {
            const isTerminal   = TERMINAL_STATUSES.includes(wo.status);
            const age          = ageInDays(wo.created_at);
            const isOverdue    = !isTerminal && wo.created_at < overdueThreshold;
            const reason       = getCeoReason(wo, overdueThreshold);
            const hasCeoApproval = wo.purchase_requests.some((pr) => pr.status === "Pending CEO Approval");
            const costNum      = canSeeCosts ? wo.totalJobCardCost ?? 0 : 0;

            return (
              <tr key={wo.id} className="transition hover:bg-gray-50">
                {/* Reference */}
                <td className="px-4 py-3.5">
                  <Link
                    href={`/maintenance/work-orders/${wo.id}`}
                    className="block font-bold text-[#111827] hover:text-[#ED1C24]"
                  >
                    {wo.work_order_number ?? "Unnumbered"}
                  </Link>
                  <p className="text-xs text-[#9CA3AF]">{formatDate(wo.date_of_order)}</p>
                </td>

                {/* Department */}
                <td className="px-4 py-3.5">
                  <span className="text-[#4B5563]">{wo.departments?.name ?? "—"}</span>
                </td>

                {/* Asset */}
                <td className="px-4 py-3.5">
                  {wo.assets ? (
                    <div>
                      <p className="font-semibold text-[#111827]">{wo.assets.asset_name}</p>
                      <p className="text-xs text-[#4B5563]">
                        {wo.assets.asset_code}
                        {wo.assets.plate_number ? ` · ${wo.assets.plate_number}` : ""}
                      </p>
                    </div>
                  ) : (
                    <span className="text-[#9CA3AF]">No asset</span>
                  )}
                </td>

                {/* Reason / Description */}
                <td className="max-w-[200px] px-4 py-3.5">
                  <p className="truncate text-[#111827]">{wo.maintenance_type}</p>
                  <p className="truncate text-xs text-[#4B5563]">{wo.job_location ?? "—"}</p>
                </td>

                {/* Why CEO sees this */}
                <td className="px-4 py-3.5">
                  <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-bold ${
                    hasCeoApproval      ? "bg-red-100 text-[#DC2626]"
                    : reason.startsWith("Blocked")  ? "bg-amber-100 text-amber-800"
                    : reason.startsWith("Overdue")  ? "bg-red-100 text-[#DC2626]"
                    : reason.startsWith("Urgent")   ? "bg-red-100 text-[#DC2626]"
                    : reason.startsWith("High")     ? "bg-amber-100 text-amber-800"
                    : "bg-gray-100 text-[#4B5563]"
                  }`}>
                    {reason}
                  </span>
                </td>

                {/* Stage */}
                <td className="px-4 py-3.5">
                  <StatusBadge label={wo.status} tone={statusTone(wo.status)} />
                </td>

                {/* Age */}
                <td className="px-4 py-3.5">
                  <span className={`text-xs font-semibold ${isOverdue ? "text-[#DC2626]" : "text-[#4B5563]"}`}>
                    {age === 0 ? "Today" : age === 1 ? "1 day" : `${age} days`}
                  </span>
                  {isOverdue && <p className="text-xs text-[#DC2626]">Overdue</p>}
                </td>

                {/* Cost */}
                {canSeeCosts && (
                  <td className="px-4 py-3.5">
                    {costNum > 0 ? (
                      <span className="text-xs font-semibold text-[#111827]">
                        {costNum.toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 })} KWD
                      </span>
                    ) : (
                      <span className="text-xs text-[#9CA3AF]">—</span>
                    )}
                  </td>
                )}

                {/* Action */}
                <td className="whitespace-nowrap px-4 py-3.5 text-right">
                  {hasCeoApproval ? (
                    <Link
                      href="/ceo/approvals"
                      className="inline-block rounded-md bg-[#ED1C24] px-3 py-2 text-xs font-bold text-white hover:bg-[#c8181e]"
                    >
                      Approve / Reject
                    </Link>
                  ) : (
                    <Link
                      href={`/maintenance/work-orders/${wo.id}`}
                      className="inline-block rounded-md border border-[#E5E7EB] px-3 py-2 text-xs font-bold text-[#111827] hover:bg-gray-50"
                    >
                      Review
                    </Link>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}


