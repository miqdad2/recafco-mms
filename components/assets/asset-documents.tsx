"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, Download, Eye, FileUp, History, Loader2, RefreshCw, Upload, X } from "lucide-react";

import { StatusBadge } from "@/components/ui/status-badge";
import { timeDismissButton, timeEditButton, timeIcon, timeSaveButton, timeViewButton } from "@/components/work-orders/work-time-action-styles";
import {
  checkDocumentDetails,
  DOCUMENT_CATEGORIES,
  DOCUMENT_CATEGORY_RULES,
  documentStatus,
  documentStatusTone,
  type AssetDocumentDetails,
  type DocumentCategory,
} from "@/lib/assets/document-rules";
import { ATTACHMENT_ACCEPT, ATTACHMENT_TYPES_LABEL, checkAttachmentFile, formatMegabytes } from "@/lib/files/upload-policy";
import { uploadId } from "@/lib/files/upload-client";

// Asset Document Renewal — Documents tab: one bordered table of current
// documents (type, number, renewal date, expiry date, status, actions),
// Upload Document, Renew Document and Renewal History. Saving goes through
// the secure attachment upload (/api/attachments) with the document details;
// the server checks permission, file and dates again and saves everything in
// one transaction (lib/backend/assets/documents.ts).

export type AssetDocumentView = {
  id: string;
  versionGroupId: string;
  category: DocumentCategory;
  legacy: boolean;
  typeLabel: string;
  name: string | null;
  number: string | null;
  renewalDate: string | null;
  expiryDate: string | null;
  noExpiry: boolean;
  remindersEnabled: boolean;
  notes: string | null;
  fileName: string;
  url: string | null;
  uploadedAt: string;
  uploadedByName: string | null;
  supersededAt: string | null;
  supersededByName: string | null;
  versionCount: number;
};

type OpenModal = { mode: "upload"; category?: DocumentCategory } | { mode: "renew"; doc: AssetDocumentView } | { mode: "history"; doc: AssetDocumentView } | null;

const btn = "min-h-11";
const fmt = (key: string | null) => {
  if (!key) return "—";
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
};

function StatusCell({ doc, todayKey }: { doc: AssetDocumentView; todayKey: string }) {
  const s = documentStatus({ category: doc.category, expiryDate: doc.expiryDate, noExpiry: doc.noExpiry || (doc.legacy && !DOCUMENT_CATEGORY_RULES[doc.category].tracksExpiry) }, todayKey);
  const detail =
    s.daysRemaining === null ? null : s.daysRemaining > 0 ? `${s.daysRemaining} days left` : s.daysRemaining < 0 ? `${-s.daysRemaining} days ago` : null;
  return (
    <div className="flex flex-col items-start gap-1 [&>span:first-child]:whitespace-nowrap">
      <StatusBadge label={s.status} tone={documentStatusTone(s.status)} />
      {detail ? <span className="text-xs text-[#4B5563]">{detail}</span> : null}
    </div>
  );
}

