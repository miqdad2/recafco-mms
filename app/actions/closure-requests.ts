"use server";

import { requireUser, type CurrentUserContext } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";
import { canEditJobCardMaterialCosts, canViewCosts as canViewCostsForContext } from "@/lib/security/permissions";
import { revalidatePath } from "next/cache";
import { PricePermissionChangedError } from "@/lib/backend/material-prices/permissions";
import { AppError } from "@/lib/errors/app-error";
import { saveJobCardMaterialPrices } from "@/lib/backend/work-orders/material-cost-review";
import { emitJobCardRealtimeEvent, REALTIME_EVENTS } from "@/lib/realtime/events";
import type { MaterialPriceEdit, MaterialPriceStatus } from "@/lib/work-orders/material-cost-rules";
import { canViewEntityFile } from "@/lib/security/file-access";
import { createSignedFileUrl } from "@/lib/files/signed-url";
import { getMaterialFulfillmentForWorkOrder, type MaterialFulfillment } from "@/lib/work-orders/material-fulfillment";
import { getWorkOrderLaborSummariesBulk } from "@/lib/work-orders/work-session-totals";
import { deriveEstimatedTotalHours } from "@/lib/work-orders/estimated-hours";
import {
  getIssuedMovementsForWorkOrders,
  getManualRequirementCostsForWorkOrders,
  getStockPriceMapsForWorkOrders,
  priceJobCardMaterials,
  type PricedIssue,
} from "@/lib/work-orders/job-card-cost-summary";
import { getJobCardIndirectCostSetting } from "@/lib/work-orders/job-card-indirect-cost";
import { getWorkTimeSourceSummaries } from "@/lib/backend/work-orders/work-time-corrections";
import type { HoursReviewBadge } from "@/lib/work-orders/hours-review";
import { getCorrectedAutomaticPrices } from "@/lib/work-orders/issue-stock-prices";
import { getWorkTimeFingerprint } from "@/lib/backend/work-orders/manager-work-hours";
import { byTeamRole, checkClosureRequirements, countedWorkers, type ClosureRequirementsCheck } from "@/lib/work-orders/closure-readiness";
import { getClosureResubmission, type ClosureResubmission } from "@/lib/backend/work-orders/closure-changes";
import { MANUAL_ENTRY_TYPE } from "@/lib/work-orders/manual-requirements";
import { getClosureRequirementFactsFor } from "@/lib/work-orders/closure-requirements-data";
import { getJobCardTiming } from "@/lib/work-orders/job-card-dates-data";
import type { JobCardTiming } from "@/lib/work-orders/job-card-timing";
import { daysTakenLabel } from "@/lib/work-orders/closure-days-taken";

// Closure Requests Review Popup Unit 10G.2, Task 10.
//
// Pattern B — same convention as getClosedJobCardDetailAction
// (app/actions/closed-job-cards.ts) and getJobCardMaterialsModalDataAction
// (app/actions/daily-activity-materials.ts): the Closure Requests LIST
// (app/(dashboard)/dashboard/page.tsx) only carries the light summary a
// compact row needs; this action fetches the full worker/materials/
// attachments/note breakdown for exactly ONE Job Card, only when the
// Manager clicks "Review Closure" — never for the whole list at once.
// Read-only reporting only — no write path here touches closure, materials,
// or work-session logic.

function assertIsManagerRole(context: CurrentUserContext) {
  if (context.role?.slug !== "super_admin" && context.role?.slug !== "maintenance_manager") {
    throw new Error("Only a Manager can review a closure request.");
  }
}

