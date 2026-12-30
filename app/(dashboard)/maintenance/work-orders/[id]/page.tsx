import { AttachmentDecision } from "@/components/files/upload-recovery";
import { JobCardTabs } from "@/components/work-orders/job-card-tabs";
import { JOB_CARD_ATTACHMENT_CATEGORIES } from "@/lib/files/attachment-constants";
import { RecordUpload } from "@/components/files/record-upload";
import Link from "next/link";
import type { ReactNode } from "react";
import type { Prisma } from "@prisma/client";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ClipboardList,
  History,
  PackageSearch,
  Paperclip,
  Printer,
  Users,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { addWorkOrderMaterialAction } from "@/app/actions/maintenance";
import { respondToClarificationAction } from "@/app/actions/workflow";
import { deleteWorkOrderAttachmentAction } from "@/app/actions/files";
import { BackLink } from "@/components/ui/back-link";
import { PageBackButton } from "@/components/layout/page-back-button";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { LargeFormModal } from "@/components/ui/large-form-modal";
import { PageBreadcrumb } from "@/components/ui/page-breadcrumb";
import { PageHeader } from "@/components/ui/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { WorkflowActions } from "@/components/work-orders/workflow-actions";
import { ReviewApproveClosureButton } from "@/components/work-orders/review-approve-closure-button";
import { CorrectionRequestSentModal } from "@/components/work-orders/correction-request-sent-modal";
import { JobCardClosedModal } from "@/components/work-orders/job-card-closed-modal";
import { JobCardSubmittedModal } from "@/components/work-orders/job-card-submitted-modal";
import { requirePermission } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { getPendingClarificationForWorkOrder } from "@/lib/backend/workflows/queries";
import { createSignedFileUrl } from "@/lib/files/signed-url";
import { canEnterMaterialRequestPrice, canViewCosts as canViewCostsForContext, hasPermission } from "@/lib/security/permissions";
import { getJobCardCostSummary } from "@/lib/work-orders/job-card-cost-summary";
import { getKnownUnitCosts } from "@/lib/backend/material-prices/known-costs";
import { knownCostLabel } from "@/lib/store/known-cost";
import { formatUnitCost } from "@/lib/store/unit-cost-correction";
import { ESTIMATE_NOT_ENTERED, MATERIAL_PRICE_STATUS_LABEL, materialLineTotal, MISSING_MATERIAL_COST_WARNING } from "@/lib/work-orders/material-cost-rules";
import { canViewEntityFile } from "@/lib/security/file-access";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";
import { getMaterialFulfillmentForWorkOrder, anyMaterialsIncomplete, summarizeMaterialAvailability } from "@/lib/work-orders/material-fulfillment";
import { withoutLaborCosts } from "@/lib/work-orders/hide-labor-costs";
import { REQUEST_FOR_JOB_LABEL, stockNeedText } from "@/lib/work-orders/stock-need";
import { isManualEntry } from "@/lib/work-orders/manual-requirements";
import { buildBalanceKey, canManageOfflineInventory } from "@/lib/store/offline-inventory-data";
import { getWorkOrderLaborSummary } from "@/lib/work-orders/work-session-totals";
import { deriveEstimatedTotalHours, historicalEstimateNote } from "@/lib/work-orders/estimated-hours";
import { checkClosureRequirements, checkWorkersReadyForClosure, countedWorkers, workerClosureInput } from "@/lib/work-orders/closure-readiness";
import { getClosureRequirementFactsFor } from "@/lib/work-orders/closure-requirements-data";
import { canConfirmClosureRequirements } from "@/lib/backend/work-orders/closure-requirements";
import { NotRequiredButton, NotRequiredNote } from "@/components/work-orders/requirement-not-required";
import { WorkTimeTracking } from "@/components/work-orders/work-time-tracking";
import { JobCardDatesSection } from "@/components/work-orders/job-card-dates-section";
import { RequestDeletionButton } from "@/components/work-orders/request-deletion-button";
import { DeletionRequestPanel } from "@/components/work-orders/deletion-request-panel";
import { EditAssignmentForm } from "@/components/work-orders/edit-assignment-form";
import { assignmentGates, EDIT_ASSIGNMENT_SUBTITLE } from "@/lib/work-orders/assignment-edit";
import { getEditAssignmentData } from "@/lib/work-orders/assignment-edit-data";
import { getJobCardTiming } from "@/lib/work-orders/job-card-dates-data";
import { suggestedWorkCompleted, workCompletedHelp } from "@/lib/work-orders/job-card-timing";
import { getActiveRequestFacts, getOpenClosureReturn, getReturnBlockedReason } from "@/lib/backend/parts-requests/correction-state";
import { openRequestMessage, openRequestStep } from "@/lib/parts-requests/request-correction";
import { canReceiveIssueMaterials } from "@/lib/parts-requests/visibility";
import { correctionPanelVisible, JobCardCorrectionPanel } from "@/components/work-orders/job-card-correction-panel";
import { ProcessMaterialsButton } from "@/components/work-orders/process-materials-button";
import { formatJobCardDate, isJobCardEditable, readJobCardEditChanges, toIsoDateOnly } from "@/lib/work-orders/job-card-edit";
import { jobCardMaterialsHref } from "@/lib/work-orders/daily-activity-return";
import {
  canRequestJobCardDeletion,
  canReviewJobCardDeletion,
  getJobCardDeletionStatus,
} from "@/lib/backend/work-orders/job-card-deletion";
import {
  canRequestTimeCorrection,
  canReviewTimeCorrection,
  getTimeCorrectionsForWorkOrder,
} from "@/lib/backend/work-orders/work-time-corrections";
import { getWorkTimeFingerprint } from "@/lib/backend/work-orders/manager-work-hours";
import { formatDurationMinutes, formatKuwaitDateTime } from "@/lib/format/kuwait-time";
import { JobCardTabHashRedirect } from "@/components/work-orders/job-card-tab-hash-redirect";
import {
  displaySimplifiedStatus,
  simplifiedStatusTone,
  NEEDS_UPDATE_LABEL,
  NEEDS_UPDATE_TONE,
} from "@/lib/work-orders/simplified-status";
import { displayPartsRequestStatus, partsRequestStatusTone } from "@/lib/display/parts-request-labels";
import { AutoRefresh } from "@/components/auto-refresh";
import { RealtimeRefresh } from "@/components/realtime/realtime-refresh";
import { ON_TEAM_ASSIGNMENT_STATUSES } from "@/lib/backend/workers/constants";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Must match the AppError message thrown by assertNoActiveDuplicateMaterialsRequest
// (lib/backend/parts-requests/repository.ts) exactly — used to detect this
// specific failure so the banner can link straight to the blocking request
// (Maintenance Workflow Redesign Unit 8 Task 6).
const DUPLICATE_MATERIALS_REQUEST_ERROR =
  "This Job Card already has an active Materials Request. Please update the existing request instead.";
const ACTIVE_MATERIALS_REQUEST_STATUSES = ["Requested", "Approved", "Waiting Stock", "Partially Issued"];

// ── Simplified 5-stage display tracker ────────────────────────────────────────

// Approval Workflow Unit 4 — Closure Approval Only: the stepper mirrors the
// current plain user-facing statuses (Draft/Active/Closure Requested/
// Closed). No Manager approval before starting a Job Card any more, so
// "Submitted"/"Approved" are no longer their own stages — "Submitted" only
// still appears via displaySimplifiedStatus() for a legacy pre-existing
// "Under Review" row, in which case it's shown collapsed onto the "Active"
// step here (that legacy status sits between Draft and Active either way). A
// pending correction is not a stage swap ("Correction Requested" retired as
// a primary value); it's shown as a small "Needs Update" chip next to
// whatever the current stage already is, since a correction is a loop back
// onto that same stage, not further progress.
const DISPLAY_STAGES = ["Draft", "Active", "Closure Requested", "Closed"] as const;

// Job Card Detail Simplification Unit 8C: matches ACTIVE_BUCKET_STATUSES in
// components/work-orders/workflow-actions.tsx exactly — kept in sync
// manually (same convention as that file's own duplicated constants), used
// here only to decide when the Next Action panel's 7-case ladder applies.
const ACTIVE_BUCKET_STATUSES = ["Approved", "Waiting Materials", "Partially Issued", "Materials Issued", "Assigned", "In Progress"];

// Job Card Detail Tab-Based Layout Redesign Unit 10F, Task 2. Same pattern
// as the Asset Details page's own TABS array (app/(dashboard)/assets/[id]/
// page.tsx) — id/label pairs, ?tab= query param, "overview" default.
const TABS = [
  { id: "overview", label: "Overview" },
  { id: "assignment", label: "Assignment & Work Time" },
  { id: "materials", label: "Materials" },
  { id: "attachments", label: "Attachments" },
  { id: "closure", label: "Closure" },
  { id: "history", label: "History" },
] as const;

type TabId = (typeof TABS)[number]["id"];

function statusToStageIndex(status: string): number {
  const simplified = displaySimplifiedStatus(status);
  switch (simplified) {
    case "Draft":
      return 0;
    case "Submitted": // legacy only
    case "Active":
      return 1;
    case "Closure Requested":
      return 2;
    case "Closed":
      return 3;
  }
}

// ── DB include ────────────────────────────────────────────────────────────────

// Performance Optimization Unit 3, Task 4: this include previously had no
// `take` on any nested list, meaning a long-lived Job Card's entire history
// (every status change, every technician note, every attachment, every labor/
// material line) loaded in full on every view and every 20s AutoRefresh tick.
// `parts_requests`/`purchase_requests` and their nested chains are left
// unbounded on purpose — real business logic downstream (activeMaterialsRequest,
// hasIssuedMaterialsRequest, the "View/Request Materials" button) scans the
// FULL set to find a specific record, so truncating them could silently pick
// the wrong "active" request; they're also naturally small in practice (a Job
// Card rarely has more than a handful). The append-only history/activity-log
// relations below get a generous take limit instead — large enough that no
// real Job Card today is anywhere close to it (see context/progress-tracker.md's
// baseline: 20 seeded work orders total), so this changes nothing observable
// today, but caps worst-case growth for a long-lived Job Card years from now.
// If a genuine need for "see everything, not just recent" ever arises for one
// of these, that should be its own paginated section/action, not a bigger
// default load here.
const RECENT_HISTORY_TAKE = 200;

const workOrderControlInclude = {
  assets: true,
  departments: true,
  profiles: true,
  approvals: { orderBy: { decided_at: "desc" }, take: RECENT_HISTORY_TAKE },
  inventory_movements: { include: { parts: true, parts_requests: true, purchase_requests: true }, orderBy: { created_at: "desc" }, take: RECENT_HISTORY_TAKE },
  parts_requests: {
    include: {
      parts_request_items: { include: { parts: true } },
      purchase_requests: {
        include: {
          purchase_request_items: { include: { parts: true } },
          profiles_purchase_requests_finance_approved_byToprofiles: true,
          profiles_purchase_requests_ceo_approved_byToprofiles: true
        },
        orderBy: { created_at: "desc" }
      },
      profiles_parts_requests_requested_byToprofiles: true,
      profiles_parts_requests_prepared_byToprofiles: true,
      profiles_parts_requests_approved_byToprofiles: true
    },
    orderBy: { created_at: "desc" }
  },
  purchase_requests: {
    include: {
      purchase_request_items: { include: { parts: true } },
      profiles_purchase_requests_finance_approved_byToprofiles: true,
      profiles_purchase_requests_ceo_approved_byToprofiles: true
    },
    orderBy: { created_at: "desc" }
  },
  work_order_assignments: { include: { profiles: true }, orderBy: { assigned_at: "asc" } },
  // Work Assignment and Worker Profiles Foundation Unit 7: the new Internal
  // Team labor roster — separate from work_order_assignments above (see
  // lib/backend/work-orders/worker-roster.ts). "active" and "finished" rows
  // (Finish Work marks an assignment finished — the worker is still on this
  // Job Card's team); "removed" history rows stay in the DB but are not
  // displayed here. The roster edit form below still gets active rows only.
  work_order_worker_assignments: {
    where: { status: { in: ON_TEAM_ASSIGNMENT_STATUSES } },
    include: { worker_profiles: true, profiles: true },
    orderBy: [{ worker_role: "asc" }, { assigned_at: "asc" }]
  },
  work_order_attachments: { orderBy: { created_at: "desc" }, take: RECENT_HISTORY_TAKE },
  work_order_labor: { include: { profiles: true }, orderBy: { created_at: "desc" }, take: RECENT_HISTORY_TAKE },
  work_order_materials: { include: { parts: true }, orderBy: { created_at: "desc" }, take: RECENT_HISTORY_TAKE },
  work_order_required_parts: { orderBy: { created_at: "asc" } },
  // Fetched newest-first (with the cap) so a truncation keeps the most recent
  // entries, not the oldest — buildTimeline() below re-sorts everything by
  // timestamp for display anyway, so the fetch order itself is otherwise moot.
  work_order_status_history: { orderBy: { changed_at: "desc" }, take: RECENT_HISTORY_TAKE },
  work_order_technician_notes: { include: { profiles: true }, orderBy: { created_at: "desc" }, take: RECENT_HISTORY_TAKE }
} satisfies Prisma.work_ordersInclude;

type WorkOrderControl = Prisma.work_ordersGetPayload<{ include: typeof workOrderControlInclude }>;

type BadgeTone = "green" | "amber" | "red" | "blue" | "gray";

type TimelineItem = {
  id: string;
  at: Date | string | null;
  title: string;
  detail: string;
  actor?: string | null;
  tone: BadgeTone;
  label: string;
};

// ── Page ──────────────────────────────────────────────────────────────────────

