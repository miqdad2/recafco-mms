import Link from "next/link";
import { Paperclip } from "lucide-react";
import { notFound, redirect } from "next/navigation";

import { deleteWorkOrderAttachmentAction } from "@/app/actions/files";
import { RecordUpload } from "@/components/files/record-upload";
import { PageHeader } from "@/components/ui/page-header";
import { EditWorkTeamPanel, type EditTeamMember } from "@/components/work-orders/edit/edit-work-team-panel";
import { JobCardEditForm, type JobCardEditRelated } from "@/components/work-orders/job-card-edit-form";
import { editTabFrom } from "@/lib/work-orders/job-card-edit-tabs";
import { WorkTimeTracking } from "@/components/work-orders/work-time-tracking";
import { requirePermission } from "@/lib/auth/context";
import { getJobCardAssetChoices } from "@/lib/backend/work-orders/job-card-asset";
import { canRequestTimeCorrection, canReviewTimeCorrection, getTimeCorrectionsForWorkOrder } from "@/lib/backend/work-orders/work-time-corrections";
import { ACTIVE_MATERIALS_REQUEST_STATUSES } from "@/lib/backend/parts-requests/repository";
import { getActiveRequestFacts, getMaterialsLock, getOpenClosureReturn } from "@/lib/backend/parts-requests/correction-state";
import { requestStockNote } from "@/components/work-orders/request-stock-note";
import { editMaterialsNextStep, openRequestStatusLabel } from "@/lib/parts-requests/request-correction";
import { ON_TEAM_ASSIGNMENT_STATUSES } from "@/lib/backend/workers/constants";
import { prisma } from "@/lib/db/prisma";
import { JOB_CARD_ATTACHMENT_CATEGORIES } from "@/lib/files/attachment-constants";
import { createSignedFileUrl } from "@/lib/files/signed-url";
import { toKuwaitInputValue } from "@/lib/format/kuwait-time";
import { canViewEntityFile } from "@/lib/security/file-access";
import { getKnownUnitCosts } from "@/lib/backend/material-prices/known-costs";
import { getDefaultJobCardPrices } from "@/lib/backend/material-prices/default-prices";
import { withoutLaborCosts } from "@/lib/work-orders/hide-labor-costs";
import { canViewCosts, hasPermission, materialPriceFlags } from "@/lib/security/permissions";
import { getPendingClarificationForWorkOrder } from "@/lib/backend/workflows/queries";
import { assignmentGates } from "@/lib/work-orders/assignment-edit";
import { getEditAssignmentData } from "@/lib/work-orders/assignment-edit-data";
import { getJobCardTiming } from "@/lib/work-orders/job-card-dates-data";
import { dailyActivityCardHref, editFromDailyActivityHref, FROM_DAILY_ACTIVITY, readDailyActivityFilters } from "@/lib/work-orders/daily-activity-return";
import { isJobCardEditable, toIsoDateOnly } from "@/lib/work-orders/job-card-edit";
import { getMaterialFulfillmentForWorkOrder } from "@/lib/work-orders/material-fulfillment";
import { isExplicitIssuePrice } from "@/lib/work-orders/material-cost-rules";
import { deriveEstimatedTotalHours, historicalEstimateNote } from "@/lib/work-orders/estimated-hours";
import { displaySimplifiedStatus } from "@/lib/work-orders/simplified-status-display";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";
import { getWorkOrderLaborSummary } from "@/lib/work-orders/work-session-totals";
import { supervisorInvolvementLabel } from "@/lib/work-orders/supervisor-involvement";
import { MANUAL_ENTRY_TYPE } from "@/lib/work-orders/manual-requirements";

const ROLE_ORDER: Record<string, number> = { Supervisor: 0, Technician: 1, "Helper/Labor": 2 };

