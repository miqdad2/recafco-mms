import Link from "next/link";
import {
  Calendar,
  CheckCircle2,
  ClipboardList,
  ExternalLink,
  FileText,
  MapPin,
  Package,
  Pencil,
  Plus,
  Printer,
  Wrench,
  Clock3,
} from "lucide-react";

import { AssetDocumentsPanel, type AssetDocumentView } from "@/components/assets/asset-documents";
import { JobCardTabs } from "@/components/work-orders/job-card-tabs";
import { getAssetDocuments } from "@/lib/backend/assets/documents";
import { isDocumentCategory, kuwaitDateKey } from "@/lib/assets/document-rules";
import { getFileSecuritySettings } from "@/lib/files/settings";
import { StatusBadge } from "@/components/ui/status-badge";
import { AssetFormLoader } from "@/components/assets/asset-form-loader";
import { assetPageHref, readRegisterState, registerHref } from "@/lib/assets/register-state";
import { LargeFormModal } from "@/components/ui/large-form-modal";
import { SendToSiteForm, ReceiveBackForm } from "@/components/assets/asset-movement-forms";
import { getActiveAssetLocationOptions } from "@/lib/assets/asset-locations";
import { requirePermission } from "@/lib/auth/context";
import {
  ASSET_MANAGE_DENIED_MESSAGE,
  canCreateJobCardFromAsset,
  canManageAssetLocations,
  canEditAssetDetails,
  canManageAssetDocuments,
  canManageServiceContracts,
  canMoveAssets,
  canPrintAssets,
} from "@/lib/security/permissions";
import { displayStatus } from "@/lib/display/work-order-labels";
import { displayPartsRequestStatus, partsRequestStatusTone } from "@/lib/display/parts-request-labels";
import { createSignedFileUrl } from "@/lib/files/signed-url";
import { canViewEntityFile } from "@/lib/security/file-access";
import { prisma } from "@/lib/db/prisma";
import { getAssetMaintenanceSummary } from "@/lib/backend/assets/service";
import { computeContractStatus } from "@/lib/display/service-contract-status";
import { readRecordType, RECORD_WORDING } from "@/lib/assets/service-contract-record";
import { getExpiryStatus } from "@/lib/assets/vehicle-status";
import { extractNoteField } from "@/lib/assets/asset-excel-mapping";
import { getActiveAssetMovement, getAssetMovementHistory, getUserNamesByIds } from "@/lib/assets/movements-data";
import { computeMovementDayInfo, getMovementBadge } from "@/lib/assets/movement-status";
import { BackLink } from "@/components/ui/back-link";
import { PageBreadcrumb } from "@/components/ui/page-breadcrumb";
import { WorkOrderWizard } from "@/components/work-orders/work-order-wizard";
import { getAssetPickerOptions } from "@/lib/assets/picker-options";
import { getActiveWorkerProfilesForAssignment } from "@/lib/backend/workers/service";

// ── Constants ─────────────────────────────────────────────────────────────────

const TERMINAL = new Set(["Closed", "Cancelled", "Rejected"]);

// Preventive Maintenance intentionally has no dedicated tab: there is no
// real PM schedule/tracking workflow yet (only the optional next-service
// fields shown in the Overview "Next Service" card), so a standalone tab
// would only ever show an empty placeholder.
const TABS = [
  { id: "overview",           label: "Overview" },
  { id: "repair-orders",      label: "Job Cards" },
  { id: "materials-history",  label: "Materials History" },
  { id: "movements",          label: "Site Movement" },
  { id: "service-contracts",  label: "Service Contracts & Warranty" },
  { id: "documents",          label: "Documents" },
  { id: "history",            label: "History" },
] as const;

type TabId = (typeof TABS)[number]["id"];

// ── Tone helpers ──────────────────────────────────────────────────────────────

function statusTone(s: string): "green" | "amber" | "red" | "gray" {
  if (s === "Active") return "green";
  if (s === "Breakdown") return "red";
  if (s === "Under Maintenance") return "amber";
  return "gray";
}

function woStatusTone(s: string): "green" | "amber" | "red" | "blue" | "gray" {
  if (s === "Closed") return "green";
  if (["Completed by Technician", "Verified by Supervisor", "Confirmed by Requester"].includes(s)) return "green";
  if (["Rejected", "Cancelled"].includes(s)) return "red";
  if (s.includes("Waiting") || ["Submitted", "Pending Approval"].includes(s)) return "amber";
  if (["Assigned", "In Progress", "Parts Issued", "Approved"].includes(s)) return "blue";
  return "gray";
}

function priorityTone(p: string): "red" | "amber" | "blue" | "gray" {
  if (p === "Urgent") return "red";
  if (p === "High") return "amber";
  if (p === "Normal") return "blue";
  return "gray";
}

