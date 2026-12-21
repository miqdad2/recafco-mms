"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, FileText, Loader2, Paperclip, Plus, Printer, X, XCircle } from "lucide-react";

import type { ServiceContractDetail } from "@/app/actions/service-contracts";
import { PageHeader } from "@/components/ui/page-header";
import { PageBackButton } from "@/components/layout/page-back-button";
import { headerPrimaryBtn, headerSecondaryBtn } from "@/components/layout/header-actions";
import { StatusBadge } from "@/components/ui/status-badge";
import { ServiceContractDetailView } from "@/components/assets/service-contract-detail";
import { ServiceContractForm, SERVICE_CONTRACT_FORM_ID, type AssetOption } from "@/components/assets/service-contract-form";
import {
  MODULE_DESCRIPTION,
  MODULE_TITLE,
  RECORD_FILTER_OPTIONS,
  RECORD_WORDING,
  type RecordType,
  type RecordTypeFilter,
} from "@/lib/assets/service-contract-record";
import { cn } from "@/lib/utils";

export type { AssetOption };

// ── Prop types (plain JSON-safe) ───────────────────────────────────────────────

export type ContractRow = {
  id: string;
  record_type: RecordType;
  asset_id: string;
  asset_code: string | null;
  asset_name: string | null;
  contract_title: string;
  service_company: string;
  contract_number: string | null;
  start_date: string;
  end_date: string;
  renewal_date: string | null;
  service_frequency: string;
  status_label: string;
  status_tone: "green" | "amber" | "red" | "gray";
  days_until_expiry: number;
  attachment_count: number;
};

export interface ServiceContractsShellProps {
  contracts: ContractRow[];
  assets: AssetOption[];
  autoOpen: boolean;
  preselectedAssetId: string | null;
  initialFilter: RecordTypeFilter;
  initialViewId: string | null;
  // canManageServiceContracts: create, edit and file management. Read-only
  // roles get no create buttons; the server actions refuse them regardless.
  canManage: boolean;
}

type ModalState = { kind: "closed" } | { kind: "create" } | { kind: "view"; id: string } | { kind: "edit"; detail: ServiceContractDetail };

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtDate(iso: string | null | undefined) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" }).format(new Date(iso));
}

/** Keep ?view= / ?type= in the address bar without a navigation. */
function setQuery(update: Record<string, string | null>) {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(update)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  url.searchParams.delete("open");
  window.history.replaceState(window.history.state, "", url.toString());
}

// ── KPI card ──────────────────────────────────────────────────────────────────

function KpiCard({
  title,
  value,
  tone,
  icon: Icon,
}: {
  title: string;
  value: number;
  tone: "green" | "amber" | "red";
  icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
}) {
  const bg = { green: "bg-[#16A34A]", amber: "bg-[#F59E0B]", red: "bg-[#ED1C24]" }[tone];
  return (
    <div className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className={`rounded-md p-2 text-white ${bg}`}>
          <Icon className="h-4 w-4" aria-hidden />
        </div>
        <span className="text-2xl font-black text-[#111827]">{value}</span>
      </div>
      <p className="mt-3 text-xs font-black uppercase tracking-wide text-[#4B5563]">{title}</p>
    </div>
  );
}

// ── Modal ─────────────────────────────────────────────────────────────────────