export default async function EditWorkOrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ from?: string; tab?: string; q?: string; status?: string; team?: string; materials?: string }>;
}) {
  const context = await requirePermission("work_orders.manage");
  const { id } = await params;
  const search = (await searchParams) ?? {};
  // Save Changes and Cancel Edit return to Daily Activity (same filters, this
  // Job Card selected) when the editor was opened from there
  // (?from=daily-activity), otherwise to this Job Card. Only these two fixed
  // internal paths — the query values are a flag and filters, never a URL.
  const returnFilters = search.from === FROM_DAILY_ACTIVITY ? readDailyActivityFilters((key) => search[key as keyof typeof search]) : null;
  const cancelHref = returnFilters ? dailyActivityCardHref(returnFilters, id) : `/maintenance/work-orders/${id}`;
  const initialTab = editTabFrom(search.tab);
  // Same visibility filter as every other Job Card query, and only while the
  // Job Card can still be edited (not deleted, closure not yet requested) —
  // the save action re-checks both.
  const editable = await prisma.work_orders.findFirst({
    where: { AND: [{ id, deleted_at: null }, getWorkOrderVisibilityFilter(context)] },
    select: { status: true },
  });
  if (!editable) notFound();
  if (!isJobCardEditable(editable.status)) redirect(`/maintenance/work-orders/${id}?error=not-editable`);

  const showCosts = canViewCosts(context);
  const priceFlags = materialPriceFlags(context);
  const [rawWorkOrder, departments, assets, attachments, fulfillment, roster, externalAssignment, partsRequests, pendingClarification, laborSummary, timeCorrections, requiredLines, issuedMovements, canViewFiles] =
    await Promise.all([
      prisma.work_orders.findUnique({ where: { id } }),
      prisma.departments.findMany({ where: { is_active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      getJobCardAssetChoices(prisma, { deleted_at: null }),
      prisma.work_order_attachments.findMany({ where: { work_order_id: id }, orderBy: { created_at: "desc" } }),
      getMaterialFulfillmentForWorkOrder(prisma, id),
      prisma.workOrderWorkerAssignment.findMany({
        where: { work_order_id: id, status: { in: ON_TEAM_ASSIGNMENT_STATUSES } },
        select: { id: true, worker_role: true, status: true, estimated_hours: true, supervisor_involvement: true, worker_profiles: { select: { name: true } } },
        orderBy: [{ assigned_at: "asc" }],
      }),
      prisma.work_order_assignments.findFirst({
        where: { work_order_id: id },
        orderBy: { assigned_at: "asc" },
        select: { assignment_type: true, external_name: true, external_company: true, profiles: { select: { full_name: true } } },
      }),
      prisma.parts_requests.findMany({ where: { work_order_id: id }, orderBy: { created_at: "desc" }, select: { id: true, parts_request_number: true, status: true } }),
      getPendingClarificationForWorkOrder(id),
      getWorkOrderLaborSummary(prisma, id),
      getTimeCorrectionsForWorkOrder(prisma, id, { userId: context.userId, canViewCosts: showCosts }),
      prisma.workOrderRequiredPart.findMany({
        where: { work_order_id: id },
        orderBy: [{ created_at: "asc" }, { id: "asc" }],
        select: { id: true, entry_type: true, description: true, part_number: true, quantity_required: true, unit_of_measure: true, notes: true, estimated_unit_cost: true, confirmed_unit_cost: true, inventory_material_key: true },
      }),
      // Issue prices saved on purpose (kept, shown to cost viewers).
      showCosts
        ? prisma.offline_inventory_movements.findMany({
            where: { movement_type: "ISSUED", related_work_order_id: id, deleted_at: null },
            select: { part_id: true, manual_material_name: true, unit: true, unit_cost: true, unit_cost_source: true },
          })
        : Promise.resolve([]),
      canViewEntityFile(context, "work-order-files", id),
    ]);
  if (!rawWorkOrder) notFound();
  const { timing } = await getJobCardTiming(prisma, rawWorkOrder);
  // The Job Card keeps its asset even when that asset was removed from the register since.
  const savedAsset = rawWorkOrder.asset_id
    ? assets.find((a) => a.id === rawWorkOrder.asset_id) ?? (await getJobCardAssetChoices(prisma, { id: rawWorkOrder.asset_id }))[0] ?? null
    : null;

  const workOrder = {
    ...rawWorkOrder,
    // <input type="date"> only accepts yyyy-mm-dd; a full ISO timestamp left
    // the field blank, so the required Date of order blocked every save and
    // Next service date was silently cleared on save. Both are @db.Date
    // (stored as UTC midnight), so the first 10 characters are the date.
    date_of_order: rawWorkOrder.date_of_order.toISOString().slice(0, 10),
    job_card_start_date: toIsoDateOnly(rawWorkOrder.job_card_start_date),
    job_card_end_date: toIsoDateOnly(rawWorkOrder.job_card_end_date),
    job_card_opened_at: rawWorkOrder.job_card_opened_at?.toISOString() ?? null,
    job_card_open_time: rawWorkOrder.job_card_opened_at ? toKuwaitInputValue(rawWorkOrder.job_card_opened_at).slice(11) : null,
    work_completed_at: rawWorkOrder.work_completed_at?.toISOString() ?? null,
    starting_datetime: rawWorkOrder.starting_datetime?.toISOString() ?? null,
    ending_datetime: rawWorkOrder.ending_datetime?.toISOString() ?? null,
    next_service_date: rawWorkOrder.next_service_date?.toISOString().slice(0, 10) ?? null,
    created_at: rawWorkOrder.created_at.toISOString(),
    updated_at: rawWorkOrder.updated_at.toISOString(),
    deleted_at: rawWorkOrder.deleted_at?.toISOString() ?? null,
    running_hours: rawWorkOrder.running_hours?.toNumber() ?? null,
    kilometers: rawWorkOrder.kilometers?.toNumber() ?? null,
    total_labor_cost: rawWorkOrder.total_labor_cost.toNumber(),
    total_material_cost: rawWorkOrder.total_material_cost.toNumber(),
    total_work_order_cost: rawWorkOrder.total_work_order_cost?.toNumber() ?? null,
    next_service_kilometer: rawWorkOrder.next_service_kilometer?.toNumber() ?? null,
    next_service_running_hours: rawWorkOrder.next_service_running_hours?.toNumber() ?? null,
    estimated_labor_hours: rawWorkOrder.estimated_labor_hours?.toNumber() ?? null,
  };

  // Total Estimated Worker Hours is derived from the workers' own estimates
  // when any has one: shown read-only (Work Team & Hours), and the save leaves
  // the stored figure alone.
  const estimatedTotal = deriveEstimatedTotalHours({
    savedHours: workOrder.estimated_labor_hours,
    workerEstimates: roster.map((r) => (r.estimated_hours !== null ? Number(r.estimated_hours) : null)),
    status: rawWorkOrder.status,
  });

  const team: EditTeamMember[] = [...roster]
    .sort((a, b) => (ROLE_ORDER[a.worker_role] ?? 9) - (ROLE_ORDER[b.worker_role] ?? 9))
    .map((r) => ({
      name: r.worker_profiles.name,
      role: (r.worker_role === "Supervisor" || r.worker_role === "Technician" ? r.worker_role : "Helper/Labor") as EditTeamMember["role"],
      estimatedHours: r.estimated_hours !== null ? Number(r.estimated_hours) : null,
      status: r.status,
      involvementLabel: supervisorInvolvementLabel({
        worker_role: r.worker_role,
        supervisor_involvement: r.supervisor_involvement,
        total_minutes: laborSummary.workers.find((w) => w.worker_assignment_id === r.id)?.total_minutes ?? 0,
      }),
    }));
  const external = externalAssignment
    ? externalAssignment.assignment_type === "FREELANCER"
      ? `Freelancer: ${externalAssignment.external_name ?? ""}`
      : externalAssignment.assignment_type === "EXTERNAL_COMPANY"
        ? `Company: ${externalAssignment.external_company ?? ""}`
        : externalAssignment.profiles?.full_name ?? externalAssignment.external_name ?? null
    : null;
  const openRequest = partsRequests.find((r) => (ACTIVE_MATERIALS_REQUEST_STATUSES as readonly string[]).includes(r.status)) ?? null;
  const [closureReturn, requestFacts, requestLock] = await Promise.all([
    getOpenClosureReturn(prisma, id, rawWorkOrder.status),
    openRequest ? getActiveRequestFacts(prisma, id) : Promise.resolve(null),
    openRequest ? getMaterialsLock(prisma, id) : Promise.resolve(null),
  ]);
  // The Manager can send an approved request back from here (nothing received or issued).
  const canReturnRequest = requestLock?.lock === "list" && hasPermission(context, "parts_requests.approve");
  const gates = assignmentGates(context, rawWorkOrder.status, {
    hasPendingCorrection: pendingClarification !== null,
    hasActiveMaterialsRequest: openRequest !== null,
  });
  const canEditAssignment = gates.canAssign || gates.canManageRoster;
  const assignmentData = canEditAssignment ? await getEditAssignmentData(context, id) : null;

  // Materials: Inventory lines (with what was issued and what is in stock) and
  // manual materials / outside services, each with its Job Card price.
  const fulfillmentById = new Map(fulfillment.map((f) => [f.id, f]));
  const explicitIssuePrice = (line: { description: string; unit_of_measure: string }, partId: string | null) => {
    const own = issuedMovements.filter((m) =>
      partId ? m.part_id === partId : m.part_id === null && (m.manual_material_name ?? "").toLowerCase() === line.description.toLowerCase() && m.unit.toLowerCase() === line.unit_of_measure.toLowerCase()
    );
    const explicit = own.find((m) => isExplicitIssuePrice(m.unit_cost !== null ? Number(m.unit_cost) : null, m.unit_cost_source));
    return explicit?.unit_cost != null ? Number(explicit.unit_cost) : null;
  };
  const lineKeys = priceFlags.canView ? requiredLines.flatMap((l) => (l.inventory_material_key ? [l.inventory_material_key] : [])) : [];
  const [defaultPrices, knownCosts] = await Promise.all([getDefaultJobCardPrices(prisma, lineKeys), getKnownUnitCosts(prisma, lineKeys)]);
  const inventoryLines = requiredLines
    .filter((l) => l.entry_type !== MANUAL_ENTRY_TYPE)
    .map((l) => {
      const f = fulfillmentById.get(l.id);
      return {
        id: l.id,
        description: l.description,
        partNumber: l.part_number,
        quantity: Number(l.quantity_required),
        unit: l.unit_of_measure,
        available: f?.available_now ?? 0,
        issued: f?.issued_qty ?? 0,
        notes: l.notes ?? "",
        materialKey: l.inventory_material_key,
        defaultPrice: l.inventory_material_key ? defaultPrices.get(l.inventory_material_key) ?? null : null,
        knownCost: l.inventory_material_key ? knownCosts.get(l.inventory_material_key) ?? null : null,
        ...(priceFlags.canView ? { price: l.estimated_unit_cost !== null ? Number(l.estimated_unit_cost) : null } : {}),
        ...(showCosts ? { actualIssuePrice: explicitIssuePrice(l, f?.part_id ?? null) } : {}),
      };
    });
  const manualLines = requiredLines
    .filter((l) => l.entry_type === MANUAL_ENTRY_TYPE)
    .map((l) => ({
      id: l.id,
      description: l.description,
      quantity: String(Number(l.quantity_required)),
      unit: l.unit_of_measure,
      notes: l.notes ?? "",
      ...(priceFlags.canView ? { price: l.estimated_unit_cost !== null ? Number(l.estimated_unit_cost) : null } : {}),
      ...(showCosts ? { confirmedPrice: l.confirmed_unit_cost !== null ? Number(l.confirmed_unit_cost) : null } : {}),
    }));

  const related: JobCardEditRelated = {
    detailHref: `/maintenance/work-orders/${id}`,
    timing: { completed: timing.completedText, duration: timing.durationText, approved: timing.managerApprovedText },
    materialsRequest:
      requestFacts && requestLock
        ? {
            id: requestFacts.id,
            number: requestFacts.number,
            statusLabel: openRequestStatusLabel({ ...requestFacts, returned: requestFacts.returned !== null }),
            href: `/store/parts-requests/${requestFacts.id}`,
            lock: requestLock.lock,
            lockedLineIds: [...requestLock.lineIds],
            help: requestLock.help,
            nextStep: editMaterialsNextStep({
              lock: requestLock.lock,
              returned: requestFacts.returned !== null,
              corrected: requestFacts.corrected,
              needsApproval: requestFacts.needsApproval || rawWorkOrder.status === "Under Review",
              help: requestLock.help,
              canReturn: canReturnRequest,
            }),
            returnRequest: canReturnRequest
              ? {
                  jobCardNumber: rawWorkOrder.work_order_number,
                  items: requestFacts.items.map((i) => ({ description: i.description, quantity: i.quantity, unit: i.unit, stockNote: requestStockNote(i) })),
                }
              : null,
          }
        : null,
    closureReturn,
    attachmentsCount: attachments.length,
    teamCount: team.length + (external ? 1 : 0),
    inventoryLines,
    manualLines,
    priceFlags,
  };

  // Worker time — the Job Card's own Work Time Tracking panel, same rules.
  const canManageWorkSessions =
    (hasPermission(context, "work_orders.assign") || context.role?.slug === "maintenance_manager" || context.role?.slug === "super_admin") && rawWorkOrder.status !== "Closed";
  const workTime = (
    <WorkTimeTracking
      workOrderId={id}
      summary={showCosts ? laborSummary : withoutLaborCosts(laborSummary)}
      canManageSessions={canManageWorkSessions}
      isManager={context.role?.slug === "super_admin" || context.role?.slug === "maintenance_manager"}
      closureRequested={rawWorkOrder.status === "Closure Requested"}
      canViewCosts={showCosts}
      canAssign={hasPermission(context, "work_orders.assign") || context.role?.slug === "super_admin"}
      estimatedTotalHours={estimatedTotal.hours}
      estimatedTotalNote={historicalEstimateNote(estimatedTotal)}
      jobCardNumber={rawWorkOrder.work_order_number}
      corrections={timeCorrections}
      canRequestCorrection={canRequestTimeCorrection(context)}
      canReviewCorrections={canReviewTimeCorrection(context)}
    />
  );

  // Attachments — same permissions, upload component and delete action as the Job Card page.
  const canUploadFiles = hasPermission(context, "files.upload") && hasPermission(context, "work_orders.manage");
  const canDeleteFiles = context.role?.slug === "super_admin" || (hasPermission(context, "files.upload") && hasPermission(context, "work_orders.manage"));
  const uploaderIds = [...new Set(attachments.map((a) => a.uploaded_by).filter((v): v is string => Boolean(v)))];
  const uploaders = uploaderIds.length ? await prisma.profiles.findMany({ where: { id: { in: uploaderIds } }, select: { id: true, full_name: true } }) : [];
  const uploaderName = new Map(uploaders.map((p) => [p.id, p.full_name]));
  const files = await Promise.all(
    attachments.map(async (a) => ({
      id: a.id,
      label: a.attachment_type,
      fileName: a.file_name,
      isPhoto: (a.content_type ?? "").startsWith("image/"),
      signedUrl: canViewFiles ? await createSignedFileUrl("work-order-files", a.file_path) : null,
      uploadedBy: a.uploaded_by ? uploaderName.get(a.uploaded_by) ?? "Unknown" : "Unknown",
      createdAt: a.created_at.toISOString().slice(0, 10),
    }))
  );
  const returnTo = returnFilters ? editFromDailyActivityHref(id, returnFilters, "attachments") : `/maintenance/work-orders/${id}/edit?tab=attachments`;
  const attachmentsPanel = (
    <section className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm sm:p-5">
      <h2 className="flex items-center gap-2 text-base font-bold text-[#111827]">
        <Paperclip className="h-4 w-4 text-[#ED1C24]" aria-hidden="true" /> Attachments
      </h2>
      <p className="mt-0.5 text-sm text-[#6B7280]">Uploads and removals are saved straight away. Save your other changes first if you have any.</p>
      <div className="mt-4 divide-y divide-[#E5E7EB]">
        {files.length ? (
          files.map((file) => (
            <div key={file.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-sm font-bold text-[#111827]">{file.label}</p>
                <p className="break-all text-sm text-[#4B5563]">{file.fileName}</p>
                <p className="mt-0.5 text-xs text-[#9CA3AF]">{file.isPhoto ? "Photo" : "Document"} · Uploaded by {file.uploadedBy} · {file.createdAt}</p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {file.signedUrl ? (
                  <>
                    <Link className="inline-flex min-h-11 items-center rounded-md px-3 text-sm font-bold text-[#ED1C24] hover:bg-red-50" href={file.signedUrl} target="_blank">Preview</Link>
                    <Link className="inline-flex min-h-11 items-center rounded-md px-3 text-sm font-bold text-[#4B5563] hover:bg-gray-50" href={`${file.signedUrl}?download=1`} download>Download</Link>
                  </>
                ) : (
                  <span className="text-sm text-[#9CA3AF]">Access restricted</span>
                )}
                {canDeleteFiles ? (
                  <form action={deleteWorkOrderAttachmentAction}>
                    <input type="hidden" name="attachment_id" value={file.id} />
                    <input type="hidden" name="work_order_id" value={id} />
                    <input type="hidden" name="return_to" value={returnTo} />
                    <button type="submit" className="inline-flex min-h-11 items-center rounded-md px-3 text-sm font-bold text-red-600 hover:bg-red-50">Remove</button>
                  </form>
                ) : null}
              </div>
            </div>
          ))
        ) : (
          <p className="py-3 text-sm text-[#4B5563]">No files uploaded yet.</p>
        )}
      </div>
      {canUploadFiles ? (
        <div className="mt-4 border-t border-[#E5E7EB] pt-4">
          <RecordUpload kind="job" parent={id} categories={JOB_CARD_ATTACHMENT_CATEGORIES} />
        </div>
      ) : null}
    </section>
  );

  return (
    <>
      <PageHeader title="Edit Job Card" description="Open any section to correct it. Save Changes saves Job Details, Dates & Time, Materials and Additional Details together." />
      <div className="p-4 lg:p-6">
        <JobCardEditForm
          workOrder={workOrder}
          departments={departments}
          assets={assets}
          savedAsset={savedAsset}
          related={related}
          cancelHref={cancelHref}
          dailyActivityFilters={returnFilters}
          canRequestMaterials={hasPermission(context, "parts_requests.create") || hasPermission(context, "work_orders.manage")}
          derivedEstimateHours={estimatedTotal.source === "workers" ? estimatedTotal.hours : null}
          version={rawWorkOrder.updated_at.toISOString()}
          statusLabel={displaySimplifiedStatus(rawWorkOrder.status)}
          initialTab={initialTab}
          workTeamPanel={<EditWorkTeamPanel team={team} external={external} totalEstimatedHours={estimatedTotal.hours} assignment={assignmentData} workTime={workTime} />}
          attachmentsPanel={attachmentsPanel}
        />
      </div>
    </>
  );
}