function shortDate(iso: string | Date | null | undefined): string {
  if (!iso) return "—";
  const d = iso instanceof Date ? iso : new Date(String(iso));
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// Task 4 — simple wording for the active/returned deployment card, matching
// the task's own examples exactly ("Sent 5 days ago", "Overdue by 3 days",
// "Returned after 8 days").
function movementStatusLine(
  status: string,
  dayInfo: ReturnType<typeof computeMovementDayInfo>
): { text: string; tone: "blue" | "red" | "green" | "gray" } {
  if (status === "RETURNED") {
    return { text: `Returned after ${dayInfo.daysOutside} day${dayInfo.daysOutside === 1 ? "" : "s"}`, tone: "green" };
  }
  if (dayInfo.isOverdue) {
    return { text: `Overdue by ${dayInfo.overdueDays} day${dayInfo.overdueDays === 1 ? "" : "s"}`, tone: "red" };
  }
  return { text: `Sent ${dayInfo.daysOutside} day${dayInfo.daysOutside === 1 ? "" : "s"} ago`, tone: "blue" };
}

// ── Helper component ──────────────────────────────────────────────────────────

function InfoRow({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div>
      <dt className="text-xs font-semibold uppercase tracking-wide text-[#6B7280]">{label}</dt>
      <dd className="mt-1 text-sm font-semibold text-[#111827]">
        {value ?? <span className="font-normal text-[#9CA3AF]">—</span>}
      </dd>
    </div>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default async function AssetDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | undefined>>;
}) {
  const context = await requirePermission("assets.view");
  const { id } = await params;
  const sp = (await searchParams) ?? {};
  const activeTab = ((sp.tab ?? "overview") as TabId);

  const [rawAsset, summary, rawDocuments, assetContracts, activeMovement, movementHistory] = await Promise.all([
    prisma.assets.findUnique({
      where: { id },
      include: { departments: { select: { name: true } } },
    }),
    getAssetMaintenanceSummary(id),
    getAssetDocuments(prisma, id),
    prisma.service_contracts.findMany({
      where: { asset_id: id, deleted_at: null },
      include: { _count: { select: { attachments: true } } },
      orderBy: { end_date: "asc" },
    }),
    getActiveAssetMovement(id),
    getAssetMovementHistory(id),
  ]);

  if (!rawAsset) {
    return (
      <div className="flex flex-col items-center gap-4 p-8 text-center">
        <p className="text-lg font-semibold text-[#374151]">Asset not found.</p>
        <Link href="/assets" className="text-sm font-bold text-[#ED1C24] hover:underline">
          ← Back to Assets
        </Link>
      </div>
    );
  }

  // Serialise Decimal / Date fields
  const asset = {
    ...rawAsset,
    purchase_date: rawAsset.purchase_date?.toISOString() ?? null,
    warranty_expiry_date: rawAsset.warranty_expiry_date?.toISOString() ?? null,
    registration_expiry_date: rawAsset.registration_expiry_date?.toISOString() ?? null,
    insurance_expiry_date: rawAsset.insurance_expiry_date?.toISOString() ?? null,
    current_kilometer_reading: rawAsset.current_kilometer_reading?.toFixed(2) ?? null,
    current_running_hours: rawAsset.current_running_hours?.toFixed(2) ?? null,
    next_service_date: rawAsset.next_service_date?.toISOString() ?? null,
    next_service_kilometer: rawAsset.next_service_kilometer?.toFixed(2) ?? null,
    next_service_running_hours: rawAsset.next_service_running_hours?.toFixed(2) ?? null,
  };

  // Permissions
  // Maintenance Data Entry may edit an asset's details, nothing else on this
  // page (see lib/security/permissions.ts).
  const canEdit = canEditAssetDetails(context) && !rawAsset.deleted_at;
  // The register this asset was opened from (type, search, filters): Back
  // returns to it, and the tabs and dialogs on this page keep it.
  const register = readRegisterState(sp);
  const pageHref = (extra: Record<string, string | null> = {}) => assetPageHref(id, register, extra);
  // Service Contracts & Warranty has its own write permission (Data Entry may
  // keep these records without asset-register edit rights).
  const canEditContracts = canManageServiceContracts(context);
  // "Create Job Card" / "New" buttons on this page.
  const canManage = canCreateJobCardFromAsset(context);
  const canManageMovements = canMoveAssets(context);
  const canPrint = canPrintAssets(context);

  const movementUserNames = await getUserNamesByIds([
    ...movementHistory.map((m) => m.sent_by_user_id),
    ...movementHistory.map((m) => m.received_by_user_id),
  ]);

  const showSendToSiteModal = sp.send_to_site === "1" && canManageMovements && !activeMovement;
  const showReceiveBackModal = sp.receive_back === "1" && canManageMovements && !!activeMovement;
  // Asset Location Master — the Send to Site dropdown's active locations.
  const sendToSiteLocations = showSendToSiteModal ? await getActiveAssetLocationOptions() : [];
  const movementDismissHref = pageHref({ tab: "movements" });

  // New Job Card Modal Wizard Refactor: opened via ?new_job_card=1 as an
  // overlay on top of this asset's own detail page, preselecting this asset.
  const showNewJobCardModal = sp.new_job_card === "1" && canManage;
  const newJobCardAssets = showNewJobCardModal ? await getAssetPickerOptions() : [];
  // Optional Work Assignment During Job Card Creation Unit 7C, Task 10.
  const canAssignAtCreation =
    context.role?.slug === "super_admin" || context.permissions.includes("work_orders.assign");
  const newJobCardActiveWorkers =
    showNewJobCardModal && canAssignAtCreation ? await getActiveWorkerProfilesForAssignment(context) : [];
  const tabHref = pageHref({ tab: activeTab !== "overview" ? activeTab : null });
  const newJobCardDismissHref = tabHref;

  // Maintenance summary
  const {
    workOrders,
    materialsHistory,
    recentMaterial,
    totalRepairs,
    openOrders: openCount,
    lastRepairedDate,
  } = summary;
  const openOrders = workOrders.filter((wo) => !TERMINAL.has(wo.status));

  // History tab: combined asset activity — Job Card + Materials Request
  // audit trail (entity_id scoped to this asset's own Job Cards/Materials
  // Requests) plus Store issue events, so nothing from an unrelated asset
  // ever leaks in. Depends on summary's ids, so it can't join the first
  // Promise.all above.
  const workOrderIds = workOrders.map((wo) => wo.id);
  const partsRequestIds = [...new Set(materialsHistory.map((m) => m.parts_request_id))];

  const [auditLogs, materialIssueEvents] = await Promise.all([
    prisma.audit_logs.findMany({
      where: {
        OR: [
          { entity_type: "asset", entity_id: id },
          ...(workOrderIds.length ? [{ entity_type: "work_order", entity_id: { in: workOrderIds } }] : []),
          ...(partsRequestIds.length ? [{ entity_type: "parts_request", entity_id: { in: partsRequestIds } }] : []),
        ],
      },
      orderBy: { created_at: "desc" },
      take: 60,
      select: { id: true, action: true, summary: true, created_at: true, entity_type: true, actor_id: true },
    }),
    workOrderIds.length
      ? prisma.offline_inventory_movements.findMany({
          where: { related_work_order_id: { in: workOrderIds }, movement_type: "ISSUED", deleted_at: null },
          orderBy: { created_at: "desc" },
          take: 30,
          select: {
            id: true,
            quantity: true,
            created_at: true,
            manual_material_name: true,
            parts: { select: { part_name: true } },
            parts_requests: { select: { parts_request_number: true } },
          },
        })
      : Promise.resolve([]),
  ]);

  // Merge audit-log events and Store issue events into one plain-language,
  // asset-scoped timeline (no raw JSON, no legacy statuses).
  // Who added or edited the asset is shown with its own events.
  const auditNames = await getUserNamesByIds(auditLogs.filter((log) => log.entity_type === "asset").map((log) => log.actor_id));
  type HistoryEvent = { id: string; text: string; date: Date; by?: string };
  const historyEvents: HistoryEvent[] = [
    ...auditLogs.map((log) => ({
      id: `audit-${log.id}`,
      text: log.summary,
      date: log.created_at,
      by: log.entity_type === "asset" && log.actor_id ? auditNames.get(log.actor_id) : undefined,
    })),
    ...materialIssueEvents.map((mv) => ({
      id: `issue-${mv.id}`,
      text: `Materials issued: ${mv.parts?.part_name ?? mv.manual_material_name ?? "Material"} (Qty ${Number(mv.quantity)})${
        mv.parts_requests?.parts_request_number ? ` — ${mv.parts_requests.parts_request_number}` : ""
      }`,
      date: mv.created_at,
    })),
  ].sort((a, b) => b.date.getTime() - a.date.getTime());

  // Asset Document Renewal: current documents + every version (Renewal
  // History), with protected file links for users allowed to view them.
  const canViewDocumentFiles = await canViewEntityFile(context, "asset-files", asset.id);
  const documentNames = await getUserNamesByIds(rawDocuments.history.flatMap(({ row }) => [row.uploadedById, row.supersededById]));
  const toView = async ({ row, path }: (typeof rawDocuments.history)[number]): Promise<AssetDocumentView> => ({
    ...row,
    url: canViewDocumentFiles ? await createSignedFileUrl("asset-files", path) : null,
    uploadedByName: row.uploadedById ? documentNames.get(row.uploadedById) ?? null : null,
    supersededByName: row.supersededById ? documentNames.get(row.supersededById) ?? null : null,
  });
  const documentViews = await Promise.all(rawDocuments.current.map(toView));
  const documentHistory = await Promise.all(rawDocuments.history.map(toView));
  const canManageDocuments = canManageAssetDocuments(context);
  const maxDocumentBytes = activeTab === "documents" && canManageDocuments ? (await getFileSecuritySettings()).maxUploadSizeBytes : 0;

  // Asset Detail Page Simplification Unit 10G.35, Task 7: one simple expiry
  // status ("Expires On" -> registration_expiry_date, the only expiry field
  // the current Excel-based register actually populates) instead of the
  // previous side-by-side Insurance/Registration renewal cards —
  // insurance_expiry_date is never set by the current import, so showing it
  // separately only ever read as "No expiry date on record" and added
  // nothing but confusion.
  const expiryStatus = getExpiryStatus(rawAsset.registration_expiry_date);

  // Task 3 — "Model / Year": the DB keeps these as two separate optional
  // columns (a manufacturing year for vehicles, or a free-text spec like
  // "320KVA" for equipment — see resolveModelAndYear in
  // lib/assets/asset-excel-mapping.ts, which the importer and the New/Edit
  // Asset form both already use to fill them), shown here as the one
  // combined field a normal user actually thinks of.
  const modelOrYear = asset.model_year ? String(asset.model_year) : asset.model;

  // Task 3/11 — File No. and Colour have no dedicated columns; both the
  // importer and the simple Edit form compose them into `notes` as
  // "File #: X | Colour: Y" (see extractNoteField's own doc comment).
  const fileNumber = extractNoteField(asset.notes, "File #");
  const colour = extractNoteField(asset.notes, "Colour");

  return (
    <>
      {/* New Job Card Modal Wizard Refactor: opened via ?new_job_card=1,
          overlaid on top of this asset's own detail page with this asset
          preselected. */}
      {showNewJobCardModal && (
        <WorkOrderWizard
          currentUserId={context.userId}
          assets={newJobCardAssets}
          preselectedAssetId={asset.id}
          dismissHref={newJobCardDismissHref}
          activeWorkers={newJobCardActiveWorkers}
          canAssignAtCreation={canAssignAtCreation}
        />
      )}

      {sp.edit_asset && canEdit && (
        <AssetFormLoader context={context} assetId={asset.id} closeHref={tabHref} showViewAsset={false} />
      )}

      {/* Asset Site Movement / Deployment Tracking Unit 10G.65, Task 2/3 —
          same ?query=1 modal-overlay convention as the New Job Card wizard
          above. */}
      {showSendToSiteModal && (
        <LargeFormModal
          title="Send to Site"
          subtitle={`Record ${asset.asset_name} being sent to a work site or project location.`}
          closeHref={movementDismissHref}
        >
          <SendToSiteForm
            assetId={asset.id}
            dismissHref={movementDismissHref}
            locations={sendToSiteLocations}
            canManageLocations={canManageAssetLocations(context)}
          />
        </LargeFormModal>
      )}
      {showReceiveBackModal && activeMovement && (
        <LargeFormModal
          title="Receive Back"
          subtitle={`Record ${asset.asset_name} being received back from ${activeMovement.to_location}.`}
          closeHref={movementDismissHref}
        >
          <ReceiveBackForm
            assetId={asset.id}
            movementId={activeMovement.id}
            defaultReturnLocation={activeMovement.from_location ?? "Factory"}
            dismissHref={movementDismissHref}
          />
        </LargeFormModal>
      )}

      {/* ── Asset Identity Header ──────────────────────────────────────────── */}
      {/* Asset Detail Page Simplification Unit 10G.35, Task 2/8: the
          breadcrumb/Back link always go to Assets & Equipment now — the
          previous "Vehicles" crumb and "Back to Vehicles" link (routing
          into /assets/vehicles for vehicle-category assets) are gone, so
          this page never pushes a normal user into the old Vehicles &
          Mobile Equipment view. That route itself is untouched and still
          reachable directly. */}
      <div className="border-b border-[#DDE2EA] bg-white px-4 pb-0 pt-4 sm:px-6 sm:pt-5">
        <PageBreadcrumb
          items={[{ label: "Assets & Equipment", href: "/assets" }, { label: "Asset Details" }]}
        />
        <div className="mb-3">
          <BackLink href={registerHref(register)} label="Back to Assets & Equipment" variant="text" />
        </div>
        {(sp.error === "asset-permission-denied" || sp.error === "upload-permission") && (
          <p role="alert" className="mb-3 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-800">
            {ASSET_MANAGE_DENIED_MESSAGE}
          </p>
        )}

        <div className="flex flex-col gap-4 border-l-4 border-[#ED1C24] pl-4 sm:flex-row sm:items-start sm:justify-between">
          {/* Identity — Task 2: Asset code, Make / Asset Name, Asset Type, Status. */}
          <div className="min-w-0">
            <p className="text-xs font-black uppercase tracking-widest text-[#ED1C24]">
              {asset.asset_code}
            </p>
            <h1 className="mt-1 text-2xl font-black tracking-tight text-[#111827] sm:text-3xl">
              {asset.asset_name}
            </h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-[#4B5563]">
              <span>Asset Type: <span className="font-semibold text-[#111827]">{asset.category}</span></span>
            </div>
            <div className="mt-2.5 flex flex-wrap gap-2">
              <StatusBadge label={asset.status} tone={statusTone(asset.status)} />
              {/* Task 7 — a movement badge, kept separate from asset.status so
                  the existing status enum used by Job Card/CEO risk logic is
                  never touched. */}
              {(() => {
                const badge = getMovementBadge(activeMovement);
                return badge ? <StatusBadge label={badge.label} tone={badge.tone} /> : null;
              })()}
            </div>
          </div>

          {/* Action buttons */}
          <div className="flex flex-wrap gap-2 pb-2">
            {canManageMovements && !activeMovement && (
              <Link
                href={pageHref({ send_to_site: "1", tab: activeTab })}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm font-bold text-[#111827] transition hover:border-[#ED1C24] hover:text-[#ED1C24]"
              >
                <MapPin className="h-4 w-4" aria-hidden="true" />
                Send to Site
              </Link>
            )}
            {canManageMovements && activeMovement && (
              <Link
                href={pageHref({ receive_back: "1", tab: activeTab })}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm font-bold text-[#111827] transition hover:border-[#ED1C24] hover:text-[#ED1C24]"
              >
                <MapPin className="h-4 w-4" aria-hidden="true" />
                Receive Back
              </Link>
            )}
            {canManage && (
              <Link
                href={`?new_job_card=1&asset_id=${asset.id}${activeTab ? `&tab=${activeTab}` : ""}`}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#ED1C24] px-3 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e]"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                Create Job Card
              </Link>
            )}
            {canEdit && (
              <Link
                href={pageHref({ edit_asset: "1", tab: activeTab !== "overview" ? activeTab : null })}
                scroll={false}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm font-semibold text-[#111827] transition hover:bg-gray-50"
              >
                <Pencil className="h-4 w-4" aria-hidden="true" />
                Edit Asset
              </Link>
            )}
            {canPrint && (
              <Link
                href={`/assets/${asset.id}/history/print`}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm font-semibold text-[#111827] transition hover:bg-gray-50"
              >
                <Printer className="h-4 w-4" aria-hidden="true" />
                Print
              </Link>
            )}
          </div>
        </div>

        {/* Tab bar */}
        <div className="mt-3">
          <JobCardTabs
            label="Asset sections"
            tabs={TABS}
            activeTab={activeTab}
            hrefFor={Object.fromEntries(TABS.map((t) => [t.id, pageHref({ tab: t.id })]))}
          />
        </div>
      </div>

      <div className="space-y-5 p-4 pb-24 lg:p-6">
        {/* ── Summary cards ─────────────────────────────────────────────────── */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {/* Open repair orders */}
          <div
            className={`rounded-md border p-4 shadow-sm ${
              openCount > 0 ? "border-amber-200 bg-amber-50" : "border-[#E5E7EB] bg-white"
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <p
                className={`text-2xl font-black ${
                  openCount > 0 ? "text-amber-700" : "text-[#111827]"
                }`}
              >
                {openCount}
              </p>
              <Wrench
                className={`h-5 w-5 ${openCount > 0 ? "text-amber-500" : "text-[#D1D5DB]"}`}
                aria-hidden="true"
              />
            </div>
            <p className="mt-2 text-xs font-semibold text-[#4B5563]">Open Job Cards</p>
          </div>

          {/* Last repair date */}
          <div className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm">
            <div className="flex items-start justify-between gap-2">
              <p className="text-sm font-bold leading-tight text-[#111827]">
                {lastRepairedDate ? shortDate(lastRepairedDate) : "—"}
              </p>
              <Calendar className="h-5 w-5 text-[#D1D5DB]" aria-hidden="true" />
            </div>
            <p className="mt-2 text-xs font-semibold text-[#4B5563]">Last Repair Date</p>
            {!lastRepairedDate && (
              <p className="mt-0.5 text-[11px] text-[#9CA3AF]">No repair history</p>
            )}
          </div>

          {/* Total repair orders */}
          <div className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm">
            <div className="flex items-start justify-between gap-2">
              <p className="text-2xl font-black text-[#111827]">{totalRepairs}</p>
              <ClipboardList className="h-5 w-5 text-[#D1D5DB]" aria-hidden="true" />
            </div>
            <p className="mt-2 text-xs font-semibold text-[#4B5563]">Total Job Cards</p>
          </div>

          {/* Recent Materials — latest Materials Request line for this
              asset, derived through its linked Job Cards (Materials
              Requests are never linked to an asset directly). This is an
              overview pointer, not a workflow-condition metric: no
              "Waiting for Parts" / "Waiting Materials" wording here, since
              that is a Job Card state, not an asset-level fact. */}
          <div className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm">
            <div className="flex items-start justify-between gap-2">
              <p className="truncate text-sm font-bold leading-tight text-[#111827]">
                {recentMaterial ? recentMaterial.material_name : "—"}
              </p>
              <Package className="h-5 w-5 shrink-0 text-[#D1D5DB]" aria-hidden="true" />
            </div>
            <p className="mt-2 text-xs font-semibold text-[#4B5563]">Recent Materials</p>
            {recentMaterial ? (
              <p className="mt-0.5 text-[11px] text-[#6B7280]">
                Requested {recentMaterial.quantity_requested}
                {recentMaterial.issued_quantity > 0 ? ` · Issued ${recentMaterial.issued_quantity}` : ""}
                {" · "}
                {displayPartsRequestStatus(recentMaterial.parts_request_status)}
              </p>
            ) : (
              <p className="mt-0.5 text-[11px] text-[#9CA3AF]">No materials history</p>
            )}
          </div>
        </div>

        {/* ── OVERVIEW ──────────────────────────────────────────────────────── */}
        {/* Asset Detail Page Simplification Unit 10G.35, Task 3/4/7: the
            previous Overview (Main/Subcategory split, Brand/Serial Number,
            a Vehicle Information section gated to certain categories,
            Running Hours, Next Service, a dual Insurance/Registration
            Renewal Status, and a QR code card) is replaced by four simple
            sections matching the current Excel-based register exactly —
            Basic Details, Vehicle / Identification Details (shown for every
            asset type, not just vehicles — missing values read "—"),
            Location & Responsibility, and Remarks. No data was removed:
            fields this view no longer shows (serial/engine number, running
            hours, kilometer reading, purchase/warranty dates, next-service
            fields) are still in the database and still editable elsewhere
            if ever needed — they're just not part of the normal view. */}
        {activeTab === "overview" && (
          <div className="grid gap-5 lg:grid-cols-2">
            {/* Section 1 — Basic Details */}
            <section className="rounded-md border border-[#E5E7EB] bg-white p-5 shadow-sm">
              <p className="mb-4 text-[11px] font-black uppercase tracking-widest text-[#ED1C24]">
                Basic Details
              </p>
              <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
                <InfoRow label="Asset Type" value={asset.category} />
                <InfoRow label="Make / Asset Name" value={asset.asset_name} />
                <InfoRow label="Model / Year" value={modelOrYear} />
                <InfoRow label="File No." value={fileNumber || null} />
                <InfoRow label="Colour" value={colour || null} />
                <InfoRow label="Status" value={asset.status} />
              </dl>
            </section>

            {/* Section 2 — Vehicle / Identification Details. Shown for every
                asset type (Task 3) — a generator or compressor simply shows
                "—" for plate/chassis, which is expected, not an error. */}
            <section className="rounded-md border border-[#E5E7EB] bg-white p-5 shadow-sm">
              <p className="mb-4 text-[11px] font-black uppercase tracking-widest text-[#4B5563]">
                Vehicle / Identification Details
              </p>
              <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
                <InfoRow label="Plate No." value={asset.plate_number} />
                <InfoRow label="Chassis No." value={asset.chassis_number} />
                <div>
                  <dt className="text-xs font-semibold uppercase tracking-wide text-[#6B7280]">Registration Expires On</dt>
                  <dd className="mt-1 flex items-center gap-2 text-sm font-semibold text-[#111827]">
                    {rawAsset.registration_expiry_date ? (
                      <>
                        {shortDate(rawAsset.registration_expiry_date)}
                        <StatusBadge label={expiryStatus.status} tone={expiryStatus.tone} />
                      </>
                    ) : (
                      <span className="font-normal text-[#9CA3AF]">—</span>
                    )}
                  </dd>
                </div>
              </dl>
            </section>

            {/* Section 3 — Location & Responsibility */}
            <section className="rounded-md border border-[#E5E7EB] bg-white p-5 shadow-sm">
              <p className="mb-4 text-[11px] font-black uppercase tracking-widest text-[#4B5563]">
                Location &amp; Responsibility
              </p>
              <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
                {/* Current Location Mapping Bug Fix Unit 10G.48A, Task 4:
                    same relation-name-first-then-imported-text fallback the
                    CEO risk register already used (`a.departments?.name ??
                    a.location`) — this asset's `department_id` is never set
                    by the Excel importer (it only ever writes the plain
                    `location` text column), so in practice this still shows
                    the imported Current Location value; the relation is
                    just there first for the (rare, non-import) case an
                    asset does have a real department assigned. */}
                <InfoRow label="Department / Location" value={asset.departments?.name ?? asset.location} />
                <InfoRow label="Responsible Person / Driver" value={asset.assigned_operator_driver} />
              </dl>

              {/* Task 6 — compact, not crowded: one short block, not a
                  duplicate of the full Movements tab. */}
              <div className="mt-4 border-t border-[#F3F4F6] pt-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-[#6B7280]">Current Deployment</p>
                {activeMovement ? (
                  (() => {
                    const dayInfo = computeMovementDayInfo(activeMovement);
                    return (
                      <div className="mt-1.5">
                        <p className="text-sm font-semibold text-[#111827]">
                          At {activeMovement.to_location} since {shortDate(activeMovement.sent_date)}
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[#4B5563]">
                          <span>Days outside: <strong>{dayInfo.daysOutside}</strong></span>
                          {activeMovement.expected_return_date && (
                            <span>Expected return: <strong>{shortDate(activeMovement.expected_return_date)}</strong></span>
                          )}
                          {dayInfo.isOverdue && (
                            <span className="font-bold text-[#ED1C24]">Overdue by {dayInfo.overdueDays} day{dayInfo.overdueDays === 1 ? "" : "s"}</span>
                          )}
                        </p>
                      </div>
                    );
                  })()
                ) : (
                  <p className="mt-1.5 text-sm text-[#9CA3AF]">Not deployed</p>
                )}
              </div>
            </section>

            {/* Section 4 — Remarks */}
            <section className="rounded-md border border-[#E5E7EB] bg-white p-5 shadow-sm">
              <p className="mb-4 text-[11px] font-black uppercase tracking-widest text-[#4B5563]">
                Remarks
              </p>
              <p className="text-sm text-[#111827]">
                {asset.remarks || <span className="text-[#9CA3AF]">No remarks added.</span>}
              </p>
            </section>
          </div>
        )}

        {/* ── REPAIR ORDERS ─────────────────────────────────────────────────── */}
        {activeTab === "repair-orders" && (
          <div className="space-y-5">
            {/* A — Open repair orders */}
            {openOrders.length > 0 && (
              <section className="overflow-hidden rounded-md border border-amber-200 bg-white shadow-sm">
                <div className="flex items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-4 py-3">
                  <div>
                    <p className="text-[11px] font-black uppercase tracking-widest text-amber-700">
                      Active
                    </p>
                    <p className="mt-0.5 text-sm font-bold text-amber-900">
                      Open Job Cards ({openOrders.length})
                    </p>
                  </div>
                  {canManage && (
                    <Link
                      href={`?new_job_card=1&asset_id=${asset.id}${activeTab ? `&tab=${activeTab}` : ""}`}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[#ED1C24] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#c8181e]"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      New
                    </Link>
                  )}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[720px] text-left text-sm">
                    <thead className="bg-amber-50 text-xs font-bold uppercase text-amber-800">
                      <tr>
                        <th className="px-4 py-3">Job Card No</th>
                        <th className="px-4 py-3">Date</th>
                        <th className="px-4 py-3">Issue / Problem</th>
                        <th className="px-4 py-3">Priority</th>
                        <th className="px-4 py-3">Status</th>
                        <th className="px-4 py-3">Technician</th>
                        <th className="px-4 py-3 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-amber-100">
                      {openOrders.map((wo) => (
                        <tr key={wo.id} className="hover:bg-amber-50/40">
                          <td className="px-4 py-3">
                            <Link
                              href={`/maintenance/work-orders/${wo.id}`}
                              className="font-bold text-[#ED1C24] hover:underline"
                            >
                              {wo.work_order_number ?? "Draft"}
                            </Link>
                          </td>
                          <td className="px-4 py-3 text-[#4B5563]">{shortDate(wo.date_of_order)}</td>
                          <td className="max-w-[200px] px-4 py-3">
                            <span className="block truncate text-[#111827]">
                              {wo.operator_complaint ?? "—"}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <StatusBadge label={wo.priority} tone={priorityTone(wo.priority)} />
                          </td>
                          <td className="px-4 py-3">
                            <StatusBadge
                              label={displayStatus(wo.status)}
                              tone={woStatusTone(wo.status)}
                            />
                          </td>
                          <td className="px-4 py-3 text-[#4B5563]">
                            {wo.technician_names.length > 0 ? (
                              wo.technician_names.join(", ")
                            ) : (
                              <span className="text-[#9CA3AF]">Unassigned</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <Link
                              href={`/maintenance/work-orders/${wo.id}`}
                              className="inline-flex items-center gap-1 text-xs font-bold text-[#ED1C24] hover:underline"
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                              View
                            </Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* B — Repair history (all orders) */}
            <section className="overflow-hidden rounded-md border border-[#E5E7EB] bg-white shadow-sm">
              <div className="flex items-center justify-between gap-3 border-b border-[#E5E7EB] bg-gray-50 px-4 py-3">
                <div>
                  <p className="text-[11px] font-black uppercase tracking-widest text-[#4B5563]">
                    History
                  </p>
                  <p className="mt-0.5 text-sm font-bold text-[#111827]">
                    All Job Cards ({workOrders.length})
                  </p>
                </div>
                {canManage && (
                  <Link
                    href={`?new_job_card=1&asset_id=${asset.id}${activeTab ? `&tab=${activeTab}` : ""}`}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-semibold text-[#111827] hover:bg-gray-50"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    Create Job Card
                  </Link>
                )}
              </div>

              {workOrders.length === 0 ? (
                <div className="flex flex-col items-center gap-4 py-14 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#F5F6F8]">
                    <ClipboardList className="h-6 w-6 text-[#9CA3AF]" aria-hidden="true" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-[#374151]">No repair history yet</p>
                    <p className="mt-0.5 text-xs text-[#6B7280]">
                      Create the first job card for this asset.
                    </p>
                  </div>
                  {canManage && (
                    <Link
                      href={`?new_job_card=1&asset_id=${asset.id}${activeTab ? `&tab=${activeTab}` : ""}`}
                      className="inline-flex items-center gap-2 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white hover:bg-[#c8181e]"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      Create Job Card
                    </Link>
                  )}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[640px] text-left text-sm">
                    <thead className="bg-gray-50 text-xs font-bold uppercase text-[#4B5563]">
                      <tr>
                        <th className="px-4 py-3">Job Card No</th>
                        <th className="px-4 py-3">Date</th>
                        <th className="px-4 py-3">Issue / Problem</th>
                        <th className="px-4 py-3">Status</th>
                        <th className="px-4 py-3">Completed Date</th>
                        <th className="px-4 py-3 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E7EB]">
                      {workOrders.map((wo) => (
                        <tr key={wo.id} className="hover:bg-gray-50">
                          <td className="px-4 py-3">
                            <Link
                              href={`/maintenance/work-orders/${wo.id}`}
                              className="font-bold text-[#ED1C24] hover:underline"
                            >
                              {wo.work_order_number ?? "Draft"}
                            </Link>
                          </td>
                          <td className="px-4 py-3 text-[#4B5563]">{shortDate(wo.date_of_order)}</td>
                          <td className="max-w-[200px] px-4 py-3">
                            <span
                              className="block truncate text-[#111827]"
                              title={wo.operator_complaint ?? undefined}
                            >
                              {wo.operator_complaint ?? (
                                <span className="text-[#9CA3AF]">—</span>
                              )}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <StatusBadge
                              label={displayStatus(wo.status)}
                              tone={woStatusTone(wo.status)}
                            />
                          </td>
                          <td className="px-4 py-3 text-[#4B5563]">
                            {shortDate(wo.ending_datetime)}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <Link
                              href={`/maintenance/work-orders/${wo.id}`}
                              className="inline-flex items-center gap-1 text-xs font-bold text-[#ED1C24] hover:underline"
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                              View
                            </Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}

        {/* ── MATERIALS HISTORY ─────────────────────────────────────────────── */}
        {/* assets.id -> work_orders.asset_id -> parts_requests.work_order_id ->
            parts_request_items — Materials Requests are children of Job
            Cards, never linked to an asset directly, so this table is built
            entirely off the Job Cards already fetched for this asset. */}
        {activeTab === "materials-history" && (
          <section className="overflow-hidden rounded-md border border-[#E5E7EB] bg-white shadow-sm">
            <div className="flex items-center justify-between gap-3 border-b border-[#E5E7EB] bg-gray-50 px-4 py-3">
              <div>
                <p className="text-[11px] font-black uppercase tracking-widest text-[#4B5563]">
                  Materials
                </p>
                <p className="mt-0.5 text-sm font-bold text-[#111827]">
                  Materials History ({materialsHistory.length} record{materialsHistory.length !== 1 ? "s" : ""})
                </p>
              </div>
            </div>

            {materialsHistory.length === 0 ? (
              <div className="flex flex-col items-center gap-4 py-14 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#F5F6F8]">
                  <Package className="h-6 w-6 text-[#9CA3AF]" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-[#374151]">
                    No Materials Requests found for this asset.
                  </p>
                  <p className="mt-0.5 text-xs text-[#6B7280]">
                    Materials requested for this asset through a Job Card will appear here.
                  </p>
                </div>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[880px] text-left text-sm">
                  <thead className="bg-gray-50 text-xs font-bold uppercase text-[#4B5563]">
                    <tr>
                      <th className="px-4 py-3">Requested</th>
                      <th className="px-4 py-3">Job Card</th>
                      <th className="px-4 py-3">Materials Request</th>
                      <th className="px-4 py-3">Material</th>
                      <th className="px-4 py-3 text-right">Requested Qty</th>
                      <th className="px-4 py-3 text-right">Issued Qty</th>
                      <th className="px-4 py-3 text-right">Remaining Qty</th>
                      <th className="px-4 py-3">Request Status</th>
                      <th className="px-4 py-3">Job Card Status</th>
                      <th className="px-4 py-3 text-right">Links</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E7EB]">
                    {materialsHistory.map((row) => (
                      <tr key={row.item_id} className="hover:bg-gray-50">
                        <td className="px-4 py-3 text-[#4B5563]">{shortDate(row.requested_date)}</td>
                        <td className="px-4 py-3">
                          <Link
                            href={`/maintenance/work-orders/${row.work_order_id}`}
                            className="font-bold text-[#ED1C24] hover:underline"
                          >
                            {row.work_order_number ?? "—"}
                          </Link>
                        </td>
                        <td className="px-4 py-3">
                          <Link
                            href={`/store/parts-requests/${row.parts_request_id}`}
                            className="font-bold text-[#ED1C24] hover:underline"
                          >
                            {row.parts_request_number ?? "—"}
                          </Link>
                        </td>
                        <td className="px-4 py-3 font-semibold text-[#111827]">{row.material_name}</td>
                        <td className="px-4 py-3 text-right font-mono text-[#111827]">
                          {row.quantity_requested}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-[#111827]">
                          {row.issued_quantity}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-[#111827]">
                          {row.remaining_quantity}
                        </td>
                        <td className="px-4 py-3">
                          <StatusBadge
                            label={displayPartsRequestStatus(row.parts_request_status)}
                            tone={partsRequestStatusTone(row.parts_request_status)}
                          />
                        </td>
                        <td className="px-4 py-3">
                          <StatusBadge
                            label={displayStatus(row.work_order_status)}
                            tone={woStatusTone(row.work_order_status)}
                          />
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="flex justify-end gap-3">
                            <Link
                              href={`/maintenance/work-orders/${row.work_order_id}`}
                              className="inline-flex items-center gap-1 text-xs font-bold text-[#ED1C24] hover:underline"
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                              Job Card
                            </Link>
                            <Link
                              href={`/store/parts-requests/${row.parts_request_id}`}
                              className="inline-flex items-center gap-1 text-xs font-bold text-[#ED1C24] hover:underline"
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                              Materials Request
                            </Link>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* ── SITE MOVEMENT ─────────────────────────────────────────────────── */}
        {/* Asset Site Movement / Deployment Tracking Unit 10G.65, Task 5 —
            kept entirely separate from Job Cards/Materials History: this tab
            never reads or writes work_orders/parts_requests, and neither of
            those tabs reads asset_movements. */}
        {activeTab === "movements" && (
          <div className="space-y-5">
            {activeMovement ? (
              (() => {
                const dayInfo = computeMovementDayInfo(activeMovement);
                const line = movementStatusLine(activeMovement.status, dayInfo);
                return (
                  <section
                    className={`overflow-hidden rounded-md border shadow-sm ${
                      dayInfo.isOverdue ? "border-red-200 bg-red-50" : "border-blue-200 bg-blue-50"
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3 p-4">
                      <div className="min-w-0">
                        <p
                          className={`text-[11px] font-black uppercase tracking-widest ${
                            dayInfo.isOverdue ? "text-red-700" : "text-blue-700"
                          }`}
                        >
                          Active Deployment
                        </p>
                        <p className="mt-1 text-lg font-black text-[#111827]">{activeMovement.to_location}</p>
                        <dl className="mt-2 grid gap-x-6 gap-y-2 sm:grid-cols-2">
                          <div>
                            <dt className="text-xs font-semibold uppercase tracking-wide text-[#6B7280]">Sent Date</dt>
                            <dd className="text-sm font-semibold text-[#111827]">{shortDate(activeMovement.sent_date)}</dd>
                          </div>
                          <div>
                            <dt className="text-xs font-semibold uppercase tracking-wide text-[#6B7280]">Expected Return</dt>
                            <dd className="text-sm font-semibold text-[#111827]">{shortDate(activeMovement.expected_return_date)}</dd>
                          </div>
                          <div>
                            <dt className="text-xs font-semibold uppercase tracking-wide text-[#6B7280]">Days Outside</dt>
                            <dd className="text-sm font-semibold text-[#111827]">{dayInfo.daysOutside}</dd>
                          </div>
                          <div>
                            <dt className="text-xs font-semibold uppercase tracking-wide text-[#6B7280]">Responsible Person / Driver</dt>
                            <dd className="text-sm font-semibold text-[#111827]">{activeMovement.responsible_person ?? "—"}</dd>
                          </div>
                          {activeMovement.purpose && (
                            <div className="sm:col-span-2">
                              <dt className="text-xs font-semibold uppercase tracking-wide text-[#6B7280]">Purpose</dt>
                              <dd className="text-sm text-[#111827]">{activeMovement.purpose}</dd>
                            </div>
                          )}
                        </dl>
                        <p className={`mt-3 text-sm font-bold ${dayInfo.isOverdue ? "text-[#ED1C24]" : "text-blue-700"}`}>
                          {line.text}
                        </p>
                      </div>
                      {canManageMovements && (
                        <Link
                          href={`?receive_back=1&tab=movements`}
                          className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[#ED1C24] px-3 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e]"
                        >
                          <MapPin className="h-4 w-4" aria-hidden="true" />
                          Receive Back
                        </Link>
                      )}
                    </div>
                  </section>
                );
              })()
            ) : (
              <div className="flex flex-col items-center gap-3 rounded-md border border-[#E5E7EB] bg-white py-10 text-center shadow-sm">
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#F5F6F8]">
                  <MapPin className="h-6 w-6 text-[#9CA3AF]" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-[#374151]">Not deployed</p>
                  <p className="mt-0.5 text-xs text-[#6B7280]">This asset is not currently sent to a site.</p>
                </div>
                {canManageMovements && (
                  <Link
                    href="?send_to_site=1&tab=movements"
                    className="inline-flex items-center gap-2 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white hover:bg-[#c8181e]"
                  >
                    <MapPin className="h-4 w-4" aria-hidden="true" />
                    Send to Site
                  </Link>
                )}
              </div>
            )}

            {/* Movement history table */}
            <section className="overflow-hidden rounded-md border border-[#E5E7EB] bg-white shadow-sm">
              <div className="border-b border-[#E5E7EB] bg-gray-50 px-4 py-3">
                <p className="text-[11px] font-black uppercase tracking-widest text-[#4B5563]">History</p>
                <p className="mt-0.5 text-sm font-bold text-[#111827]">
                  Movement History ({movementHistory.length})
                </p>
              </div>

              {movementHistory.length === 0 ? (
                <div className="flex flex-col items-center gap-3 py-14 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#F5F6F8]">
                    <MapPin className="h-6 w-6 text-[#9CA3AF]" aria-hidden="true" />
                  </div>
                  <p className="text-sm font-semibold text-[#374151]">No site movements recorded yet.</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[900px] text-left text-sm">
                    <thead className="bg-gray-50 text-xs font-bold uppercase text-[#4B5563]">
                      <tr>
                        <th className="px-4 py-3">To Location</th>
                        <th className="px-4 py-3">Sent Date</th>
                        <th className="px-4 py-3">Expected Return</th>
                        <th className="px-4 py-3">Returned Date</th>
                        <th className="px-4 py-3">Days Outside</th>
                        <th className="px-4 py-3">Status</th>
                        <th className="px-4 py-3">Sent By</th>
                        <th className="px-4 py-3">Received By</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E7EB]">
                      {movementHistory.map((m) => {
                        const dayInfo = computeMovementDayInfo(m);
                        const tone = m.status === "RETURNED" ? "green" : dayInfo.isOverdue ? "red" : m.status === "CANCELLED" ? "gray" : "blue";
                        const label = m.status === "RETURNED" ? "Returned" : m.status === "CANCELLED" ? "Cancelled" : dayInfo.isOverdue ? "Overdue" : "Active";
                        return (
                          <tr key={m.id} className="hover:bg-gray-50">
                            <td className="px-4 py-3 font-semibold text-[#111827]">{m.to_location}</td>
                            <td className="px-4 py-3 text-[#4B5563]">{shortDate(m.sent_date)}</td>
                            <td className="px-4 py-3 text-[#4B5563]">{shortDate(m.expected_return_date)}</td>
                            <td className="px-4 py-3 text-[#4B5563]">{shortDate(m.actual_return_date)}</td>
                            <td className="px-4 py-3 text-[#4B5563]">{dayInfo.daysOutside}</td>
                            <td className="px-4 py-3">
                              <StatusBadge label={label} tone={tone} />
                            </td>
                            <td className="px-4 py-3 text-[#4B5563]">
                              {m.sent_by_user_id ? movementUserNames.get(m.sent_by_user_id) ?? "—" : "—"}
                            </td>
                            <td className="px-4 py-3 text-[#4B5563]">
                              {m.received_by_user_id ? movementUserNames.get(m.received_by_user_id) ?? "—" : "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}

        {/* ── DOCUMENTS ─────────────────────────────────────────────────────── */}
        {activeTab === "documents" && (
          <AssetDocumentsPanel
            assetId={asset.id}
            assetLabel={`${asset.asset_name}${asset.plate_number ? ` (${asset.plate_number})` : ""} — ${asset.asset_code}`}
            documents={documentViews}
            history={documentHistory}
            canManage={canManageDocuments}
            todayKey={kuwaitDateKey(new Date())}
            maxFileBytes={maxDocumentBytes}
            autoOpen={{ upload: isDocumentCategory(sp.upload) ? sp.upload : undefined, renewId: sp.renew }}
          />
        )}

        {/* ── SERVICE CONTRACTS ─────────────────────────────────────────────── */}
        {activeTab === "service-contracts" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-[11px] font-black uppercase tracking-widest text-[#ED1C24]">
                  Service Contracts &amp; Warranty
                </p>
                <p className="mt-0.5 text-sm text-[#4B5563]">
                  Service agreements and warranties covering this asset.
                </p>
              </div>
              {canEditContracts && (
                <Link
                  href={`/assets/service-contracts?asset_id=${asset.id}&open=new`}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#ED1C24] px-3 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e]"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Add Service Contract / Warranty
                </Link>
              )}
            </div>

            {assetContracts.length === 0 ? (
              <div className="flex flex-col items-center gap-4 rounded-md border border-[#E5E7EB] bg-white py-14 text-center shadow-sm">
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#F5F6F8]">
                  <FileText className="h-6 w-6 text-[#9CA3AF]" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-[#374151]">No service contracts or warranties yet</p>
                  {canEditContracts && (
                    <p className="mt-0.5 text-xs text-[#6B7280]">
                      Add a service contract or warranty for this asset to track its coverage and expiry.
                    </p>
                  )}
                </div>
                {canEditContracts && (
                  <Link
                    href={`/assets/service-contracts?asset_id=${asset.id}&open=new`}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e]"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    Add Contract / Warranty
                  </Link>
                )}
              </div>
            ) : (
              <div className="overflow-hidden rounded-md border border-[#E5E7EB] bg-white shadow-sm">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="border-b border-[#E5E7EB] bg-[#F9FAFB] text-left text-xs font-bold uppercase tracking-wide text-[#4B5563]">
                      <tr>
                        <th className="whitespace-nowrap px-4 py-3">Status</th>
                        <th className="whitespace-nowrap px-4 py-3">Type / Title</th>
                        <th className="whitespace-nowrap px-4 py-3">Provider</th>
                        <th className="whitespace-nowrap px-4 py-3">Coverage</th>
                        <th className="whitespace-nowrap px-4 py-3">Renewal</th>
                        <th className="whitespace-nowrap px-4 py-3">Frequency</th>
                        <th className="whitespace-nowrap px-4 py-3">Files</th>
                        <th className="whitespace-nowrap px-4 py-3">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F3F4F6]">
                      {assetContracts.map((c) => {
                        const meta = computeContractStatus(c.end_date, c.contract_status);
                        const fmtD = (d: Date | null) =>
                          d
                            ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" }).format(d)
                            : "—";
                        return (
                          <tr key={c.id} className="hover:bg-gray-50">
                            <td className="whitespace-nowrap px-4 py-3">
                              <span
                                className={`inline-flex items-center rounded-md border px-2.5 py-1 text-xs font-semibold ${
                                  meta.tone === "green"
                                    ? "border-green-200 bg-green-50 text-green-700"
                                    : meta.tone === "amber"
                                    ? "border-amber-200 bg-amber-50 text-amber-700"
                                    : meta.tone === "red"
                                    ? "border-red-200 bg-red-50 text-red-700"
                                    : "border-gray-200 bg-gray-50 text-gray-700"
                                }`}
                              >
                                {meta.label}
                              </span>
                            </td>
                            <td className="min-w-[13rem] px-4 py-3">
                              <span
                                className={`inline-flex items-center rounded-md border px-2.5 py-1 text-xs font-semibold ${
                                  readRecordType(c.record_type) === "warranty"
                                    ? "border-blue-200 bg-blue-50 text-blue-700"
                                    : "border-gray-200 bg-gray-50 text-gray-700"
                                }`}
                              >
                                {RECORD_WORDING[readRecordType(c.record_type)].typeLabel}
                              </span>
                              <p className="mt-1 font-semibold text-[#111827]">{c.contract_title}</p>
                            </td>
                            <td className="min-w-[9rem] px-4 py-3 text-[#111827]">{c.service_company}</td>
                            <td className="whitespace-nowrap px-4 py-3">
                              <span className="block text-[#4B5563]">{fmtD(c.start_date)} –</span>
                              <span
                                className={
                                  meta.label === "Expired"
                                    ? "font-bold text-[#ED1C24]"
                                    : meta.label === "Expiring Soon"
                                    ? "font-bold text-[#F59E0B]"
                                    : "text-[#4B5563]"
                                }
                              >
                                {fmtD(c.end_date)}
                                {meta.label === "Expiring Soon" && (
                                  <span className="ml-1 text-xs text-[#F59E0B]">
                                    ({meta.days}d)
                                  </span>
                                )}
                                {meta.label === "Expired" && (
                                  <span className="ml-1 text-xs text-[#ED1C24]">
                                    ({Math.abs(meta.days)}d ago)
                                  </span>
                                )}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-[#4B5563]">
                              {fmtD(c.renewal_date ?? null)}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-[#4B5563]">{c.service_frequency}</td>
                            <td className="whitespace-nowrap px-4 py-3 text-[#4B5563]">
                              {c._count.attachments > 0 ? c._count.attachments : "—"}
                            </td>
                            <td className="px-4 py-3">
                              {/* Details and files open in the module's record view. */}
                              <Link
                                href={`/assets/service-contracts?view=${c.id}`}
                                className="text-xs font-bold text-[#ED1C24] hover:underline"
                                aria-label={`View ${c.contract_title}`}
                              >
                                View
                              </Link>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── HISTORY ───────────────────────────────────────────────────────── */}
        {activeTab === "history" && (
          <section className="overflow-hidden rounded-md border border-[#E5E7EB] bg-white shadow-sm">
            <div className="border-b border-[#E5E7EB] bg-gray-50 px-4 py-3">
              <p className="text-[11px] font-black uppercase tracking-widest text-[#4B5563]">
                Activity
              </p>
              <p className="mt-0.5 text-sm font-bold text-[#111827]">Asset History</p>
            </div>

            {historyEvents.length === 0 ? (
              <div className="flex flex-col items-center gap-3 py-14 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#F5F6F8]">
                  <Clock3 className="h-6 w-6 text-[#9CA3AF]" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-[#374151]">
                    No history available for this asset yet.
                  </p>
                </div>
              </div>
            ) : (
              <div className="divide-y divide-[#E5E7EB]">
                {historyEvents.map((event) => (
                  <div key={event.id} className="flex items-start gap-3 px-4 py-3">
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#F5F6F8]">
                      <CheckCircle2 className="h-3.5 w-3.5 text-[#6B7280]" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-[#111827]">{event.text}</p>
                      <p className="mt-0.5 text-xs text-[#9CA3AF]">
                        {event.date.toLocaleDateString("en-US", {
                          month: "short",
                          day: "numeric",
                          year: "numeric",
                        })}
                        {event.by ? ` · by ${event.by}` : ""}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </>
  );
}