export function AssetDocumentsPanel({
  assetId,
  assetLabel,
  documents,
  history,
  canManage,
  todayKey,
  maxFileBytes,
  autoOpen,
}: {
  assetId: string;
  assetLabel: string;
  documents: AssetDocumentView[];
  history: AssetDocumentView[];
  canManage: boolean;
  todayKey: string;
  maxFileBytes: number;
  // From the dashboard: ?upload=vehicle_registration or ?renew=<document id>.
  autoOpen?: { upload?: DocumentCategory; renewId?: string };
}) {
  const [open, setOpen] = useState<OpenModal>(null);
  // Opened from the dashboard link (?upload= / ?renew=) only once the page is
  // interactive: a form shown before hydration would lose what was typed.
  const autoUpload = autoOpen?.upload;
  const autoRenewId = autoOpen?.renewId;
  const initialDocuments = useRef(documents);
  useEffect(() => {
    if (!canManage) return;
    const doc = autoRenewId ? initialDocuments.current.find((d) => d.id === autoRenewId) : undefined;
    const next: OpenModal = doc ? { mode: "renew", doc } : autoUpload ? { mode: "upload", category: autoUpload } : null;
    if (!next) return;
    // Next frame, once interactive; only on first load (a later refresh never reopens it).
    const frame = requestAnimationFrame(() => setOpen(next));
    return () => cancelAnimationFrame(frame);
  }, [canManage, autoRenewId, autoUpload]);

  return (
    <section className="rounded-md border border-[#E5E7EB] bg-white shadow-sm" aria-labelledby="asset-documents-heading">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5E7EB] px-5 py-4">
        <div>
          <h2 id="asset-documents-heading" className="text-lg font-black text-[#111827]">Documents &amp; Photos</h2>
          <p className="text-sm text-[#4B5563]">Registration (Daftar), insurance, certificates and photos for this asset.</p>
        </div>
        {canManage ? (
          <button type="button" onClick={() => setOpen({ mode: "upload" })} className={`${timeSaveButton} ${btn}`}>
            <Upload className={timeIcon} aria-hidden="true" /> Upload Document
          </button>
        ) : null}
      </div>

      {documents.length === 0 ? (
        <p className="px-5 py-8 text-center text-sm text-[#4B5563]">
          No documents uploaded yet.{canManage ? " Use Upload Document to add the registration (Daftar), insurance or another document." : ""}
        </p>
      ) : (
        <>
          {/* Wide screens: one bordered table. */}
          <div className="hidden md:block">
            <table className="w-full border-collapse text-left text-[15px] [&_td]:[overflow-wrap:normal] [&_th]:[overflow-wrap:normal]">
              <thead>
                <tr className="bg-[#F9FAFB] text-xs font-bold uppercase tracking-wide text-[#4B5563]">
                  <th className="border-b border-[#E5E7EB] px-4 py-3">Document Name / Type</th>
                  <th className="border-b border-[#E5E7EB] px-4 py-3">Document No.</th>
                  <th className="border-b border-[#E5E7EB] px-4 py-3 whitespace-nowrap">Renewal Date</th>
                  <th className="border-b border-[#E5E7EB] px-4 py-3 whitespace-nowrap">Expiry Date</th>
                  <th className="border-b border-[#E5E7EB] px-4 py-3">Status</th>
                  <th className="border-b border-[#E5E7EB] px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {documents.map((d) => (
                  <tr key={d.id} className="align-top" data-testid="asset-document-row">
                    <td className="border-b border-[#E5E7EB] px-4 py-3">
                      <p className="font-bold text-[#111827]">{d.name ?? d.typeLabel}</p>
                      {d.name ? <p className="text-sm text-[#4B5563]">{d.typeLabel}</p> : null}
                      <p className="mt-0.5 break-all text-xs text-[#6B7280]">{d.fileName}</p>
                    </td>
                    <td className="border-b border-[#E5E7EB] px-4 py-3 text-[#111827]">{d.number ?? "—"}</td>
                    <td className="border-b border-[#E5E7EB] px-4 py-3 whitespace-nowrap">{fmt(d.renewalDate)}</td>
                    <td className="border-b border-[#E5E7EB] px-4 py-3 whitespace-nowrap font-semibold">{d.noExpiry ? "No expiry" : fmt(d.expiryDate)}</td>
                    <td className="border-b border-[#E5E7EB] px-4 py-3"><StatusCell doc={d} todayKey={todayKey} /></td>
                    <td className="border-b border-[#E5E7EB] px-4 py-3">
                      <DocumentActions doc={d} canManage={canManage} onRenew={() => setOpen({ mode: "renew", doc: d })} onHistory={() => setOpen({ mode: "history", doc: d })} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* Phones: one card per document, same information. */}
          <ul className="divide-y divide-[#E5E7EB] md:hidden">
            {documents.map((d) => (
              <li key={d.id} className="space-y-2 px-4 py-4" data-testid="asset-document-card">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="break-words font-bold text-[#111827]">{d.name ?? d.typeLabel}</p>
                    {d.name ? <p className="text-sm text-[#4B5563]">{d.typeLabel}</p> : null}
                  </div>
                  <StatusCell doc={d} todayKey={todayKey} />
                </div>
                <dl className="grid grid-cols-2 gap-2 text-sm">
                  <div><dt className="text-xs font-bold uppercase text-[#6B7280]">Document No.</dt><dd>{d.number ?? "—"}</dd></div>
                  <div><dt className="text-xs font-bold uppercase text-[#6B7280]">Renewal Date</dt><dd>{fmt(d.renewalDate)}</dd></div>
                  <div><dt className="text-xs font-bold uppercase text-[#6B7280]">Expiry Date</dt><dd className="font-semibold">{d.noExpiry ? "No expiry" : fmt(d.expiryDate)}</dd></div>
                </dl>
                <DocumentActions doc={d} canManage={canManage} onRenew={() => setOpen({ mode: "renew", doc: d })} onHistory={() => setOpen({ mode: "history", doc: d })} />
              </li>
            ))}
          </ul>
        </>
      )}

      {open?.mode === "upload" || open?.mode === "renew" ? (
        <DocumentFormModal
          assetId={assetId}
          assetLabel={assetLabel}
          renew={open.mode === "renew" ? open.doc : null}
          initialCategory={open.mode === "upload" ? open.category : undefined}
          currentDocuments={documents}
          todayKey={todayKey}
          maxFileBytes={maxFileBytes}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open?.mode === "history" ? (
        <HistoryModal doc={open.doc} versions={history.filter((h) => h.versionGroupId === open.doc.versionGroupId)} todayKey={todayKey} onClose={() => setOpen(null)} />
      ) : null}
    </section>
  );
}