function Modal({
  title,
  onClose,
  locked,
  footer,
  children,
}: {
  title: string;
  onClose: () => void;
  // Saving or uploading: closing would hide the result.
  locked: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !locked) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [locked, onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4">
      <div className="absolute inset-0 bg-black/50" onClick={locked ? undefined : onClose} aria-hidden="true" />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="sc-modal-title"
        className="relative z-10 flex max-h-[100dvh] w-full max-w-3xl flex-col rounded-t-xl bg-white shadow-2xl sm:max-h-[90vh] sm:rounded-xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[#E5E7EB] px-4 py-4 sm:px-6">
          <h2 id="sc-modal-title" className="min-w-0 text-base font-black text-[#111827] [overflow-wrap:anywhere]">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={locked}
            className="flex min-h-11 min-w-11 items-center justify-center rounded-md text-[#6B7280] transition hover:bg-gray-100 hover:text-[#111827] disabled:opacity-40"
            aria-label="Close"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">{children}</div>
        {footer && <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[#E5E7EB] bg-white px-4 py-3 sm:px-6">{footer}</div>}
      </div>
    </div>
  );
}

const saveBtn =
  "flex min-h-11 flex-1 items-center justify-center gap-2 rounded-md bg-[#ED1C24] px-5 text-sm font-bold text-white transition hover:bg-[#c8181e] disabled:opacity-60 sm:flex-none";
const cancelBtn =
  "min-h-11 rounded-md border border-[#E5E7EB] bg-white px-5 text-sm font-bold text-[#4B5563] transition hover:bg-gray-50 disabled:opacity-50";

// ── Main shell ────────────────────────────────────────────────────────────────

export function ServiceContractsShell({
  contracts,
  assets,
  autoOpen,
  preselectedAssetId,
  initialFilter,
  initialViewId,
  canManage,
}: ServiceContractsShellProps) {
  const router = useRouter();
  const [modal, setModal] = useState<ModalState>(
    initialViewId ? { kind: "view", id: initialViewId } : autoOpen && canManage ? { kind: "create" } : { kind: "closed" }
  );
  const [filter, setFilter] = useState<RecordTypeFilter>(initialFilter);
  const [pending, setPending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [viewTitle, setViewTitle] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!successMsg) return;
    const timer = setTimeout(() => setSuccessMsg(null), 6000);
    return () => clearTimeout(timer);
  }, [successMsg]);

  const shown = useMemo(() => (filter === "all" ? contracts : contracts.filter((c) => c.record_type === filter)), [contracts, filter]);
  const counts = useMemo(
    () => ({
      active: shown.filter((c) => c.status_label === "Active").length,
      expiring: shown.filter((c) => c.status_label === "Expiring Soon").length,
      expired: shown.filter((c) => c.status_label === "Expired").length,
      contracts: contracts.filter((c) => c.record_type === "service_contract").length,
      warranties: contracts.filter((c) => c.record_type === "warranty").length,
    }),
    [contracts, shown]
  );

  const close = useCallback(() => {
    setModal({ kind: "closed" });
    setViewTitle(null);
    setQuery({ view: null, asset_id: null });
  }, []);
  const openView = (id: string) => {
    setViewTitle(null);
    setModal({ kind: "view", id });
    setQuery({ view: id });
  };
  const onDetailLoaded = useCallback((detail: ServiceContractDetail | null) => {
    setViewTitle(detail ? detail.contractTitle : null);
  }, []);

  function chooseFilter(next: RecordTypeFilter) {
    setFilter(next);
    setQuery({ type: next === "all" ? null : next });
  }

  const locked = pending || uploading;
  const modalTitle =
    modal.kind === "create"
      ? "New Service Contract / Warranty"
      : modal.kind === "edit"
        ? `Edit ${RECORD_WORDING[modal.detail.recordType].typeLabel}`
        : (viewTitle ?? "Service Contract / Warranty");

  const formFooter = (label: string) =>
    uploading ? undefined : (
      <>
        <button type="submit" form={SERVICE_CONTRACT_FORM_ID} disabled={pending || (modal.kind === "create" && assets.length === 0)} className={saveBtn}>
          {pending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {pending ? "Saving…" : label}
        </button>
        <button type="button" onClick={() => (modal.kind === "edit" ? setModal({ kind: "view", id: modal.detail.id }) : close())} disabled={pending} className={cancelBtn}>
          Cancel
        </button>
      </>
    );

  return (
    <>
      <PageHeader
        title={MODULE_TITLE}
        description={MODULE_DESCRIPTION}
        actions={
          <>
            {/* Back, New, Print Report — other modules are in the sidebar.
                New needs canManage; Back and Print need only assets.view. */}
            <PageBackButton />
            {canManage && (
              <button type="button" onClick={() => setModal({ kind: "create" })} className={headerPrimaryBtn}>
                <Plus className="h-4 w-4" aria-hidden />
                New Service Contract / Warranty
              </button>
            )}
            <Link href="/reports/service-contracts-expiry/print" className={headerSecondaryBtn}>
              <Printer className="h-4 w-4" aria-hidden />
              Print Report
            </Link>
          </>
        }
      />

      <div className="space-y-4 p-4 lg:p-6">
        {successMsg && (
          <div role="status" className="flex items-center gap-3 rounded-md border border-green-200 bg-green-50 px-4 py-3 text-sm">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" aria-hidden />
            <span className="font-semibold text-green-700">{successMsg}</span>
          </div>
        )}

        {contracts.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div role="radiogroup" aria-label="Show records" className="inline-flex rounded-md border border-[#E5E7EB] bg-white p-1 shadow-sm">
              {RECORD_FILTER_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={filter === option.value}
                  onClick={() => chooseFilter(option.value)}
                  className={cn(
                    "min-h-10 rounded px-3 text-sm font-bold transition",
                    filter === option.value ? "bg-[#2b2b2b] text-white" : "text-[#4B5563] hover:bg-gray-100"
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-[#4B5563]">
              {counts.contracts} service contract{counts.contracts === 1 ? "" : "s"} · {counts.warranties} warrant{counts.warranties === 1 ? "y" : "ies"}
            </p>
          </div>
        )}

        {/* KPI cards: the status of the records shown by the filter. */}
        <section className="grid grid-cols-3 gap-3" aria-label="Coverage status">
          <KpiCard title="Active" value={counts.active} tone="green" icon={CheckCircle2} />
          <KpiCard title="Expiring Soon" value={counts.expiring} tone="amber" icon={AlertTriangle} />
          <KpiCard title="Expired" value={counts.expired} tone="red" icon={XCircle} />
        </section>

        {contracts.length === 0 ? (
          <div className="rounded-md border border-[#E5E7EB] bg-white shadow-sm">
            <div className="flex flex-col items-center gap-6 px-4 py-20 text-center">
              <div className="flex h-16 w-16 items-center justify-center rounded-full border border-[#E5E7EB] bg-[#F5F6F8]">
                <FileText className="h-8 w-8 text-[#9CA3AF]" aria-hidden />
              </div>
              <div>
                <h2 className="text-lg font-black text-[#111827]">No service contracts or warranties yet</h2>
                {canManage && (
                  <p className="mt-2 text-sm leading-relaxed text-[#4B5563]">
                    Add a service contract or warranty for an asset to track its coverage and expiry.
                  </p>
                )}
              </div>
              {canManage && (
                <button
                  type="button"
                  onClick={() => setModal({ kind: "create" })}
                  className="inline-flex min-h-11 items-center gap-2 rounded-md bg-[#ED1C24] px-5 text-sm font-bold text-white transition hover:bg-[#c8181e]"
                >
                  <Plus className="h-4 w-4" aria-hidden />
                  Add Contract / Warranty
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="overflow-hidden rounded-md border border-[#E5E7EB] bg-white shadow-sm">
            <div className="border-b border-[#E5E7EB] px-5 py-3">
              <h2 className="text-sm font-bold text-[#111827]">
                {filter === "all" ? "All Records" : RECORD_FILTER_OPTIONS.find((o) => o.value === filter)?.label}
              </h2>
              <p className="text-xs text-[#4B5563]">
                {shown.length} record{shown.length !== 1 ? "s" : ""}
              </p>
            </div>
            {shown.length === 0 ? (
              <p className="px-5 py-10 text-center text-sm text-[#4B5563]">
                No {filter === "warranty" ? "warranties" : "service contracts"} yet.
              </p>
            ) : (
              <>
              {/* Phones: one card per record, so View is never off-screen. */}
              <ul className="divide-y divide-[#F3F4F6] sm:hidden" aria-label="Records">
                {shown.map((c) => (
                  <li key={c.id} className="space-y-2 px-4 py-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <StatusBadge label={c.status_label} tone={c.status_tone} />
                      <StatusBadge label={RECORD_WORDING[c.record_type].typeLabel} tone={c.record_type === "warranty" ? "blue" : "gray"} />
                      {c.attachment_count > 0 && (
                        <span className="inline-flex items-center gap-1 text-xs text-[#4B5563]">
                          <Paperclip className="h-3.5 w-3.5" aria-hidden />
                          {c.attachment_count} file{c.attachment_count === 1 ? "" : "s"}
                        </span>
                      )}
                    </div>
                    <p className="font-semibold text-[#111827] [overflow-wrap:anywhere]">{c.contract_title}</p>
                    <p className="text-sm text-[#4B5563] [overflow-wrap:anywhere]">
                      {c.service_company}
                      {c.asset_code ? ` · ${c.asset_code} — ${c.asset_name}` : ""}
                    </p>
                    <p className="text-sm text-[#4B5563]">
                      {fmtDate(c.start_date)} – <span className={c.status_label === "Expired" ? "font-bold text-[#ED1C24]" : c.status_label === "Expiring Soon" ? "font-bold text-[#B45309]" : undefined}>{fmtDate(c.end_date)}</span>
                      {c.status_label === "Expiring Soon" && ` (${c.days_until_expiry}d)`}
                      {c.status_label === "Expired" && ` (${Math.abs(c.days_until_expiry)}d ago)`}
                    </p>
                    <button
                      type="button"
                      onClick={() => openView(c.id)}
                      className="min-h-11 w-full rounded-md border border-[#E5E7EB] text-sm font-bold text-[#ED1C24] hover:bg-red-50"
                      aria-label={`View ${c.contract_title}`}
                    >
                      View
                    </button>
                  </li>
                ))}
              </ul>
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full text-sm">
                  <thead className="whitespace-nowrap border-b border-[#E5E7EB] bg-[#F9FAFB] text-left text-xs font-bold uppercase tracking-wide text-[#4B5563]">
                    <tr>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3">Type / Title</th>
                      <th className="px-4 py-3">Asset</th>
                      <th className="px-4 py-3">Provider</th>
                      <th className="px-4 py-3">Coverage</th>
                      <th className="px-4 py-3">Renewal</th>
                      <th className="px-4 py-3">Frequency</th>
                      <th className="px-4 py-3">Files</th>
                      <th className="px-4 py-3">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F3F4F6]">
                    {shown.map((c) => (
                      <tr key={c.id} className="hover:bg-gray-50">
                        <td className="whitespace-nowrap px-4 py-3">
                          <StatusBadge label={c.status_label} tone={c.status_tone} />
                        </td>
                        <td className="min-w-[11rem] px-4 py-3">
                          <StatusBadge label={RECORD_WORDING[c.record_type].typeLabel} tone={c.record_type === "warranty" ? "blue" : "gray"} />
                          <p className="mt-1 font-semibold text-[#111827]">{c.contract_title}</p>
                        </td>
                        <td className="min-w-[8rem] px-4 py-3">
                          {c.asset_code ? (
                            <Link href={`/assets/${c.asset_id}?tab=service-contracts`} className="text-xs font-bold text-[#ED1C24] hover:underline">
                              {c.asset_code} — {c.asset_name}
                            </Link>
                          ) : (
                            <span className="text-[#9CA3AF]">—</span>
                          )}
                        </td>
                        <td className="min-w-[8rem] px-4 py-3 text-[#111827]">{c.service_company}</td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <span className="block text-[#4B5563]">{fmtDate(c.start_date)} –</span>
                          <span
                            className={
                              c.status_label === "Expired"
                                ? "font-bold text-[#ED1C24]"
                                : c.status_label === "Expiring Soon"
                                  ? "font-bold text-[#F59E0B]"
                                  : "text-[#4B5563]"
                            }
                          >
                            {fmtDate(c.end_date)}
                            {c.status_label === "Expiring Soon" && <span className="ml-1 text-xs text-[#F59E0B]">({c.days_until_expiry}d)</span>}
                            {c.status_label === "Expired" && <span className="ml-1 text-xs text-[#ED1C24]">({Math.abs(c.days_until_expiry)}d ago)</span>}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-[#4B5563]">{fmtDate(c.renewal_date)}</td>
                        <td className="whitespace-nowrap px-4 py-3 text-[#4B5563]">{c.service_frequency}</td>
                        <td className="whitespace-nowrap px-4 py-3 text-[#4B5563]">
                          {c.attachment_count > 0 ? (
                            <span className="inline-flex items-center gap-1" aria-label={`${c.attachment_count} files`}>
                              <Paperclip className="h-3.5 w-3.5" aria-hidden />
                              {c.attachment_count}
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => openView(c.id)}
                            className="min-h-9 text-xs font-bold text-[#ED1C24] hover:underline"
                            aria-label={`View ${c.contract_title}`}
                          >
                            View
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              </>
            )}
          </div>
        )}
      </div>

      {modal.kind === "create" && canManage && (
        <Modal title={modalTitle} onClose={close} locked={locked} footer={formFooter("Save")}>
          <ServiceContractForm
            mode="create"
            assets={assets}
            preselectedAssetId={preselectedAssetId}
            canAttach={canManage}
            onPendingChange={setPending}
            onUploadingChange={setUploading}
            onSaved={({ id, recordType, uploaded }) => {
              setSuccessMsg(`${RECORD_WORDING[recordType].typeLabel} saved${uploaded ? " with its files" : ""}.`);
              router.refresh();
              if (uploaded) openView(id);
              else close();
            }}
          />
        </Modal>
      )}

      {modal.kind === "edit" && (
        <Modal title={modalTitle} onClose={() => setModal({ kind: "view", id: modal.detail.id })} locked={locked} footer={formFooter("Save")}>
          <ServiceContractForm
            mode="edit"
            assets={assets}
            initial={modal.detail}
            canAttach={canManage}
            onPendingChange={setPending}
            onSaved={({ id, recordType }) => {
              setSuccessMsg(`${RECORD_WORDING[recordType].typeLabel} updated.`);
              router.refresh();
              setRefreshKey((k) => k + 1);
              setModal({ kind: "view", id });
            }}
          />
        </Modal>
      )}

      {modal.kind === "view" && (
        <Modal
          title={modalTitle}
          onClose={() => {
            close();
            router.refresh();
          }}
          locked={false}
          footer={
            <button
              type="button"
              className={cancelBtn}
              onClick={() => {
                close();
                router.refresh();
              }}
            >
              Close
            </button>
          }
        >
          <ServiceContractDetailView contractId={modal.id} refreshKey={refreshKey} onLoaded={onDetailLoaded} onEdit={(detail) => setModal({ kind: "edit", detail })} />
        </Modal>
      )}
    </>
  );
}
