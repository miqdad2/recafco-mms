"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import { Download, ExternalLink, FileImage, FileSpreadsheet, FileText, Loader2, Trash2 } from "lucide-react";

import {
  deleteServiceContractAttachmentAction,
  getServiceContractDetailAction,
  type ServiceContractAttachment,
  type ServiceContractDetail,
} from "@/app/actions/service-contracts";
import { RecordUpload } from "@/components/files/record-upload";
import { StatusBadge } from "@/components/ui/status-badge";
import { ATTACHMENTS_HELP, CONTRACT_DOCUMENT_TYPES, defaultDocumentType, RECORD_WORDING } from "@/lib/assets/service-contract-record";

function fmtDate(iso: string | null) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));
}

function fmtSize(bytes: number | null) {
  if (!bytes) return null;
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function Field({ label, value, wide }: { label: string; value: string | null; wide?: boolean }) {
  return (
    <div className={wide ? "sm:col-span-2" : undefined}>
      <dt className="text-xs font-bold text-[#6B7280]">{label}</dt>
      <dd className="mt-0.5 whitespace-pre-wrap text-sm text-[#111827] [overflow-wrap:anywhere]">{value || "—"}</dd>
    </div>
  );
}

function AttachmentRow({ file, canRemove, onRemoved }: { file: ServiceContractAttachment; canRemove: boolean; onRemoved: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [isPending, start] = useTransition();
  const Icon = /\.(jpe?g|png|webp|gif)$/i.test(file.fileName) ? FileImage : /\.xlsx?$/i.test(file.fileName) ? FileSpreadsheet : FileText;
  const meta = [file.documentType, fmtSize(file.fileSize), file.uploadedBy, new Intl.DateTimeFormat("en-GB", { dateStyle: "medium" }).format(new Date(file.createdAt))]
    .filter(Boolean)
    .join(" · ");
  const action = "focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-md px-3 text-sm font-bold";

  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-gray-100 text-[#111827]">
          <Icon className="h-4 w-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1 basis-48">
          <p className="text-sm font-bold text-[#111827] [overflow-wrap:anywhere]">{file.fileName}</p>
          <p className="text-xs text-[#6B7280]">{meta}</p>
          {file.remarks && <p className="text-xs text-[#4B5563] [overflow-wrap:anywhere]">{file.remarks}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {file.url ? (
            <>
              <a href={file.url} target="_blank" rel="noopener" className={`${action} text-[#ED1C24] hover:bg-red-50`} aria-label={`View ${file.fileName}`}>
                <ExternalLink className="h-4 w-4" aria-hidden /> View
              </a>
              <a href={file.url} download={file.fileName} className={`${action} text-[#111827] hover:bg-gray-100`} aria-label={`Download ${file.fileName}`}>
                <Download className="h-4 w-4" aria-hidden /> Download
              </a>
            </>
          ) : (
            <span className="text-sm text-[#6B7280]">Link unavailable</span>
          )}
          {canRemove && !confirming && (
            <button type="button" className={`${action} text-red-700 hover:bg-red-50`} onClick={() => setConfirming(true)} aria-label={`Remove ${file.fileName}`}>
              <Trash2 className="h-4 w-4" aria-hidden /> Remove
            </button>
          )}
        </div>
      </div>
      {confirming && (
        <div role="group" aria-label={`Confirm removing ${file.fileName}`} className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm">
          <span className="font-semibold text-red-800">Remove this file permanently?</span>
          <button
            type="button"
            disabled={isPending}
            className={`${action} bg-[#ED1C24] text-white hover:bg-[#c8181e] disabled:opacity-60`}
            onClick={() =>
              start(async () => {
                const result = await deleteServiceContractAttachmentAction(file.id);
                if (result.ok) onRemoved();
                else setError(result.error);
              })
            }
          >
            {isPending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />} Remove file
          </button>
          <button type="button" disabled={isPending} className={`${action} border border-[#E5E7EB] bg-white`} onClick={() => setConfirming(false)}>
            Keep
          </button>
          {error && <p role="alert" className="w-full text-red-700">{error}</p>}
        </div>
      )}
    </li>
  );
}

/** A saved Service Contract / Warranty: its details and files. */
export function ServiceContractDetailView({
  contractId,
  onEdit,
  onLoaded,
  refreshKey,
}: {
  contractId: string;
  onEdit: (detail: ServiceContractDetail) => void;
  onLoaded?: (detail: ServiceContractDetail | null) => void;
  refreshKey?: number;
}) {
  const [detail, setDetail] = useState<ServiceContractDetail | null | undefined>(undefined);
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await getServiceContractDetailAction(contractId);
      setDetail(next);
      setLoadError(false);
      onLoaded?.(next);
    } catch {
      setLoadError(true);
    }
  }, [contractId, onLoaded]);

  // Load when opened, and again after an edit (refreshKey). The state is set
  // only after the server answers.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetching the record the modal opened
    void load();
  }, [load, refreshKey]);

  if (loadError) {
    return (
      <div role="alert" className="space-y-3 text-sm text-red-700">
        <p>Could not load this record. Check your connection.</p>
        <button type="button" className="focus-ring min-h-11 rounded-md border border-[#E5E7EB] px-4 font-bold text-[#111827]" onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  }
  if (detail === undefined) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-[#4B5563]">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading…
      </p>
    );
  }
  if (detail === null) {
    return <p role="alert" className="text-sm text-[#4B5563]">This record was not found. It may have been removed.</p>;
  }

  const words = RECORD_WORDING[detail.recordType];
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge label={words.typeLabel} tone={detail.recordType === "warranty" ? "blue" : "gray"} />
        <StatusBadge label={detail.statusLabel} tone={detail.statusTone} />
        {detail.statusLabel === "Expiring Soon" && <span className="text-xs font-bold text-[#B45309]">{detail.daysUntilExpiry} days left</span>}
        {detail.statusLabel === "Expired" && <span className="text-xs font-bold text-[#B91C1C]">Expired {Math.abs(detail.daysUntilExpiry)} days ago</span>}
      </div>

      <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
        <Field label="Asset / Equipment" value={detail.assetLabel} wide />
        <Field label={words.title} value={detail.contractTitle} wide />
        <Field label={words.number} value={detail.contractNumber} />
        <Field label={words.provider} value={detail.serviceCompany} />
        <Field label="Contact person" value={detail.contactPerson} />
        <Field label="Phone" value={detail.phone} />
        <Field label="Email" value={detail.email} wide />
        <Field label={words.startDate} value={fmtDate(detail.startDate)} />
        <Field label={words.endDate} value={fmtDate(detail.endDate)} />
        <Field label="Renewal date" value={fmtDate(detail.renewalDate)} />
        <Field label="Service frequency" value={detail.serviceFrequency} />
        <Field label={words.scope} value={detail.scopeOfService} wide />
        <Field label="Remarks" value={detail.remarks} wide />
      </dl>

      {detail.canEdit && (
        <button
          type="button"
          onClick={() => onEdit(detail)}
          className="focus-ring inline-flex min-h-11 items-center rounded-md border border-[#E5E7EB] bg-white px-4 text-sm font-bold text-[#111827] hover:bg-gray-50"
        >
          Edit details
        </button>
      )}

      <section aria-labelledby="sc-files-heading" className="space-y-3 border-t border-[#F3F4F6] pt-5">
        <div>
          <h3 id="sc-files-heading" className="text-base font-black text-[#111827]">
            Attachments ({detail.attachments.length})
          </h3>
          {detail.canManageFiles && <p className="text-sm text-[#4B5563]">{ATTACHMENTS_HELP}</p>}
        </div>
        {detail.attachments.length ? (
          <ul className="divide-y divide-[#F3F4F6]">
            {detail.attachments.map((file) => (
              <AttachmentRow key={file.id} file={file} canRemove={detail.canManageFiles} onRemoved={() => void load()} />
            ))}
          </ul>
        ) : (
          <p className="rounded-md border border-dashed border-[#E5E7EB] px-3 py-4 text-sm text-[#6B7280]">No files attached yet.</p>
        )}
        {detail.canManageFiles && (
          <div className="rounded-md border border-[#E5E7EB] p-4">
            <h4 className="mb-3 text-sm font-black text-[#111827]">Add more files</h4>
            <RecordUpload
              kind="contract"
              parent={detail.id}
              categories={CONTRACT_DOCUMENT_TYPES}
              defaultCategory={defaultDocumentType(detail.recordType)}
              description={ATTACHMENTS_HELP}
              onDone={() => void load()}
            />
          </div>
        )}
      </section>
    </div>
  );
}