function DocumentActions({ doc, canManage, onRenew, onHistory }: { doc: AssetDocumentView; canManage: boolean; onRenew: () => void; onHistory: () => void }) {
  return (
    <div className="flex flex-wrap justify-start gap-2 md:justify-end">
      {doc.url ? (
        <>
          <a href={doc.url} target="_blank" rel="noopener noreferrer" className={`${timeViewButton} ${btn}`} aria-label={`View ${doc.name ?? doc.typeLabel}`}>
            <Eye className={timeIcon} aria-hidden="true" /> View
          </a>
          <a href={doc.url} download={doc.fileName} className={`${timeEditButton} ${btn}`} aria-label={`Download ${doc.name ?? doc.typeLabel}`}>
            <Download className={timeIcon} aria-hidden="true" /> Download
          </a>
        </>
      ) : null}
      {canManage && DOCUMENT_CATEGORY_RULES[doc.category].tracksExpiry ? (
        <button type="button" onClick={onRenew} className={`${timeSaveButton} ${btn}`}>
          <RefreshCw className={timeIcon} aria-hidden="true" /> Renew
        </button>
      ) : null}
      {doc.versionCount > 1 ? (
        <button type="button" onClick={onHistory} className={`${timeDismissButton} ${btn}`}>
          <History className={timeIcon} aria-hidden="true" /> History ({doc.versionCount})
        </button>
      ) : null}
    </div>
  );
}