export default async function WorkOrderDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    error?: string;
    success?: string;
    warning?: string;
    kind?: string;
    editAssignment?: string;
    recordMaterial?: string;
    tab?: string;
  }>;
}) {
  const context = await requirePermission("work_orders.view");
  const [{ id }, resolvedSearch] = await Promise.all([params, searchParams]);
  const errorMessage = resolvedSearch.error;
  const warningMessage = resolvedSearch.warning;
  const successMessage = resolvedSearch.success;
  const successKind = resolvedSearch.kind === "materials" ? "materials" : "correction";
  // Job Card Detail Tab-Based Layout Redesign Unit 10F, Task 2: defaults to
  // "overview" for a missing/unrecognized value, same convention as the
  // Asset Details page's own activeTab.
  const activeTab: TabId = TABS.some((t) => t.id === resolvedSearch.tab) ? (resolvedSearch.tab as TabId) : "overview";
  // Job Card Detail Simplification Unit 8C: the Edit Assignment and Record
  // Material Used forms (previously always-visible inline forms) now open as
  // modals via these query params, following the same pattern already used
  // by the Materials Requests page's "New Materials Request" modal.
  const showEditAssignment = resolvedSearch.editAssignment === "1";
  const showRecordMaterial = resolvedSearch.recordMaterial === "1";
  const visibilityFilter = getWorkOrderVisibilityFilter(context);

  // Look up by id first (the normal case). If that doesn't resolve, fall
  // back to a job-number match — `id` is `@db.Uuid`, so only attempt the
  // id-based lookup when the param is actually UUID-shaped, otherwise Prisma
  // throws a validation error instead of returning null (Route Detail Fix
  // Unit 1 Task 5). Job numbers are stored with "/" (e.g. "REC/MD/MECH/JOB/0013")
  // but a URL path segment can't contain a literal "/", so the fallback also
  // accepts the dash-separated form (e.g. "REC-MD-MECH-JOB-0013").
  const isUuid = UUID_RE.test(id);
  let wo = isUuid
    ? await prisma.work_orders.findFirst({
        where: { AND: [{ id }, { deleted_at: null }, visibilityFilter] },
        include: workOrderControlInclude,
      })
    : null;
  if (!wo) {
    wo = await prisma.work_orders.findFirst({
      where: {
        AND: [
          { work_order_number: { equals: id.replace(/-/g, "/"), mode: "insensitive" } },
          { deleted_at: null },
          visibilityFilter,
        ],
      },
      include: workOrderControlInclude,
    });
  }

  if (!wo) {
    return (
      <>
        <PageHeader
          title="Job Card not found"
          breadcrumb={
            <PageBreadcrumb items={[{ label: "Job Cards", href: "/maintenance/work-orders" }, { label: "Job Card Details" }]} />
          }
        />
        <div className="p-4 lg:p-6">
          <EmptyState
            title="Job Card not found"
            message="This Job Card may have been deleted, moved, or you may not have permission to view it."
            action={<BackLink href="/maintenance/work-orders" label="Back to Job Cards" />}
          />
        </div>
      </>
    );
  }

  // Unit 7: linked Materials Request ids, needed to batch-fetch their audit
  // trail and any Offline Inventory movements tied to them (Task 4/5/8 —
  // single round-trip, no N+1 per request/movement).
  const linkedPartsRequestIds = wo.parts_requests.map((pr) => pr.id);

  // Unit 8 Task 6: when creation fails with the duplicate-active-request
  // error, link straight to the request that's blocking it. wo.parts_requests
  // is already loaded above (no extra query needed).
  const activeMaterialsRequest =
    wo.parts_requests.find((pr) => ACTIVE_MATERIALS_REQUEST_STATUSES.includes(pr.status)) ?? null;

  // Store Send Materials Approval Gate Unit Task 5: an active/open request
  // already exists -> View Materials, never a second "Request Materials"
  // button (the backend already blocks a duplicate active request; this
  // avoids the user hitting that error in the first place). Once a request
  // has fully Issued at least once, a fresh request is a deliberate "more
  // materials needed" case, so it's worded "Request Extra Materials" rather
  // than the first-time "Request Materials" (matches the wording already
  // used on the Technician's own job page).
  const hasIssuedMaterialsRequest = wo.parts_requests.some((pr) => pr.status === "Issued");
  const materialsButtonLabel = activeMaterialsRequest
    ? "View Materials"
    : hasIssuedMaterialsRequest
      ? "Request Extra Materials"
      : "Request Materials for This Job";
  const materialsButtonHref = activeMaterialsRequest
    ? `/store/parts-requests/${activeMaterialsRequest.id}`
    : `/store/parts-requests/new?repair_order_id=${wo.id}`;

  // Correction workflow: the Manager's open return remarks and what the open
  // Materials Request needs next (lib/parts-requests/request-correction.ts).
  const [closureReturn, requestFacts] = await Promise.all([
    getOpenClosureReturn(prisma, wo.id, wo.status),
    activeMaterialsRequest ? getActiveRequestFacts(prisma, wo.id) : Promise.resolve(null),
  ]);

  // Worker-time fingerprint for Approve Closure / Close Job Card — read BEFORE
  // the hours below, so a change in between makes it stale (closure refused)
  // rather than approving hours this page never showed.
  const timeFingerprint = await getWorkTimeFingerprint(prisma, wo.id);
  const [auditLogs, partsRequestAuditLogs, offlineMovements, pendingClarification, materialFulfillment, laborSummary] = await Promise.all([
    prisma.audit_logs.findMany({
      where: { entity_type: "work_order", entity_id: wo.id },
      orderBy: { created_at: "desc" },
      take: 30,
    }),
    linkedPartsRequestIds.length
      ? prisma.audit_logs.findMany({
          where: { entity_type: "parts_request", entity_id: { in: linkedPartsRequestIds } },
          orderBy: { created_at: "desc" },
          take: 50,
        })
      : Promise.resolve([]),
    // OPENING_STOCK is never linked to a specific Job Card (related_work_order_id
    // is always null for it), so excluding it here also naturally excludes it —
    // no separate "unrelated movement" filtering needed (Task 5).
    prisma.offline_inventory_movements.findMany({
      where: {
        deleted_at: null,
        movement_type: { not: "OPENING_STOCK" },
        OR: [
          { related_work_order_id: wo.id },
          ...(linkedPartsRequestIds.length ? [{ parts_request_id: { in: linkedPartsRequestIds } }] : [])
        ]
      },
      orderBy: { created_at: "desc" },
    }),
    getPendingClarificationForWorkOrder(wo.id),
    getMaterialFulfillmentForWorkOrder(prisma, wo.id),
    getWorkOrderLaborSummary(prisma, wo.id),
  ]);

  // Job Card Dates, Deletion Requests and Worker Time Corrections — all
  // read-only here; the actions re-check everything server-side.
  const canRequestDeletion = canRequestJobCardDeletion(context);
  const canReviewDeletion = canReviewJobCardDeletion(context);
  const [{ dates: jobCardDates, timing: jobCardTiming }, deletionStatus, timeCorrections, requirementFacts] = await Promise.all([
    getJobCardTiming(prisma, wo),
    canRequestDeletion || canReviewDeletion ? getJobCardDeletionStatus(context, wo.id) : Promise.resolve(null),
    getTimeCorrectionsForWorkOrder(prisma, wo.id, { userId: context.userId, canViewCosts: canViewCostsForContext(context) }),
    // Workers / materials present, or confirmed not required.
    getClosureRequirementFactsFor(prisma, wo.id),
  ]);
  const pendingTimeCorrections = timeCorrections.filter((c) => c.status === "Pending").length;
  // Total Estimated Worker Hours — one rule for every screen and the print.
  const estimatedTotal = deriveEstimatedTotalHours({
    savedHours: wo.estimated_labor_hours !== null ? Number(wo.estimated_labor_hours) : null,
    workerEstimates: laborSummary.workers.map((w) => w.estimated_hours),
    status: wo.status,
  });
  const jobCardAssetLabel = wo.assets ? `${wo.assets.asset_code} — ${wo.assets.asset_name}` : null;

  const actorIds = [
    wo.created_by,
    wo.updated_by,
    wo.assigned_supervisor_id,
    ...wo.approvals.map((item) => item.decided_by),
    ...wo.work_order_status_history.map((item) => item.changed_by),
    ...wo.work_order_assignments.map((item) => item.assigned_by),
    ...wo.work_order_attachments.map((item) => item.uploaded_by),
    ...wo.inventory_movements.map((item) => item.created_by),
    ...auditLogs.map((item) => item.actor_id),
    ...partsRequestAuditLogs.map((item) => item.actor_id),
    ...offlineMovements.map((item) => item.created_by),
    pendingClarification?.requested_by,
  ].filter((value): value is string => Boolean(value));

  const actors = actorIds.length
    ? await prisma.profiles.findMany({
        where: { id: { in: [...new Set(actorIds)] } },
        include: { roles: true, departments: true },
      })
    : [];
  const actorMap = new Map(actors.map((actor) => [actor.id, actor]));
  const actorName = (profileId?: string | null) =>
    profileId ? (actorMap.get(profileId)?.full_name ?? "System user") : "System";

  const latestRejection =
    wo.status === "Rejected" ? (wo.approvals.find((a) => a.status === "Rejected") ?? null) : null;

  // Job Card Detail Tab-Based Layout Redesign Unit 10F, Task 7: closed
  // date/closed by, for the calm "This Job Card is closed" Closure tab
  // state. wo.approvals is already sorted decided_at desc (see
  // workOrderControlInclude above), so .find() naturally returns the most
  // recent "Closed" approval — the exact same source (and same
  // most-recent-first resolution) Unit 10E's Closed Job Cards modal already
  // reads for this fact, just via the data this page already loaded instead
  // of a fresh query.
  const closedApproval = wo.status === "Closed" ? (wo.approvals.find((a) => a.status === "Closed") ?? null) : null;

  const canViewCosts = canViewCostsForContext(context);
  // Job Card material pricing: estimates are shown to those who may enter
  // them (Data Entry, Manager…); actual costs only to cost viewers, from the
  // same saved prices as Closure Review and the print (getJobCardCostSummary
  // returns null — no cost query — for anyone else).
  const canSeeEstimates = canEnterMaterialRequestPrice(context);
  const materialCostSummary =
    canViewCosts && wo.work_order_required_parts.length > 0 ? await getJobCardCostSummary(context, wo.id, materialFulfillment) : null;
  const manualCostById = new Map((materialCostSummary?.manualLines ?? []).map((m) => [m.id, m]));
  const kwd = (v: number) => `${v.toFixed(3)} KWD`;
  // A line without its own price follows the material's known cost until it is
  // issued. Not on a closed Job Card: its costs are fixed and only for cost viewers.
  const knownCosts =
    canSeeEstimates && wo.status !== "Closed"
      ? await getKnownUnitCosts(prisma, wo.work_order_required_parts.flatMap((r) => (r.estimated_unit_cost === null && r.inventory_material_key ? [r.inventory_material_key] : [])))
      : null;
  const materialCostNote = (rowId: string, unit: string, estimate: unknown, quantity: number, materialKey: string | null) => {
    const known = materialKey ? knownCosts?.get(materialKey) ?? null : null;
    const est = estimate !== null && estimate !== undefined ? Number(estimate) : null;
    const inventoryLine = materialCostSummary?.materialLineById.get(rowId);
    const manualLine = manualCostById.get(rowId);
    const actualUnit = inventoryLine ? inventoryLine.unitCost : manualLine ? manualLine.confirmedUnitCost : null;
    const actualTotal = inventoryLine ? inventoryLine.totalCost : manualLine ? manualLine.totalCost : null;
    const status = inventoryLine?.priceStatus ?? manualLine?.priceStatus ?? null;
    if (!canSeeEstimates && !materialCostSummary) return null;
    return (
      <div className="mt-0.5 space-y-0.5 text-[11px]">
        {canSeeEstimates ? (
          <p className="text-[#6B7280]">
            {est === null && known
              ? `${knownCostLabel(known)}: ${formatUnitCost(known.unitCost)} KWD / ${unit} · ${kwd(materialLineTotal(quantity, known.unitCost) ?? 0)}`
              : `Job Card price: ${est !== null ? `${formatUnitCost(est)} KWD / ${unit}` : ESTIMATE_NOT_ENTERED}`}
          </p>
        ) : null}
        {materialCostSummary && status && status !== "not_issued" ? (
          <p className={status === "missing" ? "font-semibold text-red-700" : "text-[#4B5563]"}>
            Actual: {actualUnit !== null && actualTotal !== null ? `${kwd(actualUnit)} / ${unit} · ${kwd(actualTotal)}` : "Price missing"}
            {status !== "missing" ? ` · ${MATERIAL_PRICE_STATUS_LABEL[status]}` : ""}
          </p>
        ) : null}
      </div>
    );
  };
  const canManage = hasPermission(context, "work_orders.manage");
  const canPrint = hasPermission(context, "work_orders.print");
  const isCreator = wo.created_by === context.userId;
  const hasPendingCorrection = pendingClarification !== null;
  const editAssignmentData = showEditAssignment ? await getEditAssignmentData(context, wo.id) : null;
  const canRespondToClarification =
    hasPendingCorrection &&
    (isCreator || canManage || context.role?.slug === "super_admin");
  const canCreatePartsRequest = hasPermission(context, "parts_requests.create");
  // No Workers / No Materials Required — same roles as Request Closure, only
  // while the Job Card is still open. The action re-checks everything.
  const canConfirmRequirements = canConfirmClosureRequirements(context) && wo.status !== "Closed" && wo.status !== "Closure Requested";
  // Required Materials Issue and Shortage Tracking Unit 6: "Issue" link on a
  // shortfall row jumps straight to Offline Inventory Control's own Issue
  // Material action (the only place stock is actually deducted) with both
  // the material and this Job Card pre-selected.
  const canIssueFromJobCard = canManageOfflineInventory(context) && !["Closed", "Cancelled", "Rejected"].includes(wo.status);
  const fulfillmentByRowId = new Map(materialFulfillment.map((f) => [f.id, f]));
  // Work Session Time Tracking and Labor Cost Calculation Unit 8: same
  // audience/gate as Unit 7's Internal Team roster (work_orders.assign,
  // blocked once Closed) for Start/Pause/Resume/Stop/Manual Entry; Manager-
  // only for editing/correcting/cancelling an existing session.
  const canManageWorkSessions =
    (hasPermission(context, "work_orders.assign") || context.role?.slug === "maintenance_manager" || context.role?.slug === "super_admin") &&
    wo.status !== "Closed";
  const isManagerRoleForSessions = context.role?.slug === "super_admin" || context.role?.slug === "maintenance_manager";
  // Job Card Detail Simplification Unit 8C: page-level mirror of
  // WorkflowActions' own canAssign/canManageRoster gates (kept in sync
  // manually, same convention as isManagerRoleForSessions above) — used only
  // to decide whether the read-only Assignment section's "Edit Assignment"
  // button is worth showing. The actual authorization for the forms
  // themselves still lives entirely inside WorkflowActions section="assignment".
  const assignment = assignmentGates(context, wo.status, { hasPendingCorrection, hasActiveMaterialsRequest: activeMaterialsRequest !== null });
  const canEditAssignmentNow = assignment.canAssign || assignment.canManageRoster;
  const canUploadFiles = hasPermission(context, "files.upload") && (hasPermission(context, "work_orders.manage") ||
    (hasPermission(context, "technician.jobs.update") && ["Assigned", "In Progress"].includes(wo.status) &&
      wo.work_order_assignments.some(assignment => assignment.technician_id === context.userId)));
  const canDeleteFiles =
    context.role?.slug === "super_admin" ||
    (hasPermission(context, "files.upload") &&
      (hasPermission(context, "work_orders.manage") || hasPermission(context, "technician.jobs.update")));

  const canViewFiles = await canViewEntityFile(context, "work-order-files", wo.id);
  const signedAttachments = await Promise.all(
    wo.work_order_attachments.map(async (attachment) => ({
      id: attachment.id,
      label: attachment.attachment_type,
      fileName: attachment.file_name,
      contentType: attachment.content_type ?? "",
      fileSize: attachment.file_size ?? 0,
      signedUrl: canViewFiles
        ? await createSignedFileUrl("work-order-files", attachment.file_path)
        : null,
      uploadedByName: actorName(attachment.uploaded_by),
      createdAt: attachment.created_at.toISOString(),
    }))
  );

  const timeline = buildTimeline(wo, auditLogs, partsRequestAuditLogs, offlineMovements, actorName);
  // Unit 7: System Audit (manager-only, technical) now also includes the
  // linked Materials Requests' raw audit trail, not just the Job Card's own —
  // merged and re-sorted since they were fetched as two separate queries.
  const systemAuditLogs = [...auditLogs, ...partsRequestAuditLogs].sort(
    (a, b) => b.created_at.getTime() - a.created_at.getTime()
  );
  const openPartsRequests = wo.parts_requests.filter(
    (r) => !["Closed", "Cancelled", "Issued"].includes(r.status)
  ).length;

  // Job Card Work Tracking Entry Points and Assignment Visibility Unit 8B,
  // Task 6 — assignment presence/summary, reused by the Top Operational
  // Summary chips and the new Assignment section (Unit 8C) below.
  const hasInternalTeam = wo.work_order_worker_assignments.length > 0;
  const hasAssignment = wo.work_order_assignments.length > 0 || hasInternalTeam;
  const assignmentSummaryText = (() => {
    if (hasInternalTeam) {
      const n = wo.work_order_worker_assignments.length;
      return `Internal Team assigned (${n} worker${n === 1 ? "" : "s"})`;
    }
    const a = wo.work_order_assignments[0];
    if (!a) return "Not assigned";
    if (a.assignment_type === "FREELANCER") return `Freelancer: ${a.external_name ?? ""}`;
    if (a.assignment_type === "EXTERNAL_COMPANY") return `Company: ${a.external_company ?? ""}`;
    return wo.work_order_assignments
      .map((x) => x.profiles?.full_name)
      .filter((n): n is string => Boolean(n))
      .join(", ") || "Not assigned";
  })();
  // Quick Facts names who is on the Job Card: the Internal Team (active or
  // finished assignments) first, otherwise the older single assignment.
  const assignedTeamText = hasInternalTeam
    ? wo.work_order_worker_assignments.map((r) => r.worker_profiles.name).join(", ")
    : assignmentSummaryText;

  // Job Card Detail Simplification Unit 8C — readiness/chip data for the new
  // Top Operational Summary, Next Action panel, and Closure panel. Mirrors
  // (read-only, does not call) the same closure guards enforced server-side
  // in lib/backend/work-orders/service.ts (assertNoPendingMaterialsRequests /
  // assertRequiredMaterialsFulfilled / assertWorkersReadyForClosure) purely
  // so the UI can show "not ready yet and why" before the user attempts an
  // action that would otherwise fail.
  const pendingMaterialsRequestsCount = wo.parts_requests.filter((r) => r.status !== "Issued").length;
  const materialsIncomplete = anyMaterialsIncomplete(materialFulfillment);
  // Material Fulfillment Status and Inventory Reservation Clarity Fix Unit
  // 10F.3, Task 1/2: an open Materials Request's own `status` column can lag
  // behind actual issuance (Offline Inventory Control's own direct Issue
  // Material action never touches parts_requests — see
  // syncPartsRequestStatusAfterFullIssueInTx), so it must never make the
  // Materials chip/Next Action message say "pending" once every required
  // row is actually fully issued. This is display-only — closureBlockers
  // below still checks pendingMaterialsRequestsCount directly, unchanged,
  // since that's the real backend closure gate's frontend mirror.
  const materialsFullyIssued = materialFulfillment.length > 0 && !materialsIncomplete;
  const materialsPendingForClosure = !materialsFullyIssued && (pendingMaterialsRequestsCount > 0 || materialsIncomplete);
  // Job Card Action Clarity Fix Task 5: "none" when this Job Card has no
  // work_order_required_parts rows — the Next Action panel's materials
  // branch below falls back to the plain pending-request check above in
  // that case, same as the quick-view popup.
  const materialsAvailability = summarizeMaterialAvailability(materialFulfillment);
  // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 4: same
  // shared readiness check the server guard, Daily Activity board, and
  // Request Closure modal all use — Working/Paused/Not-Started workers all
  // block, not just an actively-running session.
  const teamWorkers = countedWorkers(laborSummary.workers);
  const workersClosureCheck = checkWorkersReadyForClosure(
    teamWorkers.map(workerClosureInput)
  );
  // No workers / no materials only count once confirmed not required — same
  // rule as the closure guard (closure-readiness.ts checkClosureRequirements).
  const requirements = checkClosureRequirements({
    workerCount: teamWorkers.length,
    workersNotRequired: requirementFacts.workersNotRequired,
    materialsPresent: requirementFacts.materialsPresent,
    materialsNotRequired: requirementFacts.materialsNotRequired,
  });
  const jobCardEditable = hasPermission(context, "work_orders.manage") && isJobCardEditable(wo.status);
  const requestStep = requestFacts
    ? openRequestStep({
        ...requestFacts,
        returned: requestFacts.returned !== null,
        jobCardLinesOpen: materialsIncomplete,
        jobCardStockOnHand: materialsAvailability === "issuable" || materialsAvailability === "partial",
      })
    : materialsIncomplete && (materialsAvailability === "issuable" || materialsAvailability === "partial")
      ? "process"
      : null;
  const canApproveRequests = context.role?.slug === "super_admin" || hasPermission(context, "parts_requests.approve");
  const requestReturnBlocked = requestStep === "return" && requestFacts ? await getReturnBlockedReason(prisma, requestFacts.id) : null;
  // A delivery can be recorded on the open request now (approved, or made with the New Job Card).
  const receivableRequest = requestFacts !== null && !requestFacts.needsApproval && requestFacts.returned === null;
  const shortageLabel = !activeMaterialsRequest ? REQUEST_FOR_JOB_LABEL : receivableRequest ? "Receive Shortage" : "View Request";
  // Process Materials issues stock on hand; the same two gates as its server action.
  const canProcessMaterials = canIssueFromJobCard && canReceiveIssueMaterials(context) && wo.status !== "Closure Requested" && requestFacts?.returned == null;
  // Add Materials opens this Job Card's own Materials tab: stock on hand is
  // picked there. The separate request form is only for stock to be received.
  const addMaterialsHref = jobCardEditable ? jobCardMaterialsHref(wo.id) : null;
  const closureBlockers: string[] = [];
  if (hasPendingCorrection) closureBlockers.push("A correction is pending — respond to it before requesting closure.");
  if (pendingMaterialsRequestsCount > 0) {
    closureBlockers.push(
      requestFacts && requestStep && requestStep !== "process"
        ? openRequestMessage(requestStep, requestFacts.number, requestFacts.status, canApproveRequests)
        : "A Materials Request is still pending. It is completed when the materials are issued."
    );
  }
  if (materialsIncomplete) closureBlockers.push("Required materials have not been fully issued yet.");
  closureBlockers.push(...workersClosureCheck.reasons);
  closureBlockers.push(...requirements.reasons);
  // Mirrors assertNoPendingTimeCorrections in the closure approval.
  if (pendingTimeCorrections > 0) closureBlockers.push("An older worker time entry is waiting for the Manager's decision (Worker Time section).");
  const closureReady = closureBlockers.length === 0;
  // The correction panel is the next action while it is shown; the Next Action
  // ladder would only repeat it. Never while closure waits for approval or
  // the Job Card is closed: nothing can be corrected then.
  const correctionShown = isJobCardEditable(wo.status) && correctionPanelVisible(closureReturn !== null, requestStep);

  // Status chips for the hero header (Task 2, Premium Job Card Detail Page
  // Redesign Unit 8C.2). Assignment/Closure chips unchanged; Materials and
  // Work Time chips gained a distinct "in-between" state each (Ready to
  // Issue / Paused) instead of only reading "Pending"/"Not Started" while
  // stock was already sitting in Offline Inventory or a worker was paused.
  const assignmentChip: { label: string; tone: BadgeTone } = hasAssignment
    ? { label: "Assigned", tone: "green" }
    : { label: "Not assigned", tone: "gray" };
  const manualRequirementCount = wo.work_order_required_parts.filter((row) => isManualEntry(row.entry_type)).length;
  const materialsChip: { label: string; tone: BadgeTone } =
    wo.parts_requests.length === 0 && materialFulfillment.length === 0
      ? manualRequirementCount > 0
        ? { label: "Manual entries", tone: "gray" }
        : { label: "No materials", tone: "gray" }
      : materialsFullyIssued
        ? { label: "Completed", tone: "green" }
        : materialsAvailability === "issuable" || materialsAvailability === "partial"
          ? { label: "Ready to Issue", tone: "blue" }
          : openPartsRequests > 0 || materialsIncomplete
            ? { label: "Pending", tone: "amber" }
            : { label: "Completed", tone: "green" };
  // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 8: Working/
  // Paused/Finished read directly off workersClosureCheck above (the same
  // per-worker states the Closure panel already computed) instead of a
  // separate has_active_session/anyWorkerPaused re-derivation — "Sessions
  // Recorded" is retired in favor of "Finished" once every worker is
  // actually done, matching the task's exact 3 labeled cases.
  const workTimeChip: { label: string; tone: BadgeTone } = teamWorkers.length === 0
    ? { label: "Not Started", tone: "gray" }
    : workersClosureCheck.workingWorkers.length > 0
      ? { label: "Working", tone: "blue" }
      : workersClosureCheck.pausedWorkers.length > 0
        ? { label: "Paused", tone: "amber" }
        : workersClosureCheck.notStartedWorkers.length === 0
          ? { label: "Finished", tone: "green" }
          : { label: "Not Started", tone: "gray" };
  const closureChip: { label: string; tone: BadgeTone } =
    wo.status === "Closed"
      ? { label: "Closed", tone: "green" }
      : wo.status === "Closure Requested"
        ? { label: "Requested", tone: "amber" }
        : closureReady
          ? { label: "Ready", tone: "blue" }
          : { label: "Not Ready", tone: "gray" };

  // Next Action panel (section 2) 7-case ladder — only applies once a Job
  // Card is past creation/review (Created/Under Review keep their own
  // Submit/Approve/Edit forms, rendered via WorkflowActions section="status"
  // in the same panel instead of this ladder).
  const NEXT_ACTION_LADDER_STATUSES = [...ACTIVE_BUCKET_STATUSES, "Closure Requested", "Closed"];
  const showNextActionLadder = !hasPendingCorrection && NEXT_ACTION_LADDER_STATUSES.includes(wo.status);
  const nextActionLadder = (() => {
    type ActionButton = { label: string; href: string };
    if (wo.status === "Closed") {
      return { message: "This Job Card is closed.", buttons: [] as ActionButton[] };
    }
    if (wo.status === "Closure Requested") {
      // Manager Closure Navigation and Detail Approval Flow Unit 10G.28,
      // Task 3/5/6: no plain href-based button here any more for Manager —
      // a blind "Approve Closure" link that just switched to the Closure
      // tab (where a one-click form lived) is exactly what this unit
      // removes. The Manager/Super Admin case is now rendered explicitly
      // below as a "Review & Approve Closure" button that opens the Closure
      // Review modal (ReviewApproveClosureButton); Data Entry (and every
      // other role) sees this message with no button at all, per Task 6.
      return { message: "Waiting for Manager approval to close this Job Card.", buttons: [] as ActionButton[] };
    }
    // Job Card Action Clarity Fix Task 5: same Issue/Receive/partial wording
    // and precedence as the quick-view popup (Task 4), driven by the same
    // summarizeMaterialAvailability() read of Required Materials vs. Offline
    // Inventory — never leads with "Receive Materials" when stock to issue
    // is already sitting in Offline Inventory.
    if (requestFacts && (requestStep === "correct" || requestStep === "approve" || requestStep === "return")) {
      const buttons: ActionButton[] = [];
      if (requestStep === "correct" && jobCardEditable) buttons.push({ label: "Correct Job Card", href: `/maintenance/work-orders/${wo.id}/edit?tab=materials` });
      buttons.push({ label: requestStep === "approve" && canApproveRequests ? "Check and Approve Request" : "View Request", href: materialsButtonHref });
      return { message: requestReturnBlocked ?? openRequestMessage(requestStep, requestFacts.number, requestFacts.status, canApproveRequests), buttons };
    }
    if (materialsAvailability === "partial") {
      const buttons: ActionButton[] = [];
      if (canIssueFromJobCard) buttons.push({ label: "Issue Available", href: "?tab=materials" });
      if (activeMaterialsRequest || canCreatePartsRequest) buttons.push({ label: shortageLabel, href: materialsButtonHref });
      return {
        message: activeMaterialsRequest
          ? "Part of the materials is in stock. Issue it now; the rest is on the open request."
          : "Part of the materials is in stock. Issue it now and request the missing quantity.",
        buttons,
      };
    }
    if (materialsAvailability === "issuable") {
      const buttons: ActionButton[] = canIssueFromJobCard
        ? [{ label: "Issue Material", href: "?tab=materials" }]
        : [{ label: "View Materials", href: "?tab=materials" }];
      return { message: "Materials are available. Issue materials to this Job Card.", buttons };
    }
    if (materialsPendingForClosure) {
      const buttons: ActionButton[] =
        activeMaterialsRequest || canCreatePartsRequest
          ? [{ label: !activeMaterialsRequest && materialsIncomplete ? REQUEST_FOR_JOB_LABEL : receivableRequest ? "Receive Materials" : activeMaterialsRequest ? "View Request" : materialsButtonLabel, href: materialsButtonHref }]
          : [];
      const message = !activeMaterialsRequest && materialsIncomplete
        ? "Materials are not in stock. Request the missing quantity; the Manager approves it."
        : requestFacts?.needsApproval
          ? openRequestMessage("await_approval", requestFacts.number, requestFacts.status, canApproveRequests)
          : "Materials are pending. Receive materials when they arrive.";
      return { message, buttons };
    }
    // No workers and not confirmed as not required. (Confirmed: skip to the
    // checks below — there is no worker to track.)
    if (!hasAssignment && requirements.workers === "missing") {
      return {
        message: "No workers assigned. Assign workers, or confirm No Workers Required in the Closure section.",
        buttons: [
          { label: "Assign Workers", href: "?editAssignment=1&tab=assignment" },
          ...(canConfirmRequirements ? [{ label: "Not Required", href: "?tab=closure#closure-panel" }] : []),
        ],
      };
    }
    // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 8 — Next
    // Action wording matched exactly to the task's own worked examples,
    // driven by the same workersClosureCheck the Closure panel/chip use.
    if (hasInternalTeam && workersClosureCheck.workingWorkers.length > 0) {
      return { message: "Pause or finish active work before closure.", buttons: [{ label: "Track Work", href: "?tab=assignment" }] };
    }
    if (hasInternalTeam && workersClosureCheck.pausedWorkers.length > 0) {
      return { message: "Finish paused workers before closure.", buttons: [{ label: "Track Work", href: "?tab=assignment" }] };
    }
    if (hasInternalTeam && workersClosureCheck.notStartedWorkers.length > 0) {
      return { message: "Workers are assigned. Start tracking work, or remove unstarted assignments before closure.", buttons: [{ label: "Track Work", href: "?tab=assignment" }] };
    }
    if (requirements.materials === "missing") {
      return {
        message: "No materials added. Add materials, or confirm No Materials Required in the Closure section.",
        buttons: [
          ...(addMaterialsHref ? [{ label: "Add Materials", href: addMaterialsHref }] : []),
          ...(canConfirmRequirements ? [{ label: "Not Required", href: "?tab=closure#closure-panel" }] : []),
        ],
      };
    }
    return {
      message: closureReturn ? "The corrections are complete. Submit this Job Card for closure again." : "Work is ready for closure request.",
      buttons: [{ label: closureReturn ? "Submit for Closure Again" : "Request Closure", href: "?tab=closure" }],
    };
  })();

  const stageIndex = statusToStageIndex(wo.status);
  const isTerminal = ["Rejected", "Cancelled"].includes(wo.status);
  // Job Card Detail Simplification Unit 8C: the Assignment display used to
  // live inside this section and gate it; it now has its own dedicated
  // section above, so this residual section (notes/labor rows/start-end
  // timestamps only) is gated without the assignments term.
  const hasTechnicianNotesContent =
    wo.work_order_technician_notes.length > 0 ||
    wo.work_order_labor.length > 0 ||
    Boolean(wo.starting_datetime) ||
    Boolean(wo.ending_datetime);

  const primaryAssignment = wo.work_order_assignments[0] ?? null;
  const currentAssignment = primaryAssignment
    ? {
        type: primaryAssignment.assignment_type,
        technicianId: primaryAssignment.technician_id,
        technicianName: primaryAssignment.profiles?.full_name ?? null,
        externalName: primaryAssignment.external_name,
        externalCompany: primaryAssignment.external_company,
        contactPerson: primaryAssignment.external_contact_person,
        phone: primaryAssignment.external_phone,
        trade: primaryAssignment.external_trade,
        visitDate: toIsoDateOnly(primaryAssignment.external_expected_visit_date),
        notes: primaryAssignment.notes,
        // Cost field: the amount itself only reaches viewers who may see costs.
        agreedAmount: canViewCosts && primaryAssignment.agreed_amount !== null ? Number(primaryAssignment.agreed_amount) : null,
        hasAgreedAmount: primaryAssignment.agreed_amount !== null,
      }
    : null;

  // Truncate complaint for the summary heading (full text lives in Problem Details)
  const summaryTitle = (() => {
    const raw = wo.operator_complaint || wo.description_of_work || "Job Card";
    return raw.length > 120 ? raw.slice(0, 120) + "…" : raw;
  })();

  return (
    <>
      <AutoRefresh intervalMs={20000} enabled={!isTerminal} />
      <RealtimeRefresh
        watch={["job_card.", "work_order.", "materials_request.", "store_materials.", "technician_job."]}
        enabled={!isTerminal}
      />
      {/* Job Card Detail Tab-Based Layout Redesign Unit 10F, Task 10:
          replaces the old ScrollToSection (a "?section=work-time" scroll
          helper, never actually linked to anywhere in the codebase per a
          full-repo search) — now that page content is split behind tabs, a
          hash-only deep link needs to switch tabs, not just scroll. */}
      <JobCardTabHashRedirect />
      {successMessage === "clarification-sent" && (
        <CorrectionRequestSentModal
          jobCardId={wo.id}
          jobCardNumber={wo.work_order_number}
          question={pendingClarification?.question ?? null}
          kind={successKind}
          dismissHref={`/maintenance/work-orders/${wo.id}`}
        />
      )}
      {successMessage === "job-card-closed" && (
        <JobCardClosedModal
          jobCardId={wo.id}
          jobCardNumber={wo.work_order_number}
          dismissHref={`/maintenance/work-orders/${wo.id}`}
        />
      )}
      {/* Draft Submit UX Cleanup Task 5 (Option A): the same success popup
          used by the quick-view's Submit for Review — submitWorkOrderAction
          falls back to this same detail-page URL (self-redirect) when
          submitted from the detail page's own WorkflowActions form, which
          carries no return_to/return_to_param. "View Job Card" is hidden
          since it would just reload the page already showing. */}
      {successMessage === "job-card-submitted" && (
        <JobCardSubmittedModal
          data={{
            id: wo.id,
            work_order_number: wo.work_order_number,
            operator_complaint: wo.operator_complaint,
            description_of_work: wo.description_of_work,
            assets: wo.assets ? { asset_code: wo.assets.asset_code, asset_name: wo.assets.asset_name } : null,
            all_parts_requests: wo.parts_requests.map((pr) => ({
              id: pr.id,
              parts_request_number: pr.parts_request_number,
              status: pr.status,
              items: pr.parts_request_items.map((item) => ({
                id: item.id,
                description: item.description,
                quantity_requested: Number(item.quantity_requested),
              })),
            })),
          }}
          dismissHref={`/maintenance/work-orders/${wo.id}`}
          hideViewJobCard
        />
      )}
      <PageHeader
        title={wo.work_order_number ?? "Job Card"}
        description={summaryTitle.length > 80 ? summaryTitle.slice(0, 80) + "…" : summaryTitle}
        breadcrumb={
          <PageBreadcrumb items={[{ label: "Job Cards", href: "/maintenance/work-orders" }, { label: "Job Card Details" }]} />
        }
        actions={
          <>
            {/* Back returns to the page this Job Card was opened from (Daily
                Activity, Job Cards with its filters, Dashboard…); opened
                directly, it goes to the Job Cards list. */}
            <PageBackButton fallbackHref="/maintenance/work-orders" />
            {canPrint ? (
              <Link href={`/maintenance/work-orders/${wo.id}/print`}>
                <Button variant="secondary">
                  <Printer className="h-4 w-4" /> Print
                </Button>
              </Link>
            ) : null}
            {/* New Job Card Wizard Cleanup + Draft/Material Submit Fix Task 5:
                this gate checked the pre-Unit3 status names ("Draft"/"Rejected"),
                which no longer exist in the simplified workflow (status-rules.ts
                renamed them to "Created"/"Under Review") — no current Job Card
                could ever match, so a saved draft had no way back into its own
                edit form (the only reachable action was blind Submit). Now
                isJobCardEditable — the same rule upsertWorkOrderAction and
                Daily Activity's Edit Job Card use: editable until closure is
                requested. */}
            {canManage && isJobCardEditable(wo.status) ? (
              <Link href={`/maintenance/work-orders/${wo.id}/edit`}>
                <Button>Edit Job Card</Button>
              </Link>
            ) : null}
            {/* Job Card Deletion request action — Super Admin only now
                (canRequestJobCardDeletion; Maintenance Data Entry no longer
                has it). Hidden on a closed Job Card; on any other Job Card
                that cannot be deleted, the dialog explains why. */}
            {canRequestDeletion && deletionStatus && wo.status !== "Closed" ? (
              <RequestDeletionButton
                workOrderId={wo.id}
                jobCardNumber={wo.work_order_number}
                assetLabel={jobCardAssetLabel}
                eligible={deletionStatus.eligibility.eligible}
                reasons={deletionStatus.eligibility.reasons}
                pending={deletionStatus.pending !== null}
              />
            ) : null}
          </>
        }
      />

      <div className="space-y-6 p-4 lg:p-6">

        {/* ── 1. Hero header ──────────────────────────────────────────────
            Premium Job Card Detail Page Redesign Unit 8C.2, Task 1: this
            Job Card's identity — number, issue, asset on the left; status
            and the facts that place it (created/reported by/work team) on
            the right — replacing Unit 8C's flat 6-box info grid with a
            layout that reads like a document header, not a database row.
            Task 2's four operational chips live in their own band directly
            below, visually distinct from the identity facts above them. */}
        <section className="overflow-hidden rounded-lg border border-[#DDE2EA] bg-white shadow-sm">
          <div className="grid gap-6 p-5 lg:grid-cols-[minmax(0,1fr)_19rem] lg:gap-8 lg:p-6">
            <div className="min-w-0">
              <p className="text-xs font-black uppercase tracking-wide text-[#ED1C24]">Job Card</p>
              <h1 className="mt-1 break-words text-2xl font-black leading-tight text-[#111827]">
                {wo.work_order_number ?? "Job Card"}
              </h1>
              <p className="mt-2 text-base leading-6 text-[#374151]">{summaryTitle}</p>
              <p className="mt-3 text-sm text-[#4B5563]">
                {wo.assets ? (
                  <>
                    <span className="font-semibold text-[#111827]">
                      {wo.assets.asset_code} — {wo.assets.asset_name}
                    </span>
                    {wo.assets.location ? ` · ${wo.assets.location}` : ""}
                  </>
                ) : (
                  "No asset linked"
                )}
              </p>
            </div>
            <div className="grid grid-cols-2 gap-4 border-t border-[#EEF2F6] pt-5 lg:border-l lg:border-t-0 lg:pl-8 lg:pt-0">
              <div>
                <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Status</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  <StatusBadge label={displaySimplifiedStatus(wo.status)} tone={simplifiedStatusTone(displaySimplifiedStatus(wo.status))} />
                  {hasPendingCorrection && <StatusBadge label={NEEDS_UPDATE_LABEL} tone={NEEDS_UPDATE_TONE} />}
                </div>
              </div>
              <div>
                <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Entered into System</p>
                <p className="mt-1 text-sm font-bold text-[#111827]">{formatDateValue(wo.created_at)}</p>
              </div>
              <div>
                <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Requested by</p>
                <p className="mt-1 break-words text-sm font-bold text-[#111827]">{wo.ordered_by ?? "-"}</p>
              </div>
              <div>
                <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Work Team / Division</p>
                <p className="mt-1 break-words text-sm font-bold text-[#111827]">{wo.departments?.name ?? wo.worker_type ?? "-"}</p>
              </div>
            </div>
          </div>

          {/* ── 2. Operational chips ──────────────────────────────────── */}
          <div className="flex flex-wrap items-center gap-2 border-t border-[#EEF2F6] bg-[#F9FAFB] px-5 py-3.5 lg:px-6">
            <StatusBadge label={`Assignment: ${assignmentChip.label}`} tone={assignmentChip.tone} />
            <StatusBadge label={`Materials: ${materialsChip.label}`} tone={materialsChip.tone} />
            <StatusBadge label={`Work Time: ${workTimeChip.label}`} tone={workTimeChip.tone} />
            <StatusBadge label={`Closure: ${closureChip.label}`} tone={closureChip.tone} />
          </div>

          {/* ── Tab bar (Task 2) — same tabs and ?tab= links; larger,
              48 px, scrolls inside itself on narrow screens. ─────────────── */}
          <JobCardTabs
            tabs={TABS}
            activeTab={activeTab}
            hrefFor={Object.fromEntries(TABS.map((t) => [t.id, `/maintenance/work-orders/${wo.id}?tab=${t.id}`]))}
          />
        </section>

        {correctionShown ? (
        <JobCardCorrectionPanel
          workOrderId={wo.id}
          jobCardNumber={wo.work_order_number}
          closureReturn={closureReturn}
          request={requestFacts}
          step={requestStep}
          returnBlocked={requestReturnBlocked}
          ready={closureReady}
          remaining={closureBlockers}
          materialsMissing={requirements.materials === "missing"}
          can={{
            edit: jobCardEditable,
            approve: canApproveRequests,
            process: canProcessMaterials,
            requestClosure: hasPermission(context, "work_orders.close"),
          }}
          closureHref={`/maintenance/work-orders/${wo.id}?tab=closure#closure-panel`}
        />
        ) : null}

        {/* ── 3. Next Action panel (Task 3 — Overview tab only) ───────────
            Premium Job Card Detail Page Redesign Unit 8C.2, Task 3: a
            stronger left-accent treatment (not just another white card) so
            it reads as the one place to look for "what do I do next". For
            Created/Under Review (and while a correction is pending) this
            hosts the same Submit/Approve/Edit/Mark-Started/Mark-External-
            Complete actions that used to live in the sidebar (WorkflowActions
            section="status", untouched logic). Once the Job Card is in the
            Active bucket (or Closure Requested/Closed) the 7-case ladder
            below takes over with plain-language guidance and buttons that
            jump to the section where the actual action lives — Assignment,
            Work Time Tracking, Materials, or the Closure panel. No new forms
            here; every button either navigates or reuses an existing action
            already rendered elsewhere. */}
        {activeTab === "overview" && (
        <section
          id="next-action"
          className="rounded-lg border border-[#F3D6D6] border-l-4 border-l-[#ED1C24] bg-red-50/40 p-5 shadow-sm"
        >
          <h2 className="text-base font-black uppercase tracking-wide text-[#ED1C24]">Next Action</h2>
          {showNextActionLadder && !correctionShown ? (
            <div className="mt-2">
              <p className="text-base font-bold leading-6 text-[#111827]">{nextActionLadder.message}</p>
              {/* Manager Closure Navigation and Detail Approval Flow Unit
                  10G.28, Task 3/5: Manager/Super Admin gets a "Review &
                  Approve Closure" button that opens the Closure Review
                  modal — never a plain link straight to a one-click approve
                  form. Data Entry (and every other role) gets no button
                  here at all, just the waiting message above (Task 6). */}
              {wo.status === "Closure Requested" && isManagerRoleForSessions ? (
                <div className="mt-3 flex flex-wrap gap-2">
                  <ReviewApproveClosureButton
                    workOrderId={wo.id}
                    className="inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e] sm:w-auto"
                  />
                </div>
              ) : nextActionLadder.buttons.length > 0 ? (
                <div className="mt-3 flex flex-wrap gap-2">
                  {requestStep === "process" && canProcessMaterials && !closureReturn ? (
                    <ProcessMaterialsButton
                      workOrderId={wo.id}
                      className="inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e] sm:w-auto"
                    />
                  ) : null}
                  {nextActionLadder.buttons.map((btn, idx) => (
                    <Link
                      key={btn.label}
                      href={btn.href}
                      className={
                        idx === 0
                          ? "inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e] sm:w-auto"
                          : "inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-4 py-2 text-sm font-bold text-[#111827] transition hover:bg-gray-50 sm:w-auto"
                      }
                    >
                      {btn.label}
                    </Link>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <div className={showNextActionLadder && !correctionShown ? "mt-4 border-t border-[#F3D6D6] pt-4" : "mt-2"}>
            <AttachmentDecision parent={wo.id}>
            <WorkflowActions
              section="status"
              requestStep={requestStep}
              timeFingerprint={timeFingerprint}
              workOrderId={wo.id}
              status={wo.status}
              context={context}
              currentAssignment={currentAssignment}
              activeMaterialsRequest={
                activeMaterialsRequest
                  ? { id: activeMaterialsRequest.id, number: activeMaterialsRequest.parts_request_number, status: activeMaterialsRequest.status, version: requestFacts?.version }
                  : null
              }
              hasPendingCorrection={hasPendingCorrection}
            />
            </AttachmentDecision>
          </div>
        </section>
        )}

        {/* ── Flash banners (global — shown on every tab) ─────────────────── */}
        {errorMessage ? (
          <div className="rounded-md border border-[#DC2626] bg-red-50 p-4">
            <p className="text-sm font-black text-[#DC2626]">Action could not be completed</p>
            <p className="mt-1 text-sm leading-5 text-[#4B5563]">{humanizeError(errorMessage)}</p>
            {errorMessage === DUPLICATE_MATERIALS_REQUEST_ERROR && activeMaterialsRequest ? (
              <Link
                href={`/store/parts-requests/${activeMaterialsRequest.id}`}
                className="mt-2 inline-flex items-center gap-1 text-sm font-bold text-[#ED1C24] hover:underline"
              >
                Open Existing Materials Request <ArrowRight className="h-4 w-4" aria-hidden />
              </Link>
            ) : null}
          </div>
        ) : null}
        {warningMessage === "recovery-draft-saved" ? (
          <div className="rounded-md border border-[#F59E0B] bg-amber-50 p-4">
            <p className="text-sm font-black text-[#92400E]">Submit failed — job card saved as draft</p>
            <p className="mt-1 text-sm leading-5 text-[#4B5563]">
              Your submission could not be processed. The job card was saved as a draft. Review the
              details, correct any issues, then resubmit using the actions on the right.
            </p>
          </div>
        ) : null}
        {warningMessage === "attachments-failed" ? (
          <div className="rounded-md border border-[#F59E0B] bg-amber-50 p-4">
            <p className="text-sm font-black text-[#92400E]">
              Job Card created, but some attachments failed to upload
            </p>
            <p className="mt-1 text-sm leading-5 text-[#4B5563]">
              The job card was saved successfully. You can upload the missing files again from
              Attachments below.
            </p>
          </div>
        ) : null}
        {successMessage === "clarification-responded" ? (
          <div className="rounded-md border border-[#16A34A] bg-green-50 p-4">
            <p className="text-sm font-black text-[#16A34A]">Response submitted</p>
            <p className="mt-1 text-sm leading-5 text-[#4B5563]">
              Your clarification response has been recorded and the job card will be processed.
            </p>
          </div>
        ) : null}
        {successMessage === "material-added" ? (
          <div className="rounded-md border border-[#16A34A] bg-green-50 p-4">
            <p className="text-sm font-black text-[#16A34A]">Parts usage recorded</p>
            <p className="mt-1 text-sm leading-5 text-[#4B5563]">The part has been added to this job card.</p>
          </div>
        ) : null}
        {/* Maintenance Engineer Dashboard + Review-to-Manager UX Fix Task 4/8:
            the Confirm Review submit used to redirect here with no visible
            confirmation at all — this makes the outcome unambiguous. */}
        {successMessage === "reviewed" ? (
          <div className="rounded-md border border-[#16A34A] bg-green-50 p-4">
            <p className="text-sm font-black text-[#16A34A]">Job Card reviewed</p>
            <p className="mt-1 text-sm leading-5 text-[#4B5563]">
              {wo.work_order_number ?? "This Job Card"} reviewed successfully. Next step: Waiting Supervisor / Manager Review.
            </p>
          </div>
        ) : null}

        {/* ── Job Card delete request (global — shown on every tab) ───────── */}
        {deletionStatus?.pending ? (
          <DeletionRequestPanel
            request={{
              id: deletionStatus.pending.id,
              reason: deletionStatus.pending.reason,
              requestedByName: deletionStatus.pending.profiles_requested_by.full_name,
              requestedAt: deletionStatus.pending.requested_at.toISOString(),
              statusAtRequest: deletionStatus.pending.status_at_request,
            }}
            jobCardNumber={wo.work_order_number}
            assetLabel={jobCardAssetLabel}
            currentStatusLabel={displaySimplifiedStatus(wo.status)}
            activity={deletionStatus.activity}
            blockedReasons={deletionStatus.eligibility.eligible ? [] : deletionStatus.eligibility.reasons}
            canReview={canReviewDeletion && deletionStatus.pending.requested_by !== context.userId}
          />
        ) : deletionStatus?.lastRejected && canRequestDeletion ? (
          <div className="rounded-md border border-[#E5E7EB] bg-gray-50 p-3 text-sm text-[#4B5563]">
            <span className="font-bold text-[#111827]">Delete request not approved</span> by{" "}
            {deletionStatus.lastRejected.profiles_decided_by?.full_name ?? "the Manager"} on{" "}
            {formatKuwaitDateTime(deletionStatus.lastRejected.decided_at)}
            {deletionStatus.lastRejected.decision_remarks ? ` — ${deletionStatus.lastRejected.decision_remarks}` : ""}
          </div>
        ) : null}

        {/* ── Status banners (rejection only — awaiting-manager moved to sidebar) */}
        {wo.status === "Rejected" ? (
          <div className="rounded-md border border-[#ED1C24] bg-red-50 p-4">
            <p className="font-black text-[#ED1C24]">This job card was returned for fix</p>
            <p className="mt-1 text-sm leading-5 text-[#4B5563]">
              {latestRejection?.comments
                ? `Reason: "${latestRejection.comments}". `
                : "No reason was provided. "}
              {canManage
                ? "Use the Return to Draft button on the right to revise and resubmit."
                : "Contact your supervisor for next steps."}
            </p>
          </div>
        ) : null}

        {/* ── Correction Requested banner ─────────────────────────────────── */}
        {pendingClarification ? (
          <div className="rounded-md border border-red-300 bg-red-50 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-black text-red-800">Correction Requested</p>
              <span className="rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-black uppercase tracking-wide text-red-700">
                Waiting on Data Entry
              </span>
            </div>
            <p className="mt-2 text-sm font-semibold leading-5 text-[#111827]">
              {pendingClarification.question}
            </p>
            <p className="mt-1 text-xs text-[#4B5563]">
              Requested by {actorName(pendingClarification.requested_by)} on{" "}
              {formatDateTimeValue(pendingClarification.requested_at)}
            </p>
            {canRespondToClarification ? (
              <form action={respondToClarificationAction} className="mt-4 space-y-2">
                <input type="hidden" name="work_order_id" value={wo.id} />
                <textarea
                  className="focus-ring min-h-24 w-full rounded-md border border-red-200 bg-white px-3 py-2 text-sm"
                  name="response"
                  placeholder="Describe what you corrected or updated (required, min 10 characters)"
                  required
                  minLength={10}
                />
                <div className="flex flex-wrap items-center gap-3">
                  <Button type="submit">Submit Response &amp; Resubmit</Button>
                  {addMaterialsHref && (
                    <Link
                      href={addMaterialsHref}
                      className="inline-flex items-center gap-1 text-sm font-bold text-[#ED1C24] hover:underline"
                    >
                      Add Materials <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </Link>
                  )}
                  <p className="text-xs text-[#4B5563]">Submitting sends this back to Supervisor / Manager for review.</p>
                </div>
              </form>
            ) : (
              <p className="mt-3 text-xs text-[#4B5563]">
                Waiting on the Job Card creator to respond to this request.
              </p>
            )}
          </div>
        ) : null}

        {/* ── Compact 5-stage stepper ───────────────────────────────────── */}
        {!isTerminal ? (
          <section className="rounded-md border border-[#DDE2EA] bg-white px-4 py-3 shadow-sm">
            <div className="flex flex-wrap items-center gap-y-2">
              {DISPLAY_STAGES.map((stage, idx) => {
                const isDone = stageIndex > idx;
                const isCurrent = stageIndex === idx;
                // A pending correction no longer swaps the current stage's
                // own label/color — it's a loop back onto whatever stage the
                // Job Card is already at, shown as a small "Needs Update"
                // chip next to that stage instead of a separate 6th stage.
                const showNeedsUpdate = isCurrent && hasPendingCorrection;
                return (
                  <div key={stage} className="flex shrink-0 items-center">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-black leading-none ${
                        isCurrent
                          ? "bg-[#ED1C24] text-white"
                          : isDone
                            ? "bg-green-100 text-[#16A34A]"
                            : "bg-gray-100 text-[#9CA3AF]"
                      }`}
                    >
                      {isDone ? (
                        <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                      ) : (
                        <span className="shrink-0">{idx + 1}</span>
                      )}
                      {stage}
                    </span>
                    {showNeedsUpdate && (
                      <span className="ml-1 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-black leading-none text-amber-800">
                        {NEEDS_UPDATE_LABEL}
                      </span>
                    )}
                    {idx < DISPLAY_STAGES.length - 1 ? (
                      <span
                        className={`mx-1 text-xs font-bold ${isDone ? "text-[#16A34A]" : "text-gray-300"}`}
                        aria-hidden="true"
                      >
                        ›
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ) : (
          <div className="rounded-md border border-[#E5E7EB] bg-gray-50 p-3 text-sm font-bold text-[#4B5563]">
            This Job Card is {displaySimplifiedStatus(wo.status).toLowerCase()}.
          </div>
        )}

        {/* ── Overview tab: two-column layout (Task 3/9) — main content +
            the Quick Facts sidebar, kept only here per Task 9 ("on other
            tabs, avoid repeating the same sidebar"). ─────────────────────── */}
        {activeTab === "overview" && (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_24rem]">
          <main className="space-y-6">

            {/* Overview (Premium Job Card Detail Page Redesign Unit
                8C.2, Task 5): Asset Details and Problem Details combined
                into one section, two clear sub-groups side by side on
                desktop. Status is deliberately not repeated here — it
                already lives in the hero header above. */}
            <section id="overview" className="rounded-md border border-[#DDE2EA] bg-white p-5 shadow-sm">
              <SectionHeader eyebrow="What this job is" title="Overview" icon={ClipboardList} />
              <div className="mt-5 grid gap-6 lg:grid-cols-2">
                {/* Asset sub-group */}
                <div>
                  <p className="text-xs font-black uppercase tracking-wide text-[#4B5563]">Asset / Equipment / Vehicle</p>
                  {wo.assets ? (
                    <div className="mt-2 rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <p className="text-sm font-black text-[#111827]">
                          {wo.assets.asset_code} — {wo.assets.asset_name}
                        </p>
                        <StatusBadge label={wo.assets.status} tone={wo.assets.status === "Breakdown" ? "red" : "green"} />
                      </div>
                      {(wo.assets.category || wo.assets.location) ? (
                        <p className="mt-1 text-xs text-[#4B5563]">
                          {[wo.assets.category, wo.assets.location].filter(Boolean).join(" · ")}
                        </p>
                      ) : null}
                      {wo.plate_number ? (
                        <p className="mt-1 text-xs text-[#4B5563]">Plate number: <span className="font-semibold text-[#111827]">{wo.plate_number}</span></p>
                      ) : null}
                      {(wo.assets.brand || wo.assets.model || wo.assets.serial_number) ? (
                        <p className="mt-1 text-xs text-[#4B5563]">
                          {[
                            wo.assets.brand ? `Brand: ${wo.assets.brand}` : null,
                            wo.assets.model ? `Model: ${wo.assets.model}` : null,
                            wo.assets.serial_number ? `S/N: ${wo.assets.serial_number}` : null,
                          ].filter(Boolean).join(" · ")}
                        </p>
                      ) : null}
                      <Link
                        href={`/assets/${wo.asset_id}`}
                        className="mt-2 inline-flex items-center gap-1 text-sm font-bold text-[#ED1C24] hover:underline"
                      >
                        View asset profile
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Link>
                    </div>
                  ) : (
                    <p className="mt-2 text-sm text-[#9CA3AF]">No asset linked.</p>
                  )}
                </div>

                {/* Problem sub-group */}
                <div>
                  <p className="text-xs font-black uppercase tracking-wide text-[#4B5563]">Problem Reported</p>
                  <div className="mt-2 space-y-2">
                    {wo.operator_complaint ? (
                      <p className="rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3 text-sm leading-6 text-[#111827]">
                        {wo.operator_complaint}
                      </p>
                    ) : null}
                    {wo.description_of_work ? (
                      <div>
                        <p className="text-[11px] font-bold uppercase tracking-wide text-[#9CA3AF]">Description of work required</p>
                        <p className="mt-1 rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3 text-sm leading-6 text-[#111827]">
                          {wo.description_of_work}
                        </p>
                      </div>
                    ) : null}
                    <div className="grid grid-cols-2 gap-2">
                      {wo.maintenance_type ? <InfoBlock label="Maintenance type" value={wo.maintenance_type} /> : null}
                      {wo.date_of_order ? <InfoBlock label="Date of order" value={formatJobCardDate(wo.date_of_order)} /> : null}
                      {/* Job Card Start / End Date — typed calendar dates,
                          always shown ("Not entered" when blank); not the
                          recorded Work Start / Work End in Job Card Dates. */}
                      {/* Opened shows the time only when one was entered;
                          a date without a time says so (job-card-timing.ts). */}
                      <InfoBlock label="Job Card Opened" value={wo.job_card_start_date ? jobCardTiming.openedText : formatJobCardDate(null)} />
                      <InfoBlock label="Job Card Closed Date" value={formatJobCardDate(wo.job_card_end_date)} />
                      <InfoBlock label="Entered into System" value={formatDateTimeValue(wo.created_at)} />
                      {wo.ordered_by ? <InfoBlock label="Requested by" value={wo.ordered_by} /> : null}
                      {wo.job_location ? <InfoBlock label="Job location" value={wo.job_location} /> : null}
                      {wo.profiles ? <InfoBlock label="Supervisor" value={wo.profiles.full_name} /> : null}
                      {wo.serial_number ? <InfoBlock label="RO serial no." value={wo.serial_number} /> : null}
                      {wo.running_hours != null ? <InfoBlock label="Running hours" value={displayValue(wo.running_hours)} /> : null}
                      {wo.kilometers != null ? <InfoBlock label="Kilometers" value={displayValue(wo.kilometers)} /> : null}
                    </div>
                  </div>
                </div>
              </div>

              {/* Execution notes/labor records — legacy/secondary content,
                  collapsed by default so it doesn't compete with the two
                  sub-groups above for a Job Card that has any. */}
              {hasTechnicianNotesContent ? (
                <details className="mt-5 border-t border-[#E5E7EB] pt-4">
                  <summary className="cursor-pointer select-none text-xs font-black uppercase tracking-wide text-[#4B5563]">
                    Execution notes &amp; labor records
                  </summary>
                  <div className="mt-3 space-y-4">
                    {(wo.starting_datetime || wo.ending_datetime) ? (
                      <div className="grid gap-3 md:grid-cols-2">
                        {wo.starting_datetime ? <InfoBlock label="Starting date/time" value={formatDateTimeValue(wo.starting_datetime)} /> : null}
                        {wo.ending_datetime ? <InfoBlock label="Ending date/time" value={formatDateTimeValue(wo.ending_datetime)} /> : null}
                      </div>
                    ) : null}
                    {wo.work_order_technician_notes.length ? (
                      <div>
                        <p className="text-xs font-black uppercase tracking-wide text-[#4B5563]">Technician notes</p>
                        <div className="mt-2 space-y-2">
                          {wo.work_order_technician_notes.map((note) => (
                            <RecordLine
                              key={note.id}
                              title={note.profiles.full_name}
                              detail={`${displayValue(note.labor_hours)} hours — ${note.note}`}
                              meta={formatDateTimeValue(note.created_at)}
                            />
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {wo.work_order_labor.length ? (
                      <div>
                        <p className="mb-2 text-xs font-black uppercase tracking-wide text-[#4B5563]">Labor records</p>
                        <Table
                          columns={
                            canViewCosts
                              ? ["Labor", "Technician", "Hours", "Rate (KWD)", "Amount (KWD)"]
                              : ["Labor", "Technician", "Hours"]
                          }
                          rows={wo.work_order_labor.map((row) =>
                            canViewCosts
                              ? [row.labor_name, row.profiles?.full_name ?? "-", displayValue(row.hours), money(row.rate), money(row.amount)]
                              : [row.labor_name, row.profiles?.full_name ?? "-", displayValue(row.hours)]
                          )}
                          empty="No labor rows recorded."
                        />
                      </div>
                    ) : null}
                  </div>
                </details>
              ) : null}
            </section>
          </main>

          <aside className="space-y-5">
            {/* Quick Facts */}
            <section className="rounded-md border border-[#DDE2EA] bg-white p-5 shadow-sm">
              <p className="text-xs font-black uppercase tracking-wide text-[#ED1C24]">Quick Facts</p>
              <dl className="mt-3 space-y-3 text-sm">
                <InfoLine label="Status" value={(() => {
                  const simplified = displaySimplifiedStatus(wo.status);
                  return (
                    <div className="flex flex-wrap items-center gap-1">
                      <StatusBadge label={simplified} tone={simplifiedStatusTone(simplified)} />
                      {hasPendingCorrection && (
                        <StatusBadge label={NEEDS_UPDATE_LABEL} tone={NEEDS_UPDATE_TONE} />
                      )}
                    </div>
                  );
                })()} />
                {wo.maintenance_type ? <InfoLine label="Type" value={wo.maintenance_type} /> : null}
                {wo.ordered_by ? <InfoLine label="Requested by" value={wo.ordered_by} /> : null}
                <InfoLine label="Entered into System" value={formatDateValue(wo.created_at)} />
                <InfoLine label={hasInternalTeam ? "Assigned Team" : "Technician"} value={assignedTeamText} />
                {wo.assets ? (
                  <InfoLine label="Asset" value="View profile" href={`/assets/${wo.asset_id}`} />
                ) : null}
              </dl>
            </section>
            <JobCardDatesSection dates={jobCardDates} timing={jobCardTiming} workerMinutes={laborSummary.total_minutes}
              workerTimeRecorded={laborSummary.workers.some((w) => w.status !== "Not Started" || w.manual_minutes > 0)}
            />
          </aside>
        </div>
        )}

        {/* ── Assignment & Work Time tab (Task 4) ──────────────────────────── */}
        {activeTab === "assignment" && (
        <div className="space-y-6">
            {/* Assignment (Job Card Detail Simplification Unit 8C).
                Read-only summary only — the actual Assign Work / Internal
                Team roster forms (WorkflowActions section="assignment",
                logic untouched) now live in the "Edit Assignment" modal
                instead of being permanently visible here. */}
            <section id="assignment" className="rounded-md border border-[#DDE2EA] bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <SectionHeader eyebrow="Who's doing the work" title="Assignment" icon={Users} />
                {canEditAssignmentNow ? (
                  <Link
                    href={`/maintenance/work-orders/${wo.id}?editAssignment=1&tab=assignment`}
                    className="inline-flex min-h-10 items-center justify-center rounded-md border border-[#E5E7EB] bg-white px-4 py-2 text-sm font-bold text-[#111827] transition hover:bg-gray-50"
                  >
                    Edit Assignment
                  </Link>
                ) : null}
              </div>
              <p className="mt-2 text-sm font-bold text-[#111827]">{assignmentSummaryText}</p>

              <div className="mt-5 space-y-4">
                {hasInternalTeam ? (
                  <div>
                    <InfoBlock label="Assignment type" value="Internal Team" />
                    <div className="mt-3 space-y-3">
                      {(["Supervisor", "Technician", "Helper/Labor"] as const).map((role) => {
                        const rows = wo.work_order_worker_assignments.filter((r) => r.worker_role === role);
                        if (rows.length === 0) return null;
                        return (
                          <div key={role}>
                            <p className="text-xs font-bold text-[#6B7280]">
                              {role === "Helper/Labor" ? "Helpers / Labor" : `${role}${rows.length > 1 ? "s" : ""}`}
                            </p>
                            <div className="mt-1 space-y-1.5">
                              {rows.map((r) => (
                                <div key={r.id} className="flex items-center justify-between rounded-md border border-[#E5E7EB] px-3 py-2 text-sm">
                                  <span className="font-semibold text-[#111827]">{r.worker_profiles.name}</span>
                                  {canViewCosts ? (
                                    <span className="text-[#4B5563]">{money(r.hourly_rate_snapshot)} KWD/hr</span>
                                  ) : null}
                                </div>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <p className="mt-3 text-xs text-[#9CA3AF]">
                      Assigned {formatDateTimeValue(wo.work_order_worker_assignments[0].assigned_at)} by{" "}
                      {wo.work_order_worker_assignments[0].profiles?.full_name ?? "System"}
                      {wo.work_order_worker_assignments[0].notes ? ` — ${wo.work_order_worker_assignments[0].notes}` : ""}
                    </p>
                  </div>
                ) : wo.work_order_assignments.length ? (
                  <div className="space-y-2">
                    {wo.work_order_assignments.map((a) => {
                      const isInternal = a.assignment_type === "INTERNAL_TECHNICIAN";
                      const isFreelancer = a.assignment_type === "FREELANCER";
                      const assignedAt = `Assigned ${formatDateTimeValue(a.assigned_at)} by ${actorName(a.assigned_by)}`;
                      const typeLabel = isInternal ? "Internal Technician" : isFreelancer ? "Freelancer" : "External Company";
                      if (isInternal) {
                        return (
                          <div key={a.id}>
                            <InfoBlock label="Assignment type" value={typeLabel} />
                            <div className="mt-2">
                              <RecordLine title={a.profiles?.full_name ?? "Unknown technician"} detail={assignedAt} />
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div key={a.id}>
                          <InfoBlock label="Assignment type" value={typeLabel} />
                          <div className="mt-2 rounded-md border border-[#E5E7EB] p-3 text-sm">
                            <p className="font-semibold text-[#111827]">{isFreelancer ? a.external_name : a.external_company}</p>
                            {a.external_contact_person ? <p className="text-[#4B5563]">Contact: {a.external_contact_person}</p> : null}
                            {a.external_trade ? <p className="text-[#4B5563]">Work type: {a.external_trade}</p> : null}
                            {a.external_phone ? <p className="text-[#4B5563]">Phone: {a.external_phone}</p> : null}
                            {canViewCosts && a.agreed_amount != null ? (
                              <p className="text-[#4B5563]">Agreed amount: {money(a.agreed_amount)} KWD</p>
                            ) : null}
                            {a.external_expected_visit_date ? (
                              <p className="text-[#4B5563]">
                                Expected visit: {new Date(a.external_expected_visit_date).toLocaleDateString("en-GB", { timeZone: "Asia/Kuwait" })}
                              </p>
                            ) : null}
                            {a.notes ? <p className="mt-1 text-xs text-[#9CA3AF]">{a.notes}</p> : null}
                            <p className="mt-1 text-xs text-[#9CA3AF]">{assignedAt}</p>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-3 rounded-md border border-dashed border-[#E5E7EB] bg-[#F9FAFB] py-8 text-center">
                    <p className="text-sm text-[#6B7280]">No workers assigned yet.</p>
                    {canEditAssignmentNow ? (
                      <Link
                        href={`/maintenance/work-orders/${wo.id}?editAssignment=1&tab=assignment`}
                        className="inline-flex items-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-red-700"
                      >
                        <Users className="h-4 w-4" aria-hidden /> Assign Workers
                      </Link>
                    ) : null}
                  </div>
                )}
              </div>
            </section>

            {/* Work Time Tracking (Work Session Time Tracking and Labor
                Cost Calculation Unit 8, Task 6) — its own section, separate
                from Assignment above (which is about who's assigned, not
                time actually worked). Notes/labor records that used to sit
                in a "Technician Work" section here now live collapsed
                inside Overview above (Premium Redesign Unit 8C.2, Task 4). */}
            <WorkTimeTracking
              workOrderId={wo.id}
              summary={canViewCosts ? laborSummary : withoutLaborCosts(laborSummary)}
              canManageSessions={canManageWorkSessions}
              isManager={isManagerRoleForSessions}
              closureRequested={wo.status === "Closure Requested"}
              canViewCosts={canViewCosts}
              canAssign={hasPermission(context, "work_orders.assign") || context.role?.slug === "super_admin"}
              // Total Estimated Worker Hours = sum of the on-team workers'
              // own estimates (saved figure only as a fallback; a Closed card
              // keeps its saved figure) — see deriveEstimatedTotalHours.
              estimatedTotalHours={estimatedTotal.hours}
              estimatedTotalNote={historicalEstimateNote(estimatedTotal)}
              jobCardNumber={wo.work_order_number}
              corrections={timeCorrections}
              canRequestCorrection={canRequestTimeCorrection(context)}
              canReviewCorrections={canReviewTimeCorrection(context)}
            />
        </div>
        )}

        {/* ── Materials tab (Task 5) ───────────────────────────────────────── */}
        {activeTab === "materials" && (
        <div className="space-y-6">
            {/* Materials (Job Card Detail Simplification Unit 8C:
                summary cards + one clear Action per row; "Record material
                used" moved into a modal instead of an always-visible form). */}
            <section id="parts" className="rounded-md border border-[#DDE2EA] bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <SectionHeader eyebrow="Materials" title="Materials" icon={PackageSearch} />
                <div className="flex flex-wrap items-center gap-2">
                {materialsIncomplete && requestStep === "process" && canProcessMaterials ? (
                  <ProcessMaterialsButton
                    workOrderId={wo.id}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e]"
                  />
                ) : null}
                {jobCardEditable ? (
                  <Link
                    href={`/maintenance/work-orders/${wo.id}/edit?tab=materials`}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-4 py-2 text-sm font-bold text-[#111827] transition hover:bg-gray-50"
                  >
                    Edit Materials
                  </Link>
                ) : null}
                {/* Premium Job Card Detail Page Redesign Unit 8C.2, Task
                    12: red is reserved for a true call-to-action —
                    "View Materials" is navigation to a record that already
                    exists, not a new action, so it gets the neutral
                    secondary style instead of competing with Next Action's
                    red buttons for attention. */}
                {canCreatePartsRequest && !["Closed", "Cancelled", "Rejected"].includes(wo.status) ? (
                  <Link
                    href={materialsButtonHref}
                    className={
                      materialsButtonLabel === "View Materials" || jobCardEditable
                        ? "inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-4 py-2 text-sm font-bold text-[#111827] transition hover:bg-gray-50"
                        : "inline-flex items-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e]"
                    }
                  >
                    <PackageSearch className="h-4 w-4" aria-hidden="true" />
                    {materialsButtonLabel}
                  </Link>
                ) : null}
                </div>
              </div>

              <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <MetricCard label="Required items" value={wo.work_order_required_parts.length} icon={PackageSearch} tone="blue" />
                <MetricCard
                  label="Issued items"
                  value={materialFulfillment.filter((f) => f.status === "fulfilled").length}
                  icon={CheckCircle2}
                  tone="green"
                />
                <MetricCard
                  label="Remaining items"
                  value={materialFulfillment.filter((f) => f.remaining_qty > 0).length}
                  icon={AlertTriangle}
                  tone={materialsIncomplete ? "amber" : "green"}
                />
                <MetricCard
                  label="Open material requests"
                  value={openPartsRequests}
                  icon={PackageSearch}
                  tone={openPartsRequests ? "amber" : "green"}
                />
              </div>

              {wo.work_order_required_parts.length > 0 ? (
                <div className="mt-5">
                  <p className="mb-2 text-xs font-black uppercase tracking-wide text-[#4B5563]">
                    Required materials — Required / Issued / Shortage
                  </p>
                  <Table
                    columns={["Material", "Required", "Issued", "Remaining", "Available now", "Status", "Action"]}
                    rows={wo.work_order_required_parts.map((row) => {
                      // Manual material / outside service: typed on the Job
                      // Card, not an Inventory item — no stock figures and no
                      // Issue / Receive / Request action.
                      if (isManualEntry(row.entry_type)) {
                        return [
                          <div key="mat">
                            <p className="font-semibold text-[#111827]">{row.description}</p>
                            <p className="text-xs text-[#9CA3AF]">-</p>
                            {row.notes ? <p className="text-xs text-[#6B7280]">{row.notes}</p> : null}
                            {materialCostNote(row.id, row.unit_of_measure, row.estimated_unit_cost, Number(row.quantity_required), null)}
                          </div>,
                          `${Number(row.quantity_required)} ${row.unit_of_measure}`,
                          "—",
                          "—",
                          "—",
                          <div key="status" className="space-y-1">
                            <StatusBadge label="Manual entry" tone="gray" />
                            <p className="text-[11px] text-[#6B7280]">Not an Inventory item</p>
                          </div>,
                          <span key="action" className="text-[#9CA3AF]">—</span>,
                        ];
                      }
                      const f = fulfillmentByRowId.get(row.id) ?? null;
                      const unit = row.unit_of_measure;
                      const requiredQty = f?.required_qty ?? Number(row.quantity_required);
                      const issuedQty = f?.issued_qty ?? 0;
                      const remainingQty = f?.remaining_qty ?? requiredQty;
                      const availableNow = f?.available_now ?? 0;
                      const shortageQty = f?.shortage_qty ?? 0;
                      const status = f?.status ?? "needs_receiving";
                      // Unit 10G.14, Task 8 — canIssueRow covers both
                      // ready_to_issue (available_now >= remainingQty) and
                      // partial_available (0 < available_now < remainingQty);
                      // the label below distinguishes the two ("Issue
                      // Material" vs "Issue Available") without changing
                      // which rows the button appears on.
                      const canIssueRow = canIssueFromJobCard && remainingQty > 0 && availableNow > 0 && requestFacts?.returned == null;
                      const issueHref = `/store/offline-inventory?issueMaterial=${encodeURIComponent(
                        buildBalanceKey({ part_id: row.part_id, manual_material_name: row.part_id ? null : row.description, unit })
                      )}&workOrder=${wo.id}`;

                      return [
                        <div key="mat">
                          <p className="font-semibold text-[#111827]">{row.description}</p>
                          <p className="text-xs text-[#9CA3AF]">{row.part_number ?? "-"}</p>
                          {materialCostNote(row.id, unit, row.estimated_unit_cost, requiredQty, issuedQty > 0 ? null : row.inventory_material_key)}
                        </div>,
                        `${requiredQty} ${unit}`,
                        `${issuedQty} ${unit}`,
                        `${remainingQty} ${unit}`,
                        `${availableNow} ${unit}`,
                        <div key="status" className="space-y-1">
                          <StatusBadge
                            label={
                              status === "fulfilled" ? "Fully Issued"
                              : status === "partial_available" ? "Partially Available"
                              : status === "needs_receiving" ? "Needs Receiving"
                              : "Ready to Issue"
                            }
                            tone={
                              status === "fulfilled" ? "green"
                              : status === "partial_available" ? "amber"
                              : status === "needs_receiving" ? "red"
                              : "blue"
                            }
                          />
                          {shortageQty > 0 && (
                            <p className="text-[11px] font-semibold text-[#B45309]">
                              {stockNeedText({ available_now: availableNow, shortage_qty: shortageQty })}
                            </p>
                          )}
                        </div>,
                        <div key="action" className="flex flex-wrap items-center gap-1.5">
                          {/* Premium Job Card Detail Page Redesign Unit
                              8C.2, Task 8/12: small pill buttons instead of
                              bare text links — Issue/Receive/Request stay
                              the one red call-to-action per row; View
                              Request is neutral (navigation only); Fulfilled
                              is a plain green label, not a link. Unit
                              10G.14, Task 8: rebuilt as ONE mutually-
                              exclusive primary action (matching the original
                              ternary chain's behavior exactly) plus an
                              optional second "Receive Shortage" pill only
                              for a partial_available row with an open
                              request — issuing the available portion alone
                              doesn't cover the remaining shortage. */}
                          {canIssueRow ? (
                            <Link
                              href={issueHref}
                              className="inline-flex items-center rounded-md bg-[#ED1C24] px-2.5 py-1 text-[11px] font-bold text-white transition hover:bg-[#c8181e]"
                            >
                              {status === "partial_available" ? "Issue Available" : "Issue Material"}
                            </Link>
                          ) : remainingQty > 0 && activeMaterialsRequest && requestStep === "receive" ? (
                            <Link
                              href={materialsButtonHref}
                              className="inline-flex items-center rounded-md bg-[#ED1C24] px-2.5 py-1 text-[11px] font-bold text-white transition hover:bg-[#c8181e]"
                            >
                              Receive Materials
                            </Link>
                          ) : remainingQty > 0 && canCreatePartsRequest && !activeMaterialsRequest ? (
                            <Link
                              href={`/store/parts-requests/new?repair_order_id=${wo.id}`}
                              className="inline-flex items-center rounded-md bg-[#ED1C24] px-2.5 py-1 text-[11px] font-bold text-white transition hover:bg-[#c8181e]"
                            >
                              Request Materials for This Job
                            </Link>
                          ) : activeMaterialsRequest ? (
                            <Link
                              href={materialsButtonHref}
                              className="inline-flex items-center rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1 text-[11px] font-bold text-[#4B5563] transition hover:bg-gray-50"
                            >
                              View Request
                            </Link>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-md bg-green-50 px-2.5 py-1 text-[11px] font-bold text-green-700">
                              <CheckCircle2 className="h-3 w-3" aria-hidden="true" /> Fulfilled
                            </span>
                          )}
                          {canIssueRow && status === "partial_available" && (activeMaterialsRequest || canCreatePartsRequest) ? (
                            <Link
                              href={materialsButtonHref}
                              className="inline-flex items-center rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1 text-[11px] font-bold text-[#4B5563] transition hover:bg-gray-50"
                            >
                              {shortageLabel}
                            </Link>
                          ) : null}
                        </div>,
                      ];
                    })}
                    empty=""
                  />
                  {materialCostSummary ? (
                    <div className="mt-2 space-y-1">
                      <p className="text-sm font-bold text-[#111827]">Material Cost (saved prices): {kwd(materialCostSummary.materialCostTotal)}</p>
                      {materialCostSummary.hasUnpricedMaterial ? (
                        <p className="text-xs font-semibold text-amber-700">{MISSING_MATERIAL_COST_WARNING}</p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {wo.work_order_materials.length ? (
                <details className="mt-5">
                  <summary className="cursor-pointer select-none text-xs font-black uppercase tracking-wide text-[#4B5563]">
                    Materials used ({wo.work_order_materials.length})
                  </summary>
                  <div className="mt-2">
                    <Table
                      columns={
                        canViewCosts
                          ? ["Material", "Part no.", "SS rec", "Qty", "Amount (KWD)"]
                          : ["Material", "Part no.", "SS rec", "Qty"]
                      }
                      rows={wo.work_order_materials.map((row) =>
                        canViewCosts
                          ? [
                              row.material_name,
                              row.part_number ?? row.parts?.part_number ?? "-",
                              row.ss_rec_code ?? row.parts?.ss_rec_code ?? "-",
                              displayValue(row.quantity),
                              money(row.amount),
                            ]
                          : [
                              row.material_name,
                              row.part_number ?? row.parts?.part_number ?? "-",
                              row.ss_rec_code ?? row.parts?.ss_rec_code ?? "-",
                              displayValue(row.quantity),
                            ]
                      )}
                      empty="No material rows recorded."
                    />
                  </div>
                </details>
              ) : null}

              {canManage && !["Closed", "Cancelled", "Rejected"].includes(wo.status) ? (
                <div className="mt-5">
                  <Link
                    href={`/maintenance/work-orders/${wo.id}?recordMaterial=1&tab=materials`}
                    className="inline-flex min-h-10 items-center justify-center rounded-md border border-[#E5E7EB] bg-white px-4 py-2 text-sm font-bold text-[#111827] transition hover:bg-gray-50"
                  >
                    Record Material Used
                  </Link>
                </div>
              ) : null}

              <div className="mt-5 space-y-3">
                {wo.parts_requests.length ? (
                  wo.parts_requests.map((request) => (
                    <Link
                      key={request.id}
                      href={`/store/parts-requests/${request.id}`}
                      className="block rounded-md border border-[#E5E7EB] p-4 transition hover:border-[#ED1C24]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <p className="font-black text-[#111827]">{request.parts_request_number ?? "Materials Request"}</p>
                          <p className="mt-1 text-sm text-[#4B5563]">
                            {request.remarks || "No remarks"} — {request.parts_request_items.length} items
                          </p>
                        </div>
                        <StatusBadge
                          label={displayPartsRequestStatus(request.status)}
                          tone={partsRequestStatusTone(request.status)}
                        />
                      </div>
                    </Link>
                  ))
                ) : (
                  <div className="flex flex-col items-center gap-3 py-6 text-center">
                    <p className="text-sm font-semibold text-[#111827]">No materials requested yet.</p>
                    <p className="text-xs text-[#4B5563]">
                      {jobCardEditable ? "Material already in stock? Use Edit Materials above. Request materials only when they still have to be received." : "Request materials for this job card."}
                    </p>
                    {canCreatePartsRequest && !["Closed", "Cancelled", "Rejected"].includes(wo.status) ? (
                      <Link
                        href={`/store/parts-requests/new?repair_order_id=${wo.id}`}
                        className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-[#D1D5DB] bg-white px-4 py-2 text-sm font-bold text-[#111827] transition hover:bg-gray-50"
                      >
                        <PackageSearch className="h-4 w-4" aria-hidden="true" />
                        Request Materials for This Job
                      </Link>
                    ) : null}
                  </div>
                )}
              </div>
            </section>
        </div>
        )}

        {/* ── Attachments tab (Task 6) ─────────────────────────────────────── */}
        {activeTab === "attachments" && (
        <div className="space-y-6">
            <section id="attachments" className="rounded-md border border-[#DDE2EA] bg-white p-5 shadow-sm">
              <SectionHeader eyebrow="Files" title="Attachments" icon={Paperclip} />

              {/* File list */}
              <div className="mt-5">
                {signedAttachments.length > 0 ? (
                  <div className="divide-y divide-[#E5E7EB]">
                    {signedAttachments.map((file) => {
                      const isPhoto = file.contentType.startsWith("image/");
                      return (
                        <div
                          key={file.id}
                          className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="flex items-start gap-3 min-w-0">
                            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-gray-100 text-[#111827]">
                              <Paperclip className="h-4 w-4" aria-hidden="true" />
                            </span>
                            <div className="min-w-0">
                              <p className="text-sm font-bold text-[#111827]">{file.label}</p>
                              <p className="truncate text-sm text-[#4B5563]">{file.fileName}</p>
                              <p className="mt-0.5 text-xs text-[#9CA3AF]">
                                {isPhoto ? "Photo" : "Document"} · Uploaded by {file.uploadedByName} · {file.createdAt.slice(0, 10)}
                              </p>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-3">
                            {file.signedUrl ? (
                              <>
                                <Link className="text-sm font-bold text-[#ED1C24] hover:underline" href={file.signedUrl} target="_blank">
                                  View
                                </Link>
                                <Link className="text-sm font-bold text-[#4B5563] hover:underline" href={`${file.signedUrl}?download=1`} download>
                                  Download
                                </Link>
                              </>
                            ) : (
                              <span className="text-sm text-[#9CA3AF]">Access restricted</span>
                            )}
                            {canDeleteFiles && (
                              <form action={deleteWorkOrderAttachmentAction}>
                                <input type="hidden" name="attachment_id" value={file.id} />
                                <input type="hidden" name="work_order_id" value={wo.id} />
                                <input type="hidden" name="return_to" value={`/maintenance/work-orders/${wo.id}?tab=attachments`} />
                                <button type="submit" className="text-sm text-red-500 hover:text-red-700 hover:underline">
                                  Delete
                                </button>
                              </form>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-sm text-[#4B5563]">No files uploaded yet.</p>
                )}
              </div>

              {/* Upload forms */}
              {canUploadFiles && (
                <div className="mt-5 space-y-4 border-t border-[#E5E7EB] pt-4">
                  <RecordUpload kind="job" parent={wo.id} categories={JOB_CARD_ATTACHMENT_CATEGORIES} />
                </div>
              )}
            </section>
        </div>
        )}

        {/* ── Closure tab (Task 7) ─────────────────────────────────────────── */}
        {activeTab === "closure" && (
        <div className="space-y-6">
            {/* Closure panel (Job Card Detail Simplification Unit 8C).
                Readiness summary computed read-only from the same data used
                elsewhere on this page (materialFulfillment/parts_requests/
                laborSummary) — never calls the backend guards directly, just
                mirrors their conditions so Data Entry/Manager can see *why*
                before attempting an action that would otherwise fail. The
                actual Request Closure / Approve Closure / Close Job Card
                forms (WorkflowActions section="closure") are unchanged. */}
            <section id="closure-panel" className="rounded-md border border-[#DDE2EA] bg-white p-5 shadow-sm">
              <SectionHeader eyebrow="Wrap-up" title="Closure" icon={CheckCircle2} />
              <div className="mt-4">
                <StatusBadge label={closureChip.label} tone={closureChip.tone} />
                {wo.status === "Closed" ? (
                  <>
                    <p className="mt-3 text-sm text-[#4B5563]">This Job Card is closed.</p>
                    {/* Task 7 — closed date/closed by, when available. Reuses
                        wo.approvals (already loaded by the existing Prisma
                        include for this page — no new query) exactly the way
                        Unit 10E's Closed Job Cards modal resolves the same
                        fact from the same table. */}
                    {closedApproval ? (
                      <p className="mt-1 text-xs text-[#6B7280]">
                        Closed {formatDateTimeValue(closedApproval.decided_at)}
                        {closedApproval.decided_by ? ` by ${actorName(closedApproval.decided_by)}` : ""}
                      </p>
                    ) : null}
                  </>
                ) : closureReady || wo.status === "Closure Requested" ? (
                  // A request already sent stays "waiting for approval" even
                  // if it predates the workers / materials confirmation rule —
                  // the Manager decides it as before.
                  <p className="mt-3 text-sm text-[#4B5563]">
                    {wo.status === "Closure Requested"
                      ? "Closure has been requested and is waiting for Manager approval."
                      : "This Job Card is ready for closure."}
                  </p>
                ) : (
                  <div className="mt-3">
                    <p className="text-sm font-bold text-[#111827]">Not ready for closure yet:</p>
                    <ul className="mt-1 list-inside list-disc text-sm text-[#4B5563]">
                      {closureBlockers.map((reason) => (
                        <li key={reason}>{reason}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {/* Workers / materials: confirmed not required, or missing
                    with the existing Assign Workers / Job Card Materials
                    Request flows and Not Required. */}
                {requirements.workersConfirmation || requirements.materialsConfirmation || (wo.status !== "Closed" && !requirements.ready) ? (
                  <div className="mt-3 space-y-2">
                    {requirements.workersConfirmation ? (
                      <NotRequiredNote label="No Workers Required" confirmation={requirements.workersConfirmation} />
                    ) : null}
                    {requirements.materialsConfirmation ? (
                      <NotRequiredNote label="No Materials Required" confirmation={requirements.materialsConfirmation} />
                    ) : null}
                    {requirements.workers === "missing" && wo.status !== "Closed" && wo.status !== "Closure Requested" ? (
                      <div className="flex flex-wrap items-center gap-2 rounded-md border border-[#E5E7EB] p-2.5">
                        <span className="mr-auto text-sm font-bold text-[#111827]">No workers assigned</span>
                        {canEditAssignmentNow ? (
                          <Link
                            href={`/maintenance/work-orders/${wo.id}?editAssignment=1&tab=assignment`}
                            className="inline-flex min-h-9 items-center rounded-md bg-[#ED1C24] px-3 py-1.5 text-xs font-bold text-white transition hover:bg-[#c8181e]"
                          >
                            Assign Workers
                          </Link>
                        ) : null}
                        {canConfirmRequirements ? (
                          <NotRequiredButton
                            workOrderId={wo.id}
                            requirement="workers"
                            className="inline-flex min-h-9 items-center rounded-md border border-[#D1D5DB] bg-white px-3 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
                          />
                        ) : null}
                      </div>
                    ) : null}
                    {requirements.materials === "missing" && wo.status !== "Closed" && wo.status !== "Closure Requested" ? (
                      <div className="flex flex-wrap items-center gap-2 rounded-md border border-[#E5E7EB] p-2.5">
                        <span className="mr-auto text-sm font-bold text-[#111827]">No materials added</span>
                        {addMaterialsHref ? (
                          <Link
                            href={addMaterialsHref}
                            className="inline-flex min-h-9 items-center rounded-md bg-[#ED1C24] px-3 py-1.5 text-xs font-bold text-white transition hover:bg-[#c8181e]"
                          >
                            Add Materials
                          </Link>
                        ) : null}
                        {canConfirmRequirements ? (
                          <NotRequiredButton
                            workOrderId={wo.id}
                            requirement="materials"
                            className="inline-flex min-h-9 items-center rounded-md border border-[#D1D5DB] bg-white px-3 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
                          />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <div className="mt-4 border-t border-[#E5E7EB] pt-4">
                {closureReady || wo.status === "Closure Requested" ? (
                  <div className="space-y-4">
                    {/* Manager Closure Navigation and Detail Approval Flow
                        Unit 10G.28, Task 3/4/5: same "Review & Approve
                        Closure" entry point as the Next Action panel above,
                        also reachable directly from this tab. hideApproveClosureForm
                        below suppresses WorkflowActions' own one-click
                        Approve Closure form so there is exactly one way to
                        approve a closure request on this page, and it
                        always goes through the Closure Review modal. */}
                    {wo.status === "Closure Requested" && isManagerRoleForSessions ? (
                      <ReviewApproveClosureButton
                        workOrderId={wo.id}
                        className="inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e] sm:w-auto"
                      />
                    ) : null}
                    <AttachmentDecision parent={wo.id}>
                    <WorkflowActions
                      section="closure"
                      closureReturned={closureReturn !== null}
                      timeFingerprint={timeFingerprint}
                      workCompletedEntry={suggestedWorkCompleted(jobCardTiming)}
                      workCompletedHelpText={workCompletedHelp(jobCardTiming)}
                      workOrderId={wo.id}
                      status={wo.status}
                      context={context}
                      currentAssignment={currentAssignment}
                      activeMaterialsRequest={
                        activeMaterialsRequest
                          ? { id: activeMaterialsRequest.id, number: activeMaterialsRequest.parts_request_number, status: activeMaterialsRequest.status, version: requestFacts?.version }
                          : null
                      }
                      hasPendingCorrection={hasPendingCorrection}
                      hideApproveClosureForm={wo.status === "Closure Requested" && isManagerRoleForSessions}
                    />
                    </AttachmentDecision>
                  </div>
                ) : (
                  // Premium Job Card Detail Page Redesign Unit 8C.2, Task 9:
                  // a visibly disabled button (not just absent) so it's
                  // obvious closure is blocked, not just not-yet-offered —
                  // the reasons are already listed above.
                  <div>
                    <button
                      type="button"
                      disabled
                      aria-disabled="true"
                      className="inline-flex min-h-10 w-full cursor-not-allowed items-center justify-center rounded-md border border-[#E5E7EB] bg-[#F3F4F6] px-4 py-2 text-sm font-bold text-[#9CA3AF] sm:w-auto"
                    >
                      {closureReturn ? "Submit for Closure Again" : "Request Closure"}
                    </button>
                    <p className="mt-2 text-xs text-[#9CA3AF]">Resolve the items above to unlock closure actions.</p>
                  </div>
                )}
              </div>
            </section>
        </div>
        )}

        {/* ── History tab (Task 8) — Activity Timeline + System Audit ─────── */}
        {activeTab === "history" && (
        <div className="space-y-6">
        <section id="timeline" className="overflow-hidden rounded-md border border-[#DDE2EA] bg-white shadow-sm">
          <details open>
            <summary className="flex cursor-pointer select-none items-center gap-3 p-5 hover:bg-gray-50">
              <div className="rounded-md bg-[#111827] p-2 text-white">
                <History className="h-4 w-4" aria-hidden="true" />
              </div>
              <div>
                <p className="text-xs font-black uppercase tracking-wide text-[#ED1C24]">History</p>
                <h2 className="text-lg font-black text-[#111827]">Activity Timeline</h2>
              </div>
            </summary>
            <div className="space-y-3 border-t border-[#E5E7EB] p-5">
              {timeline.length ? (
                timeline.map((item) => (
                  <div
                    key={item.id}
                    className="grid gap-3 rounded-md border border-[#E5E7EB] p-4 md:grid-cols-[9rem_minmax(0,1fr)]"
                  >
                    <div>
                      <StatusBadge label={item.label} tone={item.tone} />
                      <p className="mt-2 text-xs font-semibold text-[#4B5563]">
                        {formatDateTimeValue(item.at)}
                      </p>
                    </div>
                    <div>
                      <p className="font-black text-[#111827]">{item.title}</p>
                      <p className="mt-1 text-sm leading-6 text-[#4B5563]">{item.detail}</p>
                      <p className="mt-2 text-xs font-bold text-[#4B5563]">{item.actor || "System"}</p>
                    </div>
                  </div>
                ))
              ) : (
                <EmptyState
                  title="No activity recorded yet."
                  message="Status changes, technician assignments, materials requests, uploads, and work updates will appear here."
                />
              )}
            </div>
          </details>

          {canManage && systemAuditLogs.length > 0 ? (
            <details className="border-t border-[#E5E7EB]">
              <summary className="flex cursor-pointer select-none items-center gap-2 p-5 hover:bg-gray-50">
                <div>
                  <p className="text-xs font-black uppercase tracking-wide text-[#4B5563]">System Audit</p>
                  <h3 className="text-base font-black text-[#111827]">
                    Audit Details ({systemAuditLogs.length} records)
                  </h3>
                </div>
              </summary>
              <div className="space-y-2 border-t border-[#E5E7EB] p-5">
                {systemAuditLogs.slice(0, 15).map((log) => (
                  <RecordLine
                    key={log.id}
                    title={log.action}
                    detail={log.summary}
                    meta={`${actorName(log.actor_id)} — ${formatDateTimeValue(log.created_at)}`}
                  />
                ))}
              </div>
            </details>
          ) : null}
        </section>
        </div>
        )}
      </div>

      {/* Job Card Detail Simplification Unit 8C — Edit Assignment modal.
          Opens via ?editAssignment=1 (same pattern as the Materials
          Requests page's "New Materials Request" modal). Renders the exact
          same forms/gates as before (WorkflowActions section="assignment"),
          just relocated out of the always-visible sidebar. */}
      {editAssignmentData ? (
        <LargeFormModal
          title="Edit Assignment"
          subtitle={EDIT_ASSIGNMENT_SUBTITLE}
          closeHref={`/maintenance/work-orders/${wo.id}?tab=assignment`}
        >
          <EditAssignmentForm {...editAssignmentData} closeHref={`/maintenance/work-orders/${wo.id}?tab=assignment`} />
        </LargeFormModal>
      ) : null}

      {/* Job Card Detail Simplification Unit 8C — Record Material Used
          modal. Same addWorkOrderMaterialAction form/fields as before, just
          no longer permanently visible inline in the Materials section. */}
      {showRecordMaterial && (
        <LargeFormModal
          title="Record Material Used"
          subtitle="Log a material consumed on this Job Card."
          closeHref={`/maintenance/work-orders/${wo.id}?tab=materials`}
        >
          <form action={addWorkOrderMaterialAction} className="space-y-4">
            <input type="hidden" name="work_order_id" value={wo.id} />
            <div>
              <label className="mb-1 block text-xs font-semibold text-[#4B5563]">Material *</label>
              <input
                name="material_name"
                type="text"
                required
                placeholder="e.g. oil filter…"
                className="focus-ring w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm"
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold text-[#4B5563]">Part No.</label>
                <input
                  name="part_number_free"
                  type="text"
                  placeholder="optional"
                  className="focus-ring w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-[#4B5563]">Quantity *</label>
                <input
                  type="number"
                  name="quantity"
                  min="0.01"
                  step="0.01"
                  required
                  placeholder="0"
                  className="focus-ring w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm"
                />
              </div>
            </div>
            <Button type="submit" className="w-full sm:w-auto">Record</Button>
          </form>
        </LargeFormModal>
      )}
    </>
  );
}

// ── Timeline builder ──────────────────────────────────────────────────────────

// Maintenance Workflow Redesign Unit 7 — statuses reachable under the
// simplified model. Any work_order_status_history row whose to_status falls
// outside this set is pre-redesign history with no matching semantic audit
// log action (Task 6) — shown as a neutral "Legacy status update" fallback
// instead of guessing at a clean title for it.
const NEW_JOB_CARD_STATUSES = new Set([
  "Created", "Under Review", "Approved", "Waiting Materials", "Partially Issued",
  "Materials Issued", "Assigned", "In Progress", "Closed"
]);

function metaGet(metadata: unknown, key: string): string | undefined {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const value = (metadata as Record<string, unknown>)[key];
    if (value === null || value === undefined || value === "") return undefined;
    return String(value);
  }
  return undefined;
}

type AuditLogRow = { id: string; action: string; summary: string; created_at: Date; actor_id: string | null; entity_id: string | null; metadata: unknown };
type OfflineMovementRow = {
  id: string;
  movement_type: string;
  quantity: Prisma.Decimal | number;
  unit: string;
  manual_material_name: string | null;
  counterparty: string | null;
  parts_request_id: string | null;
  created_by: string;
  created_at: Date;
};

/**
 * Builds the staff-facing Activity Timeline. Job Card lifecycle events
 * (submit/review/correction/approve/start/close) come primarily from
 * audit_logs (entity_type="work_order") rather than work_order_status_history,
 * because Unit 4's no-op review/correction actions never change status (so
 * they never produce a status_history row at all — audit_logs is the only
 * record of them) and because audit_logs carries the actual human-entered
 * comments/reasons, while the DB trigger only writes a generic "Status
 * updated" note. Materials Request and Offline Inventory activity from every
 * linked request appear inline (Task 4/5) — Job Card is the parent, so its
 * timeline is the one place staff need to look.
 */
function buildTimeline(
  wo: WorkOrderControl,
  auditLogs: AuditLogRow[],
  partsRequestAuditLogs: AuditLogRow[],
  offlineMovements: OfflineMovementRow[],
  actorName: (id?: string | null) => string
): TimelineItem[] {
  const items: TimelineItem[] = [
    {
      id: `created-${wo.id}`,
      at: wo.created_at,
      title: "Job Card created",
      detail: wo.operator_complaint || wo.description_of_work || "Job Card created.",
      actor: actorName(wo.created_by),
      tone: "blue",
      label: "Job Card",
    },
  ];

  // ── Job Card lifecycle (submit/review/correction/approve/start/close) ──────
  for (const log of auditLogs) {
    const entry = jobCardAuditEntry(log, actorName);
    if (entry) items.push(entry);
  }

  // ── Legacy fallback for pre-redesign status history ─────────────────────────
  for (const item of wo.work_order_status_history) {
    if (NEW_JOB_CARD_STATUSES.has(item.to_status)) continue; // covered by a semantic audit entry above
    items.push({
      id: `status-legacy-${item.id}`,
      at: item.changed_at,
      title: "Legacy status update",
      detail: item.from_status ? `${item.from_status} → ${item.to_status}` : item.to_status,
      actor: actorName(item.changed_by),
      tone: "gray",
      label: "Job Card",
    });
  }

  // ── Assignment (current assignment only — reassignment replaces the row) ───
  for (const item of wo.work_order_assignments) {
    const { assigneeName, typeLabel } = describeAssignee(item);
    items.push({
      id: `assignment-${item.id}`,
      at: item.assigned_at,
      title: `Assigned to ${assigneeName} (${typeLabel})`,
      detail: item.notes || "Assignment recorded.",
      actor: actorName(item.assigned_by),
      tone: "blue",
      label: "Assignment",
    });
  }

  // ── Work progress (technician notes) ────────────────────────────────────────
  for (const item of wo.work_order_technician_notes) {
    items.push({
      id: `tech-note-${item.id}`,
      at: item.created_at,
      title: `Work update by ${item.profiles.full_name}`,
      detail: `${displayValue(item.labor_hours)} labor hours. ${item.note}`,
      actor: item.profiles.full_name,
      tone: "gray",
      label: "Work Progress",
    });
  }

  // ── Materials Request lifecycle (every request linked to this Job Card) ────
  for (const pr of wo.parts_requests) {
    const itemSummary = pr.parts_request_items
      .slice(0, 3)
      .map((line) => `${line.description} (${displayValue(line.quantity_requested)})`)
      .join(", ");
    const requesterName =
      pr.profiles_parts_requests_requested_byToprofiles?.full_name ?? actorName(pr.requested_by ?? pr.created_by);

    items.push({
      id: `mr-created-${pr.id}`,
      at: pr.created_at,
      title: "Materials requested",
      detail: `${pr.parts_request_number ?? "Materials Request"}${itemSummary ? ` — ${itemSummary}` : ""}`,
      actor: requesterName,
      tone: "amber",
      label: "Materials",
    });

    for (const log of partsRequestAuditLogs.filter((l) => l.entity_id === pr.id)) {
      const entry = materialsRequestAuditEntry(log, pr.parts_request_number, actorName);
      if (entry) items.push(entry);
    }
  }

  // ── Offline Inventory Control movements linked to this Job Card ────────────
  const prNumberById = new Map(wo.parts_requests.map((pr) => [pr.id, pr.parts_request_number]));
  for (const item of offlineMovements) {
    const materialName = item.manual_material_name || "material";
    const prNumber = item.parts_request_id ? prNumberById.get(item.parts_request_id) : null;
    const linkedNote = prNumber ? ` (Materials Request ${prNumber})` : "";
    const qty = displayValue(item.quantity);

    if (item.movement_type === "RECEIVED") {
      items.push({
        id: `movement-${item.id}`,
        at: item.created_at,
        title: "Materials received",
        detail: `${materialName} — quantity ${qty} ${item.unit}${item.counterparty ? ` from ${item.counterparty}` : ""}${linkedNote}`,
        actor: actorName(item.created_by),
        tone: "blue",
        label: "Movement History",
      });
    } else if (item.movement_type === "ISSUED") {
      items.push({
        id: `movement-${item.id}`,
        at: item.created_at,
        title: "Materials issued",
        detail: `${materialName} — quantity ${qty} ${item.unit}${item.counterparty ? ` to ${item.counterparty}` : ""}${linkedNote}`,
        actor: actorName(item.created_by),
        tone: "green",
        label: "Movement History",
      });
    } else {
      // RETURNED / ADJUSTMENT — not currently produced by any workflow action
      // linked to a Job Card, kept for defensive completeness (Task 5).
      items.push({
        id: `movement-${item.id}`,
        at: item.created_at,
        title: `${item.movement_type.charAt(0)}${item.movement_type.slice(1).toLowerCase()} recorded`,
        detail: `${materialName} — quantity ${qty} ${item.unit}${linkedNote}`,
        actor: actorName(item.created_by),
        tone: "gray",
        label: "Movement History",
      });
    }
  }

  // ── Attachments ──────────────────────────────────────────────────────────────
  for (const item of wo.work_order_attachments) {
    items.push({
      id: `attachment-${item.id}`,
      at: item.created_at,
      title: `${item.attachment_type} uploaded`,
      detail: item.file_name,
      actor: actorName(item.uploaded_by),
      tone: "gray",
      label: "Attachment",
    });
  }

  return items.sort(
    (a, b) => new Date(b.at ?? 0).getTime() - new Date(a.at ?? 0).getTime()
  );
}

// Maps a Job Card-scoped audit_logs row to a clean timeline entry, or
// returns null to leave it in System Audit only (creation/edit/assign/file
// actions are already represented by richer, dedicated entries above).
function jobCardAuditEntry(log: AuditLogRow, actorName: (id?: string | null) => string): TimelineItem | null {
  const actor = actorName(log.actor_id);
  switch (log.action) {
    case "work_order.submit":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Submitted for review",
        detail: "Sent to the Supervisor / Manager for review.", actor, tone: "amber", label: "Job Card",
      };
    // Simplified Workflow Correction Unit: the Engineer review step is
    // retired from the active workflow — Supervisor/Manager reviews
    // directly. This entry only renders for historical/legacy audit rows.
    case "work_order.review":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Reviewed and sent to Manager",
        detail: metaGet(log.metadata, "comments") ?? "Reviewed and sent to the Supervisor / Manager for approval.",
        actor, tone: "amber", label: "Review",
      };
    case "work_order.correction_requested":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Correction requested",
        detail: metaGet(log.metadata, "note") ?? "Correction requested.",
        actor, tone: "red", label: "Correction",
      };
    case "work_order.correction_responded":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Correction addressed",
        detail: metaGet(log.metadata, "response") ?? "Response submitted.",
        actor, tone: "amber", label: "Correction",
      };
    case "work_order.approve":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Approved by Maintenance Manager",
        detail: metaGet(log.metadata, "comments") ?? "Job Card approved.",
        actor, tone: "green", label: "Approval",
      };
    case "work_order.waiting_materials":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Waiting materials",
        detail: "Job Card is waiting for materials.", actor, tone: "amber", label: "Materials",
      };
    case "work_order.start":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Work started",
        detail: "Technician started work on this Job Card.", actor, tone: "blue", label: "Work Progress",
      };
    // Data Entry Job Card Progress Update and Close Action Unit: the generic
    // (non-technician) Start Work action — Data Entry/Engineer/Manager
    // marking progress after being informed work has started. Distinct from
    // work_order.start above so the wording never wrongly implies a
    // technician did it; the actor name already shows who really did.
    case "work_order.start_progress":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Work started",
        detail: metaGet(log.metadata, "note") ?? "Marked as In Progress.", actor, tone: "blue", label: "Work Progress",
      };
    // Technician Dashboard and My Jobs Workflow Alignment Unit Task 8: was
    // previously unmapped here (System Audit only) — a technician's work
    // update or photo upload never appeared in the friendly Activity
    // Timeline at all. work_order_technician_notes already has its own rich
    // timeline entry elsewhere in this file; this covers the audit action
    // itself so "photo uploaded" is visible even if that richer entry is
    // ever removed.
    case "work_order.technician_update":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Technician update added",
        detail: metaGet(log.metadata, "laborHours") ? `Labor hours logged: ${metaGet(log.metadata, "laborHours")}` : "Work update added by technician.",
        actor, tone: "gray", label: "Work Progress",
      };
    case "work_order.complete":
    case "work_order.external_completed":
    case "work_order.close":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Job Card closed",
        detail: metaGet(log.metadata, "comments") ?? metaGet(log.metadata, "notes") ?? "Job Card closed.",
        actor, tone: "green", label: "Closure",
      };
    // Approval Workflow Unit 4: Data Entry starting a Job Card directly (no
    // Manager approval before starting any more) and the new closure-request
    // flow — distinct action strings from work_order.start (technician's own
    // start) and work_order.close (Manager's direct close) so each keeps its
    // own accurate wording.
    case "work_order.activated":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Job Card started",
        detail: "Job Card started — now Active.", actor, tone: "blue", label: "Job Card",
      };
    case "work_order.closure_requested":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Closure requested",
        detail: metaGet(log.metadata, "note") ?? "Closure requested.",
        actor, tone: "amber", label: "Closure",
      };
    case "work_order.closure_approved":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Closure approved",
        detail: metaGet(log.metadata, "comments") ?? "Manager approved closing this Job Card.",
        actor, tone: "green", label: "Closure",
      };
    // Worker time single closure approval: the Manager's other decision.
    case "work_order.closure_returned":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Closure returned for correction",
        detail: metaGet(log.metadata, "note") ?? "The Manager returned the closure request.",
        actor, tone: "amber", label: "Closure",
      };
    case "work_order.manual_time_recorded":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: `Manual time saved — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: `${formatDurationMinutes(Number(metaGet(log.metadata, "actual_minutes") ?? 0))} entered. ${metaGet(log.metadata, "reason") ?? ""}`.trim(),
        actor, tone: "blue", label: "Time Tracking",
      };
    case "work_order.manual_time_changed":
    case "work_order.time_correction_recorded":
      return {
        id: `audit-${log.id}`, at: log.created_at,
        title: `${log.action === "work_order.manual_time_changed" ? "Manual time changed" : "Time corrected"} — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: `${formatDurationMinutes(Number(metaGet(log.metadata, "original_minutes") ?? metaGet(log.metadata, "original_duration_minutes") ?? 0))} → ${formatDurationMinutes(Number(metaGet(log.metadata, "corrected_minutes") ?? metaGet(log.metadata, "corrected_duration_minutes") ?? 0))}. ${metaGet(log.metadata, "reason") ?? ""}`.trim(),
        actor, tone: "blue", label: "Time Tracking",
      };
    // Work Session Time Tracking and Labor Cost Calculation Unit 8.
    case "work_order.work_session_started":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: `Work session started — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: "Started work.", actor, tone: "blue", label: "Time Tracking",
      };
    case "work_order.work_session_paused":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: `Work session paused — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: `${metaGet(log.metadata, "duration_minutes") ?? "0"} min recorded.`, actor, tone: "amber", label: "Time Tracking",
      };
    case "work_order.work_session_stopped":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: `Work session stopped — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: `${metaGet(log.metadata, "duration_minutes") ?? "0"} min recorded.`, actor, tone: "green", label: "Time Tracking",
      };
    case "work_order.work_session_manual_entry":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: `Manual time entry — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: `${metaGet(log.metadata, "duration_minutes") ?? "0"} min added.`, actor, tone: "gray", label: "Time Tracking",
      };
    case "work_order.work_session_edited":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: `Work session corrected — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: metaGet(log.metadata, "correctionReason") ?? "Session corrected by Manager.",
        actor, tone: "amber", label: "Time Tracking",
      };
    case "work_order.work_session_cancelled":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: `Work session cancelled — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: metaGet(log.metadata, "correctionReason") ?? "Session cancelled by Manager.",
        actor, tone: "red", label: "Time Tracking",
      };
    // Worker Time Corrections and Job Card Deletion Requests.
    case "work_order.time_correction_requested":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: `Time correction sent — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: `${metaGet(log.metadata, "original_duration_minutes") ?? "?"} min recorded → ${metaGet(log.metadata, "corrected_duration_minutes") ?? "?"} min corrected. ${metaGet(log.metadata, "reason") ?? ""}`.trim(),
        actor, tone: "amber", label: "Time Tracking",
      };
    case "work_order.time_correction_approved":
    case "work_order.time_correction_rejected":
      return {
        id: `audit-${log.id}`, at: log.created_at,
        title: `Time correction ${log.action.endsWith("approved") ? "approved" : "rejected"} — ${metaGet(log.metadata, "worker_name") ?? "worker"}`,
        detail: metaGet(log.metadata, "remarks") ?? (log.action.endsWith("approved") ? "Corrected time now used." : "Recorded time kept."),
        actor, tone: log.action.endsWith("approved") ? "green" : "red", label: "Time Tracking",
      };
    case "work_order.deletion_requested":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Delete requested",
        detail: metaGet(log.metadata, "reason") ?? "Request to delete this Job Card.", actor, tone: "red", label: "Job Card",
      };
    case "work_order.deletion_rejected":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Delete request rejected",
        detail: metaGet(log.metadata, "remarks") ?? "Job Card kept.", actor, tone: "gray", label: "Job Card",
      };
    // Edit Job Card: the field-level old → new values recorded by
    // upsertWorkOrderAction. Older edit rows (no recorded changes) and saves
    // that changed nothing stay in System Audit only.
    case "work_order.update": {
      const changes = readJobCardEditChanges(log.metadata);
      if (!changes.length) return null;
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Job Card details edited",
        detail: changes.map((c) => `${c.label}: ${c.from} → ${c.to}`).join("; "),
        actor, tone: "gray", label: "Edit",
      };
    }
    default:
      return null; // work_order.create/assign, file.upload — covered elsewhere or System Audit only
  }
}

// Maps a Materials Request-scoped audit_logs row to a clean timeline entry.
// parts_request.issue is intentionally skipped — the linked Offline Inventory
// movement(s) already show that action with the exact material/quantity, so
// including both would report the same real event twice.
function materialsRequestAuditEntry(
  log: AuditLogRow,
  requestNumber: string | null,
  actorName: (id?: string | null) => string
): TimelineItem | null {
  const label = requestNumber ?? "Materials Request";
  const actor = actorName(log.actor_id);
  switch (log.action) {
    case "parts_request.approve":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Materials Request approved",
        detail: `${label} approved.`, actor, tone: "green", label: "Materials",
      };
    case "parts_request.waiting_stock":
      return {
        id: `audit-${log.id}`, at: log.created_at, title: "Waiting stock",
        detail: `${label}: ${metaGet(log.metadata, "reason") ?? "waiting for stock."}`,
        actor, tone: "amber", label: "Materials",
      };
    default:
      return null; // create (own dedicated entry), edit, issue (see movements) — System Audit only
  }
}

function describeAssignee(item: WorkOrderControl["work_order_assignments"][number]): { assigneeName: string; typeLabel: string } {
  switch (item.assignment_type) {
    case "FREELANCER":
      return { assigneeName: item.external_name || "freelancer", typeLabel: "freelancer" };
    case "EXTERNAL_COMPANY":
      return { assigneeName: item.external_company || "external company", typeLabel: "third-party company" };
    case "OTHER":
      return { assigneeName: item.external_name || item.external_company || "assignee", typeLabel: "outside assignee" };
    default:
      return { assigneeName: item.profiles?.full_name ?? "technician", typeLabel: "internal technician" };
  }
}

// ── Sub-components ────────────────────────────────────────────────────────────

function SectionHeader({
  eyebrow,
  title,
  icon: Icon,
}: {
  eyebrow: string;
  title: string;
  icon: LucideIcon;
}) {
  return (
    <div className="flex items-start gap-3">
      <div className="rounded-md bg-[#111827] p-2 text-white">
        <Icon className="h-4 w-4" aria-hidden="true" />
      </div>
      <div>
        <p className="text-xs font-black uppercase tracking-wide text-[#ED1C24]">{eyebrow}</p>
        <h2 className="mt-1 text-lg font-black text-[#111827]">{title}</h2>
      </div>
    </div>
  );
}

function MetricCard({
  label,
  value,
  icon: Icon,
  tone,
}: {
  label: string;
  value: ReactNode;
  icon: LucideIcon;
  tone: BadgeTone;
}) {
  const toneClass = {
    green: "bg-[#16A34A]",
    amber: "bg-[#F59E0B]",
    red: "bg-[#ED1C24]",
    blue: "bg-[#2563EB]",
    gray: "bg-[#111827]",
  }[tone];

  return (
    <div className="rounded-md border border-[#E5E7EB] bg-white p-4">
      <div className={`inline-flex rounded-md p-2 text-white ${toneClass}`}>
        <Icon className="h-4 w-4" aria-hidden="true" />
      </div>
      <p className="mt-3 text-xs font-black uppercase text-[#4B5563]">{label}</p>
      <p className="mt-1 break-words text-lg font-black text-[#111827]">{value}</p>
    </div>
  );
}

function InfoLine({
  label,
  value,
  href,
}: {
  label: string;
  value: ReactNode;
  href?: string;
}) {
  const content = <span className="font-bold text-[#111827]">{value}</span>;
  return (
    <div className="flex items-start justify-between gap-3 border-b border-[#EEF2F6] pb-2 last:border-b-0 last:pb-0">
      <dt className="text-[#4B5563]">{label}</dt>
      <dd className="text-right">
        {href ? (
          <Link
            className="inline-flex items-center gap-1 text-[#ED1C24] hover:text-[#c9151c]"
            href={href}
          >
            {content}
            <ArrowRight className="h-3 w-3" aria-hidden="true" />
          </Link>
        ) : (
          content
        )}
      </dd>
    </div>
  );
}

function InfoBlock({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="rounded-md border border-[#E5E7EB] bg-[#F8FAFC] p-3">
      <p className="text-xs font-black uppercase text-[#4B5563]">{label}</p>
      <p className="mt-1 break-words text-sm font-bold text-[#111827]">{value}</p>
    </div>
  );
}

function RecordLine({ title, detail, meta }: { title: string; detail: string; meta?: string }) {
  return (
    <div className="rounded-md border border-[#E5E7EB] bg-white p-3">
      <p className="font-bold text-[#111827]">{title}</p>
      <p className="mt-1 text-sm leading-5 text-[#4B5563]">{detail}</p>
      {meta ? <p className="mt-2 text-xs font-semibold text-[#4B5563]">{meta}</p> : null}
    </div>
  );
}

function Table({
  columns,
  rows,
  empty,
}: {
  columns: string[];
  rows: ReactNode[][];
  empty: string;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[540px] text-left text-sm">
        <thead className="bg-gray-50 text-xs uppercase text-[#4B5563]">
          <tr>
            {columns.map((column) => (
              <th key={column} className="px-3 py-2">{column}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[#E5E7EB]">
          {rows.length ? (
            rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex} className="px-3 py-3 align-top">{cell}</td>
                ))}
              </tr>
            ))
          ) : (
            <tr>
              <td className="px-3 py-4 text-[#4B5563]" colSpan={columns.length}>{empty}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

// ── Utility functions ─────────────────────────────────────────────────────────

function displayValue(value: unknown) {
  if (value === null || value === undefined || value === "") return "-";
  return String(value);
}

function money(value: unknown) {
  if (value === null || value === undefined || value === "") return "0.000";
  return Number(value).toFixed(3);
}

function formatDateValue(value: Date | string | null | undefined) {
  if (!value) return "Not recorded";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "Asia/Kuwait" });
}

function formatDateTimeValue(value: Date | string | null | undefined) {
  if (!value) return "Not recorded";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    // Final Integration Review: explicit Kuwait time, never the server's zone.
    timeZone: "Asia/Kuwait",
  });
}

function humanizeError(code: string) {
  const map: Record<string, string> = {
    "not-editable":
      "This work order cannot be edited in its current status. Only Draft and Rejected orders can be updated through the form.",
    "not-found": "This work order could not be found.",
    "invalid-input": "Some required fields are missing or invalid. Please check and try again.",
    "save-failed": "Changes could not be saved. Please try again.",
    "invalid-status": "The requested status change is not allowed.",
    "clarification-question-too-short": "The clarification question must be at least 10 characters.",
    "clarification-response-too-short": "The clarification response must be at least 10 characters.",
  };
  return map[code] ?? code;
}