// Same 3-state wording as getClosedJobCardsListAction/getClosedJobCardDetailAction
// (app/actions/closed-job-cards.ts) — kept as its own local copy rather than
// exported/shared, matching this codebase's existing convention of small
// per-file label-mapping helpers (e.g. materialRowLabel in
// components/dashboard/closure-requests-modal.tsx).
//
// Unit 10G.14: computed directly from the raw required/issued/remaining
// numbers rather than MaterialFulfillment["status"] — that status is now a
// pure availability read (ready_to_issue/partial_available/needs_receiving),
// answering "what should happen next," while this 3-state label answers a
// different question this Closure Review popup actually needs — "how much
// of this line has been issued to the Job Card so far" — which stays
// meaningful regardless of current Offline Inventory stock.
function materialsStatusLabel(f: MaterialFulfillment): "Fully Issued" | "Partially Issued" | "Not Issued" {
  if (f.remaining_qty <= 1e-9) return "Fully Issued";
  if (f.issued_qty > 1e-9) return "Partially Issued";
  return "Not Issued";
}


function formatDateTimeLabel(v: Date): string {
  return v.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

export type ClosureReviewWorker = {
  workerAssignmentId: string;
  name: string;
  role: string;
  skillCategory: string | null;
  hours: number;
  // Stored minutes behind `hours` (display as "1 h 30 min"; never recalculated).
  minutes: number;
  hourlyRate: number | null;
  totalPay: number | null;
  // Closure Review Work and Material Cost Unit 10G.72, Task 3/4/9, corrected
  // by Job Card Level Indirect Cost Correction Unit 10G.72B, Task 1/3/6 —
  // directLaborCost is the same figure as totalPay above (actual hours ×
  // hourly rate, from the worker's own logged sessions) under its
  // task-required name. Indirect Cost is NOT worker-level any more — Unit
  // 10G.72B removed the per-worker indirectCost/totalWorkerCost fields that
  // used to live here (Indirect Cost is now a single Job-Card-wide amount,
  // shown once in the Final Job Card Cost summary, not per worker). null
  // (not 0) for a non-cost-permitted viewer, same convention as
  // hourlyRate/totalPay above.
  directLaborCost: number | null;
  sessionsCount: number;
  status: string;
  // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 9/11: the
  // roster row's own status ("active" | "finished") — by the time a Job
  // Card reaches Closure Requested, every worker here should already be
  // "finished" (the request itself is now gated on it), but this lets the
  // review modal show the same "Finished" wording as everywhere else
  // instead of the raw, now-inconsistent session status "Completed".
  assignmentStatus: string;
  // Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 8: this
  // worker's own estimate (WorkOrderWorkerAssignment.estimated_hours), if
  // set — visible regardless of canViewCosts (hours only, not gated like
  // hourlyRate/totalPay above).
  estimatedHours: number | null;
  // Worker Hours Manager Review: Data Entry changes of this worker waiting for the Manager.
  hoursReview: HoursReviewBadge | null;
  // Supervisor's Involvement ('supervision_only' | 'worked' | null = not stated).
  supervisorInvolvement: string | null;
  totalMinutes: number;
};

export type ClosureReviewIssue = PricedIssue & { correctedUnitCost: number | null };

export type ClosureReviewMaterial = {
  // work_order_required_parts.id
  id: string;
  description: string;
  requiredQty: number;
  issuedQty: number;
  remainingQty: number;
  unit: string;
  status: "Fully Issued" | "Partially Issued" | "Not Issued";
  // Closure Review Work and Material Cost Unit 10G.72, Task 5/7/9 — the same
  // "last unit cost" method Unit 10G.61 established (getLastUnitCostsForIdentities,
  // Offline Inventory's own last-known-cost read). unitCost/totalCost are
  // both null when unpriced (isUnpriced true) — never 0, so a missing cost
  // is never confused with a genuinely free material. Both are also null
  // (isUnpriced false) for a non-cost-permitted viewer.
  unitCost: number | null;
  totalCost: number | null;
  isUnpriced: boolean;
  // Job Card material pricing (cost viewers only; else "not_issued" / [] / null).
  priceStatus: MaterialPriceStatus;
  // Each issue of this line with its own price — the Manager corrects issue by issue.
  // correctedUnitCost: the issue saved the stock price automatically and that
  // receipt's cost was corrected since (open Job Card only; else null).
  issues: ClosureReviewIssue[];
  // The New Job Card planning price (never part of any total).
  estimatedUnitCost: number | null;
};

// A manual material / outside service: actual cost = Manager-confirmed unit cost × quantity.
export type ClosureReviewManualMaterial = {
  id: string;
  description: string;
  quantity: number;
  unit: string;
  estimatedUnitCost: number | null;
  confirmedUnitCost: number | null;
  // The price in use: confirmed, else the Job Card price.
  unitCost: number | null;
  totalCost: number | null;
  priceStatus: MaterialPriceStatus;
};

export type ClosureReviewAttachment = {
  id: string;
  type: string;
  fileName: string;
  uploadedByName: string | null;
  uploadedAtLabel: string;
  viewUrl: string | null;
};

export type ClosureReviewDetail = {
  id: string;
  workOrderNumber: string | null;
  assetLabel: string | null;
  issue: string;
  status: string;
  createdAtLabel: string;
  closureRequestedAtLabel: string | null;
  daysTakenLabel: string | null;
  requestedByName: string | null;
  workers: ClosureReviewWorker[];
  workersCount: number;
  totalHours: number;
  totalMinutes: number;
  // Job Card Opened / Work Completed / Duration, same as every other screen.
  timing: JobCardTiming;
  // Manual Worker Time Entry — where the hours came from (minutes, no money).
  timeSources: { automaticMinutes: number; manualMinutes: number; correctedPeriods: number; pending: number; hoursReviewPending: number };
  totalAmount: number | null;
  // Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 8:
  // work_orders.estimated_labor_hours — visible regardless of canViewCosts.
  estimatedHours: number | null;
  materials: ClosureReviewMaterial[];
  // Cost viewers only (empty otherwise — the lines themselves are listed on the Job Card).
  manualMaterials: ClosureReviewManualMaterial[];
  // Every viewer: the saved manual materials / outside services, no prices.
  manualLines: Array<{ id: string; description: string; quantity: number; unit: string }>;
  // Submitted again after a Return for Correction: the earlier remarks and
  // what changed since that submission. null for a first submission.
  resubmission: ClosureResubmission | null;
  // Manager with cost permission: may set / correct actual material costs here.
  canEditMaterialCosts: boolean;
  materialsFullyIssued: boolean;
  // Workers / materials: present, confirmed not required (with who, when and
  // the workers reason), or missing — closure-readiness.ts
  // checkClosureRequirements, the same rule as the closure guard.
  requirements: Pick<ClosureRequirementsCheck, "workers" | "materials" | "workersConfirmation" | "materialsConfirmation">;
  attachments: ClosureReviewAttachment[];
  note: string | null;
  canViewCosts: boolean;
  detailHref: string;
  // Closure Review Work and Material Cost Unit 10G.72, Task 4/6/9, corrected
  // by Job Card Level Indirect Cost Correction Unit 10G.72B, Task 4 — the
  // Job-Card-wide cost summary. directLaborCostTotal is the same figure as
  // totalAmount above (kept for backward compatibility with the existing
  // per-worker table's "Pay" column). materialCostTotal sums only PRICED
  // material lines (materials with isUnpriced true are excluded, never
  // treated as 0). jobCardIndirectCost is the ONE global, Job-Card-wide
  // setting (app_settings.job_card_indirect_cost) — not summed from
  // workers any more; read once per Job Card, added once, per Unit
  // 10G.72B's own corrected business rule. grandTotalJobCost =
  // directLaborCostTotal + materialCostTotal + jobCardIndirectCost. All
  // null for a non-cost-permitted viewer.
  directLaborCostTotal: number | null;
  materialCostTotal: number | null;
  jobCardIndirectCost: number | null;
  grandTotalJobCost: number | null;
  hasUnpricedMaterial: boolean;
  // Worker time this review shows; sent back on Approve (stale-approval check).
  timeFingerprint: string;
};

export async function getClosureReviewDetailAction(workOrderId: string): Promise<ClosureReviewDetail | null> {
  const context = await requireUser();
  assertIsManagerRole(context);
  const visibilityFilter = getWorkOrderVisibilityFilter(context);
  const canViewCosts = canViewCostsForContext(context);

  const wo = await prisma.work_orders.findFirst({
    where: { id: workOrderId, deleted_at: null, AND: [visibilityFilter] },
    select: {
      id: true,
      work_order_number: true,
      status: true,
      created_at: true,
      starting_datetime: true,
      ending_datetime: true,
      job_card_start_date: true,
      job_card_end_date: true,
      job_card_opened_at: true,
      work_completed_at: true,
      operator_complaint: true,
      description_of_work: true,
      estimated_labor_hours: true,
      assets: { select: { asset_name: true, plate_number: true } },
      approvals: {
        where: { status: "Closure Requested" },
        orderBy: { decided_at: "desc" },
        take: 1,
        select: { decided_at: true, decided_by: true, comments: true },
      },
      work_order_attachments: {
        select: { id: true, attachment_type: true, file_name: true, file_path: true, uploaded_by: true, created_at: true },
        orderBy: { created_at: "desc" },
      },
    },
  });
  if (!wo) return null;

  // Read FIRST: if anything changes while the rest loads, this value is the
  // older one, so approving or saving from this review is refused (safe)
  // rather than accepted against figures that are already out of date.
  const timeFingerprint = await getWorkTimeFingerprint(prisma, workOrderId);
  const [laborMap, fulfillment, canViewFiles, requirementFacts, { timing }] = await Promise.all([
    // Task 3 — the bulk variant (single-element array) is used deliberately
    // even for one Job Card: it's the only function that also carries
    // skill_category/sessions_count (see lib/work-orders/work-session-totals.ts) —
    // getWorkOrderLaborSummary (the plain single-Job-Card version) does not
    // populate those two fields. Same query count either way.
    getWorkOrderLaborSummariesBulk(prisma, [workOrderId]),
    getMaterialFulfillmentForWorkOrder(prisma, workOrderId),
    canViewEntityFile(context, "work-order-files", workOrderId),
    getClosureRequirementFactsFor(prisma, workOrderId),
    getJobCardTiming(prisma, wo),
  ]);
  const laborSummary = laborMap.get(workOrderId) ?? { workers: [], total_minutes: 0, total_hours: 0, total_amount: 0, has_active_session: false, today_minutes: 0, today_amount: 0, week_minutes: 0, week_amount: 0, month_minutes: 0, month_amount: 0 };
  const requirementsCheck = checkClosureRequirements({
    workerCount: countedWorkers(laborSummary.workers).length,
    workersNotRequired: requirementFacts.workersNotRequired,
    materialsPresent: requirementFacts.materialsPresent,
    materialsNotRequired: requirementFacts.materialsNotRequired,
  });

  // Job Card Level Indirect Cost Correction Unit 10G.72B, Task 1/4 — the
  // ONE global, Job-Card-wide Indirect Cost setting, read once regardless of
  // how many workers are on this Job Card (it is no longer a per-worker
  // figure at all — Unit 10G.72's own worker_profiles.indirect_cost_per_job_card
  // read is removed here, per Task 1's own "stop using worker-level
  // indirect cost" instruction; that column is left in the schema, unused).
  // Skipped entirely for a non-cost-permitted viewer, same "never even
  // queried" pattern this action already uses for material unit cost below.
  const jobCardIndirectCost = canViewCosts ? (await getJobCardIndirectCostSetting()).amount : null;

  // Task 5/7/9 — each required material's last known unit cost (Offline
  // Inventory's own Unit 10G.61 "last unit cost" method, scoped to just
  // this Job Card's required materials). Skipped entirely for a
  // non-cost-permitted viewer, same reasoning as jobCardIndirectCost above.
  const unitCostByKey =
    canViewCosts && fulfillment.length > 0
      ? // Open: current stock price; a closed Job Card: as of its closure approval.
        ((await getStockPriceMapsForWorkOrders(
          new Map([[workOrderId, fulfillment.map((f) => ({ part_id: f.part_id, manual_material_name: f.part_id ? null : f.description, unit: f.unit }))]])
        )).get(workOrderId) ?? new Map<string, number | null>())
      : new Map<string, number | null>();
  // Each issue's own stored price (typed or automatic at issue) — the same
  // shared rule as the Job Card print and every report (priceJobCardMaterials).
  const manualRequirements = canViewCosts ? (await getManualRequirementCostsForWorkOrders([workOrderId])).get(workOrderId) ?? [] : [];
  // The Job Card price Data Entry typed for each line (material-cost-rules.ts order).
  const estimatedById = new Map(
    canViewCosts && fulfillment.length > 0
      ? (
          await prisma.workOrderRequiredPart.findMany({
            where: { id: { in: fulfillment.map((f) => f.id) } },
            select: { id: true, estimated_unit_cost: true },
          })
        ).map((r) => [r.id, r.estimated_unit_cost !== null ? Number(r.estimated_unit_cost) : null])
      : []
  );
  const pricedMaterials = canViewCosts
    ? priceJobCardMaterials(
        fulfillment,
        unitCostByKey,
        fulfillment.length > 0 ? (await getIssuedMovementsForWorkOrders([workOrderId])).get(workOrderId) ?? [] : [],
        manualRequirements,
        estimatedById
      )
    : null;

  const [manualLines, resubmission] = await Promise.all([
    prisma.workOrderRequiredPart.findMany({
      where: { work_order_id: workOrderId, entry_type: MANUAL_ENTRY_TYPE },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
      select: { id: true, description: true, quantity_required: true, unit_of_measure: true },
    }),
    getClosureResubmission(prisma, workOrderId, canViewCosts),
  ]);
  const correctedPrices = canViewCosts && wo.status !== "Closed" ? await getCorrectedAutomaticPrices(prisma, workOrderId) : new Map<string, number>();

  const approval = wo.approvals[0] ?? null;
  const profileIds = [
    approval?.decided_by,
    ...wo.work_order_attachments.map((a) => a.uploaded_by),
  ].filter((id): id is string => Boolean(id));
  const profiles = profileIds.length
    ? await prisma.profiles.findMany({ where: { id: { in: [...new Set(profileIds)] } }, select: { id: true, full_name: true } })
    : [];
  const nameById = new Map(profiles.map((p) => [p.id, p.full_name]));

  const attachments: ClosureReviewAttachment[] = await Promise.all(
    wo.work_order_attachments.map(async (a) => ({
      id: a.id,
      type: a.attachment_type,
      fileName: a.file_name,
      uploadedByName: a.uploaded_by ? nameById.get(a.uploaded_by) ?? null : null,
      uploadedAtLabel: formatDateTimeLabel(a.created_at),
      viewUrl: canViewFiles ? await createSignedFileUrl("work-order-files", a.file_path) : null,
    }))
  );

  const materials: ClosureReviewMaterial[] = fulfillment.map((f) => {
    // Total Cost = Σ issued qty × the price each issue was made at; null (not
    // 0) when no price is known, so an unpriced line is never treated as free.
    const line = pricedMaterials?.materialLineById.get(f.id) ?? null;
    return {
      id: f.id,
      description: f.description,
      requiredQty: f.required_qty,
      issuedQty: f.issued_qty,
      remainingQty: f.remaining_qty,
      unit: f.unit,
      status: materialsStatusLabel(f),
      unitCost: canViewCosts ? line?.unitCost ?? null : null,
      totalCost: canViewCosts ? line?.totalCost ?? null : null,
      isUnpriced: canViewCosts && (line?.isUnpriced ?? true),
      priceStatus: canViewCosts ? line?.priceStatus ?? "missing" : "not_issued",
      issues: canViewCosts
        ? (line?.issues ?? []).map((i) => ({ ...i, correctedUnitCost: i.priceStatus === "stock_price" ? correctedPrices.get(i.movementId) ?? null : null }))
        : [],
      estimatedUnitCost: canViewCosts ? estimatedById.get(f.id) ?? null : null,
    };
  });
  const manualMaterials: ClosureReviewManualMaterial[] = (pricedMaterials?.manualLines ?? []).map((m) => ({
    id: m.id,
    description: m.description,
    quantity: m.quantity,
    unit: m.unit,
    estimatedUnitCost: m.estimatedUnitCost,
    confirmedUnitCost: m.confirmedUnitCost,
    unitCost: m.unitCost,
    totalCost: m.totalCost,
    priceStatus: m.priceStatus,
  }));

  // "Grand total excludes unpriced material lines": summed only over priced
  // quantities; never substitutes 0 for a missing cost.
  const materialCostTotal = canViewCosts ? pricedMaterials?.materialCostTotal ?? 0 : null;
  const hasUnpricedMaterial = canViewCosts && (pricedMaterials?.hasUnpricedMaterial ?? false);

  const directLaborCostTotal = canViewCosts ? laborSummary.total_amount : null;
  const timeSource = (await getWorkTimeSourceSummaries(prisma, [workOrderId])).get(workOrderId);
  // Job Card Level Indirect Cost Correction Unit 10G.72B, Task 4 — "Grand
  // Total Job Cost = Direct Labor Cost + Material Cost + Job Card Indirect
  // Cost", a plain 3-way sum (the old "Total Labor Cost" = Direct + Indirect
  // concept from Unit 10G.72 no longer exists — Indirect Cost is its own
  // independent line, not a labor-cost component any more).
  const grandTotalJobCost =
    canViewCosts && directLaborCostTotal !== null && materialCostTotal !== null && jobCardIndirectCost !== null
      ? Math.round((directLaborCostTotal + materialCostTotal + jobCardIndirectCost) * 1000) / 1000
      : null;

  return {
    id: wo.id,
    workOrderNumber: wo.work_order_number,
    assetLabel: wo.assets ? `${wo.assets.asset_name}${wo.assets.plate_number ? ` (${wo.assets.plate_number})` : ""}` : null,
    issue: wo.operator_complaint || wo.description_of_work || "No issue description",
    status: wo.status,
    timeFingerprint,
    createdAtLabel: formatDateTimeLabel(wo.created_at),
    closureRequestedAtLabel: approval ? formatDateTimeLabel(approval.decided_at) : null,
    daysTakenLabel: approval ? daysTakenLabel(wo.created_at, approval.decided_at) : null,
    // Task 2 — the actual requester is who submitted THIS "Closure Requested"
    // approval row (decided_by, stamped by requestJobCardClosure with the
    // caller's own userId) — more precise than work_orders.created_by (who
    // created the Job Card, which can be a different person/time and is
    // what the Closure Requests LIST still uses for its own "Requested by"
    // — left as-is there, out of scope for this unit).
    requestedByName: approval?.decided_by ? nameById.get(approval.decided_by) ?? null : null,
    // Team order: Supervisor, Technicians, Helpers / Labor.
    workers: byTeamRole(laborSummary.workers, (w) => w.worker_role).map((w) => ({
      workerAssignmentId: w.worker_assignment_id,
      name: w.worker_name,
      role: w.worker_role,
      skillCategory: w.skill_category ?? null,
      hours: w.total_hours,
      minutes: w.total_minutes,
      hourlyRate: canViewCosts ? w.hourly_rate_snapshot : null,
      totalPay: canViewCosts ? w.total_amount : null,
      // Job Card Level Indirect Cost Correction Unit 10G.72B, Task 1/3 —
      // no indirectCost/totalWorkerCost here any more; Indirect Cost is a
      // Job-Card-wide figure shown once in the Final Job Card Cost summary
      // below, never per worker.
      directLaborCost: canViewCosts ? w.total_amount : null,
      sessionsCount: w.sessions_count ?? 0,
      status: w.status,
      assignmentStatus: w.assignment_status,
      estimatedHours: w.estimated_hours,
      hoursReview: timeSource?.hoursReviewByAssignment[w.worker_assignment_id] ?? null,
      supervisorInvolvement: w.supervisor_involvement,
      totalMinutes: w.total_minutes,
    })),
    workersCount: laborSummary.workers.length,
    totalHours: laborSummary.total_hours,
    totalMinutes: laborSummary.total_minutes,
    timing,
    timeSources: {
      automaticMinutes: timeSource?.automaticMinutes ?? 0,
      manualMinutes: timeSource?.manualMinutes ?? 0,
      correctedPeriods: timeSource?.correctedPeriods ?? 0,
      pending: (timeSource?.pendingManualEntries ?? 0) + (timeSource?.pendingCorrections ?? 0),
      hoursReviewPending: timeSource?.hoursReviewPending ?? 0,
    },
    totalAmount: canViewCosts ? laborSummary.total_amount : null,
    // Total Estimated Worker Hours = sum of the on-team workers' own
    // estimates (saved figure only as a fallback) — see deriveEstimatedTotalHours.
    estimatedHours: deriveEstimatedTotalHours({
      savedHours: wo.estimated_labor_hours !== null ? Number(wo.estimated_labor_hours) : null,
      workerEstimates: laborSummary.workers.map((w) => w.estimated_hours),
      status: wo.status,
    }).hours,
    materials,
    manualMaterials,
    manualLines: manualLines.map((l) => ({ id: l.id, description: l.description, quantity: Number(l.quantity_required), unit: l.unit_of_measure })),
    resubmission,
    canEditMaterialCosts: canViewCosts && canEditJobCardMaterialCosts(context) && wo.status !== "Closed",
    materialsFullyIssued: materials.length > 0 && materials.every((m) => m.status === "Fully Issued"),
    requirements: {
      workers: requirementsCheck.workers,
      materials: requirementsCheck.materials,
      workersConfirmation: requirementsCheck.workersConfirmation,
      materialsConfirmation: requirementsCheck.materialsConfirmation,
    },
    attachments,
    note: approval?.comments ?? null,
    canViewCosts,
    detailHref: `/maintenance/work-orders/${wo.id}`,
    directLaborCostTotal,
    materialCostTotal,
    jobCardIndirectCost,
    grandTotalJobCost,
    hasUnpricedMaterial,
  };
}

// Closure Review "Save Material Prices" — see lib/backend/work-orders/material-cost-review.ts.
// expectedFingerprint is the review fingerprint the Manager is looking at;
// the result carries the new one, so the following Approve uses the prices
// that were just committed.
export type SaveMaterialPricesActionResult =
  | { ok: true; changed: number; fingerprint: string }
  | { ok: false; error: string; conflict: boolean };

export async function saveJobCardMaterialPricesAction(
  workOrderId: string,
  edits: MaterialPriceEdit[],
  reason: string | null,
  expectedFingerprint: string | null
): Promise<SaveMaterialPricesActionResult> {
  const context = await requireUser();
  try {
    const result = await saveJobCardMaterialPrices(context, workOrderId, { edits, reason, expectedFingerprint });
    if (result.changed > 0) {
      await emitJobCardRealtimeEvent(REALTIME_EVENTS.JOB_CARD_UPDATED, workOrderId, context.userId);
      revalidatePath(`/maintenance/work-orders/${workOrderId}`);
      revalidatePath("/maintenance/work-orders");
      revalidatePath("/dashboard");
      revalidatePath("/store/offline-inventory/movements");
    }
    return { ok: true, changed: result.changed, fingerprint: result.fingerprint };
  } catch (error) {
    // conflict = reload the review: newer figures, or prices now read-only.
    if (error instanceof AppError) return { ok: false, error: error.message, conflict: error.code === "CONFLICT" || error instanceof PricePermissionChangedError };
    console.error("[closure-requests.saveJobCardMaterialPricesAction] failed", error);
    return { ok: false, error: "Could not save the material prices. Nothing was changed.", conflict: false };
  }
}