function Dialog({ titleId, title, subtitle, onClose, busy, children, footer }: {
  titleId: string; title: string; subtitle: string; onClose: () => void; busy: boolean; children: React.ReactNode; footer: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  return (
    <>
      <div className="fixed inset-0 z-[60] bg-black/50" aria-hidden="true" onClick={() => !busy && onClose()} />
      <div className="fixed inset-0 z-[70] flex items-end justify-center sm:items-center sm:p-4" role="presentation">
        <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-xl bg-white shadow-2xl sm:rounded-xl">
          <div className="flex items-start justify-between gap-3 border-b border-[#E5E7EB] px-5 py-4">
            <div className="min-w-0">
              <h2 id={titleId} className="text-lg font-black text-[#111827]">{title}</h2>
              <p className="mt-0.5 break-words text-sm text-[#4B5563]">{subtitle}</p>
            </div>
            <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[#4B5563] hover:bg-gray-100">
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          <div className="flex flex-wrap justify-end gap-2 border-t border-[#E5E7EB] px-5 py-3">{footer}</div>
        </div>
      </div>
    </>
  );
}

const label = "block text-sm font-bold text-[#374151]";
const input = "focus-ring mt-1 min-h-11 w-full rounded-md border border-[#9CA3AF] bg-white px-3 text-base text-[#111827] disabled:bg-gray-50";

function DocumentFormModal({ assetId, assetLabel, renew, initialCategory, currentDocuments, todayKey, maxFileBytes, onClose }: {
  assetId: string; assetLabel: string; renew: AssetDocumentView | null; initialCategory?: DocumentCategory;
  currentDocuments: AssetDocumentView[]; todayKey: string; maxFileBytes: number; onClose: () => void;
}) {
  const router = useRouter();
  const [category, setCategory] = useState<DocumentCategory>(renew?.category ?? initialCategory ?? "vehicle_registration");
  const [name, setName] = useState(renew?.name ?? "");
  const [number, setNumber] = useState("");
  const [renewalDate, setRenewalDate] = useState("");
  const [expiryDate, setExpiryDate] = useState("");
  const [noExpiry, setNoExpiry] = useState(false);
  const [reminders, setReminders] = useState(renew?.remindersEnabled ?? true);
  const [notes, setNotes] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [percent, setPercent] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ids = useRef({ upload: uploadId(), batch: uploadId() });
  const rule = DOCUMENT_CATEGORY_RULES[category];
  // Registration / insurance already on file: a new one is a renewal.
  const existingCurrent = !renew && rule.assetField ? currentDocuments.find((d) => d.category === category && !d.legacy) : undefined;

  const details: AssetDocumentDetails = { category, name, number, renewalDate, expiryDate, noExpiry: rule.tracksExpiry ? noExpiry : true, remindersEnabled: reminders, notes };

  function pick(f: File | null) {
    setError(null);
    if (!f) return setFile(null);
    const problem = checkAttachmentFile(f, { maxFileBytes });
    if (problem) {
      setFile(null);
      return setError(problem);
    }
    setFile(f);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const problem = existingCurrent
      ? `This asset already has a current ${rule.label}. Close this form and use Renew on it, so the earlier one is kept in its history.`
      : checkDocumentDetails(details, todayKey) ?? (file ? null : "Choose the document file.");
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    setPercent(0);
    const metadata = {
      id: ids.current.upload,
      batch: ids.current.batch,
      parent: assetId,
      kind: "asset",
      name: file!.name,
      category: rule.label,
      remarks: notes,
      assetDocument: { ...details, renewsDocumentId: renew?.id ?? null },
    };
    try {
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", "/api/attachments");
        xhr.responseType = "json";
        xhr.timeout = 390000;
        xhr.setRequestHeader("X-Attachment", encodeURIComponent(JSON.stringify(metadata)));
        xhr.setRequestHeader("Content-Type", file!.type || "application/octet-stream");
        xhr.upload.onprogress = (ev) => { if (ev.lengthComputable && ev.total) setPercent(Math.floor((ev.loaded * 100) / ev.total)); };
        xhr.onload = () => {
          if (xhr.status === 200 && xhr.response?.ok === true) resolve();
          else reject(new Error(typeof xhr.response?.error === "string" ? xhr.response.error : "The document could not be saved. Try again."));
        };
        xhr.onerror = xhr.ontimeout = xhr.onabort = () => reject(new Error("The upload was interrupted. Check the connection and try again."));
        xhr.send(file);
      });
      router.refresh();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The document could not be saved.");
      // A new attempt is a new upload (the failed one saved nothing).
      ids.current = { upload: uploadId(), batch: uploadId() };
      setBusy(false);
      setPercent(null);
    }
  }

  const title = renew ? "Renew Document" : "Upload Document";
  return (
    <Dialog
      titleId="asset-document-form-title"
      title={title}
      subtitle={assetLabel}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className={`${timeDismissButton} flex-1 sm:flex-none`}>Cancel</button>
          <button type="submit" form="asset-document-form" disabled={busy} className={`${timeSaveButton} flex-1 sm:flex-none`}>
            {busy ? <Loader2 className={`${timeIcon} animate-spin motion-reduce:animate-none`} aria-hidden="true" /> : <FileUp className={timeIcon} aria-hidden="true" />}
            {busy ? (percent !== null && percent < 100 ? `Uploading ${percent}%` : "Saving…") : renew ? "Save Renewal" : "Upload Document"}
          </button>
        </>
      }
    >
      <form id="asset-document-form" method="post" onSubmit={submit} noValidate className="space-y-4">
        {renew ? (
          <div className="rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3 text-sm" data-testid="renew-current">
            <p className="text-xs font-bold uppercase tracking-wide text-[#6B7280]">Current document</p>
            <p className="mt-1 font-bold text-[#111827]">{renew.name ?? renew.typeLabel}</p>
            <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1">
              <div><dt className="text-[#4B5563]">Renewal date</dt><dd className="font-semibold">{fmt(renew.renewalDate)}</dd></div>
              <div><dt className="text-[#4B5563]">Expiry date</dt><dd className="font-semibold">{renew.noExpiry ? "No expiry" : fmt(renew.expiryDate)}</dd></div>
              <div className="col-span-2"><dt className="sr-only">Status</dt><dd><StatusCell doc={renew} todayKey={todayKey} /></dd></div>
            </dl>
            <p className="mt-2 text-xs text-[#4B5563]">The current document is kept in its Renewal History.</p>
          </div>
        ) : (
          <div>
            <label htmlFor="doc-category" className={label}>Document Type <span className="text-[#ED1C24]">*</span></label>
            <select id="doc-category" value={category} onChange={(e) => { setCategory(e.target.value as DocumentCategory); setError(null); }} disabled={busy} className={input}>
              {DOCUMENT_CATEGORIES.map((c) => <option key={c} value={c}>{DOCUMENT_CATEGORY_RULES[c].label}</option>)}
            </select>
            {existingCurrent ? (
              <p className="mt-1 text-sm text-[#92400E]">This asset already has a current {rule.label}. Use Renew on it in the table instead.</p>
            ) : null}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="doc-name" className={label}>Document Name{category === "other" ? <span className="text-[#ED1C24]"> *</span> : <span className="font-normal text-[#6B7280]"> (optional)</span>}</label>
            <input id="doc-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} disabled={busy} className={input} />
          </div>
          <div>
            <label htmlFor="doc-number" className={label}>Document Number <span className="font-normal text-[#6B7280]">(optional)</span></label>
            <input id="doc-number" value={number} onChange={(e) => setNumber(e.target.value)} maxLength={80} disabled={busy} className={input} />
          </div>
        </div>

        {rule.tracksExpiry ? (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="doc-renewal" className={label}>{renew ? "New Renewal Date" : "Renewal Date"} <span className="font-normal text-[#6B7280]">(optional)</span></label>
                <input id="doc-renewal" type="date" value={renewalDate} max={todayKey} onChange={(e) => setRenewalDate(e.target.value)} disabled={busy} className={input} />
              </div>
              <div>
                <label htmlFor="doc-expiry" className={label}>{renew ? "New Expiry Date" : "Expiry Date"}{rule.requiresExpiry ? <span className="text-[#ED1C24]"> *</span> : null}</label>
                <input id="doc-expiry" type="date" value={expiryDate} min={renewalDate || undefined} onChange={(e) => { setExpiryDate(e.target.value); if (e.target.value) setNoExpiry(false); }} disabled={busy || noExpiry} className={input} />
              </div>
            </div>
            <p className="text-sm text-[#4B5563]">Enter the dates exactly as printed on the document (Kuwait dates).</p>
            {!rule.requiresExpiry ? (
              <label className="flex min-h-11 items-center gap-2 text-sm font-semibold text-[#111827]">
                <input type="checkbox" checked={noExpiry} onChange={(e) => { setNoExpiry(e.target.checked); if (e.target.checked) setExpiryDate(""); }} disabled={busy} className="h-5 w-5" />
                No Expiry
              </label>
            ) : null}
            <label className="flex min-h-11 items-center gap-2 text-sm font-semibold text-[#111827]">
              <input type="checkbox" checked={reminders} onChange={(e) => setReminders(e.target.checked)} disabled={busy || noExpiry} className="h-5 w-5" />
              Send expiry reminders (30, 15, 7 and 1 days before, on the day, then weekly)
            </label>
          </>
        ) : (
          <p className="text-sm text-[#4B5563]">Photos have no expiry date.</p>
        )}

        <div>
          <label htmlFor="doc-notes" className={label}>Notes <span className="font-normal text-[#6B7280]">(optional)</span></label>
          <textarea id="doc-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} rows={2} disabled={busy} className={`${input} py-2`} />
        </div>

        <div>
          <p className={label}>{renew ? "Replacement File" : "File"} <span className="text-[#ED1C24]">*</span></p>
          <label
            htmlFor="doc-file"
            onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); pick(e.dataTransfer.files?.[0] ?? null); }}
            className={`mt-1 flex min-h-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-md border-2 border-dashed px-4 py-4 text-center text-sm ${drag ? "border-[#1D4ED8] bg-blue-50" : "border-[#9CA3AF] bg-[#F9FAFB]"}`}
          >
            <FileUp className="h-6 w-6 text-[#4B5563]" aria-hidden="true" />
            {file ? <span className="break-all font-semibold text-[#111827]">{file.name}</span> : <span className="font-semibold text-[#111827]">Choose a file or drop it here</span>}
            <span className="text-xs text-[#4B5563]">{ATTACHMENT_TYPES_LABEL}, up to {formatMegabytes(maxFileBytes)}</span>
          </label>
          <input id="doc-file" type="file" accept={ATTACHMENT_ACCEPT} onChange={(e) => pick(e.target.files?.[0] ?? null)} disabled={busy} className="sr-only" />
        </div>

        {error ? (
          <p role="alert" className="flex items-start gap-1.5 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

function HistoryModal({ doc, versions, todayKey, onClose }: { doc: AssetDocumentView; versions: AssetDocumentView[]; todayKey: string; onClose: () => void }) {
  return (
    <Dialog
      titleId="asset-document-history-title"
      title="Renewal History"
      subtitle={doc.name ?? doc.typeLabel}
      onClose={onClose}
      busy={false}
      footer={<button type="button" onClick={onClose} className={timeDismissButton}>Close</button>}
    >
      <ol className="space-y-3">
        {versions.map((v) => (
          <li key={v.id} className={`rounded-md border p-3 ${v.supersededAt ? "border-[#E5E7EB] bg-white" : "border-green-200 bg-green-50/50"}`} data-testid="history-version">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-bold text-[#111827]">{v.supersededAt ? "Previous version" : "Current version"}</p>
              {v.supersededAt ? <StatusBadge label="Superseded" tone="gray" /> : <StatusCell doc={v} todayKey={todayKey} />}
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              <div><dt className="text-[#4B5563]">Renewal date</dt><dd className="font-semibold">{fmt(v.renewalDate)}</dd></div>
              <div><dt className="text-[#4B5563]">Expiry date</dt><dd className="font-semibold">{v.noExpiry ? "No expiry" : fmt(v.expiryDate)}</dd></div>
              <div><dt className="text-[#4B5563]">Document No.</dt><dd>{v.number ?? "—"}</dd></div>
              <div><dt className="text-[#4B5563]">Uploaded</dt><dd>{new Date(v.uploadedAt).toLocaleString("en-GB", { timeZone: "Asia/Kuwait", dateStyle: "medium", timeStyle: "short" })}{v.uploadedByName ? ` by ${v.uploadedByName}` : ""}</dd></div>
              {v.supersededAt ? (
                <div className="col-span-2"><dt className="text-[#4B5563]">Replaced</dt><dd>{new Date(v.supersededAt).toLocaleString("en-GB", { timeZone: "Asia/Kuwait", dateStyle: "medium", timeStyle: "short" })}{v.supersededByName ? ` by ${v.supersededByName}` : ""}</dd></div>
              ) : null}
            </dl>
            {v.notes ? <p className="mt-1 break-words text-sm text-[#4B5563]">Note: {v.notes}</p> : null}
            {v.url ? (
              <div className="mt-2 flex flex-wrap gap-2">
                <a href={v.url} target="_blank" rel="noopener noreferrer" className={`${timeViewButton} ${btn}`}><Eye className={timeIcon} aria-hidden="true" /> View</a>
                <a href={v.url} download={v.fileName} className={`${timeEditButton} ${btn}`}><Download className={timeIcon} aria-hidden="true" /> Download</a>
              </div>
            ) : null}
          </li>
        ))}
      </ol>
    </Dialog>
  );
}
