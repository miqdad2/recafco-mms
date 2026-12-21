"use client";

import { useContext, useRef, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";

import { saveServiceContractAction, updateServiceContractAction, type ServiceContractDetail } from "@/app/actions/service-contracts";
import { AttachmentUploadFields } from "@/components/files/attachment-upload-fields";
import { rememberBatch, UploadOwner, UploadQueue } from "@/components/files/upload-queue";
import { detachFiles, uploadId, type UploadBatch } from "@/lib/files/upload-client";
import { SERVICE_FREQUENCIES, type ServiceContractField } from "@/lib/assets/service-contract-form";
import {
  ATTACHMENTS_HELP,
  CONTRACT_DOCUMENT_TYPES,
  defaultDocumentType,
  RECORD_WORDING,
  type RecordType,
} from "@/lib/assets/service-contract-record";
import { cn } from "@/lib/utils";

export type AssetOption = { id: string; asset_code: string; asset_name: string };

const inp =
  "min-h-11 w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-base placeholder:text-[#9CA3AF] focus:outline-none focus:ring-1 focus:ring-[#ED1C24] disabled:bg-gray-50 disabled:text-[#9CA3AF] sm:text-sm aria-[invalid=true]:border-[#ED1C24]";
const lbl = "mb-1 block text-xs font-bold text-[#4B5563]";
const groupTitle = "text-xs font-black uppercase tracking-wide text-[#6B7280]";
const req = <span className="text-[#ED1C24]"> *</span>;

export const SERVICE_CONTRACT_FORM_ID = "service-contract-form";

type Props = {
  mode: "create" | "edit";
  assets: AssetOption[];
  preselectedAssetId?: string | null;
  initial?: ServiceContractDetail | null;
  // canManageServiceContracts (lib/security/permissions.ts).
  canAttach: boolean;
  onSaved: (saved: { id: string; title: string; recordType: RecordType; uploaded: boolean }) => void;
  onPendingChange?: (pending: boolean) => void;
  // True once the record exists and its files are uploading (footer hidden).
  onUploadingChange?: (uploading: boolean) => void;
};

export function ServiceContractForm({ mode, assets, preselectedAssetId, initial, canAttach, onSaved, onPendingChange, onUploadingChange }: Props) {
  const owner = useContext(UploadOwner);
  const submission = useRef("");
  const saving = useRef(false);
  const [recordType, setRecordType] = useState<RecordType>(initial?.recordType ?? "service_contract");
  const [pending, setPendingState] = useState(false);
  const [error, setError] = useState<{ message: string; field?: ServiceContractField } | null>(null);
  const [saved, setSaved] = useState<{ batch: UploadBatch; id: string; title: string } | null>(null);
  const words = RECORD_WORDING[recordType];
  const edit = mode === "edit" && initial;

  function setPending(value: boolean) {
    setPendingState(value);
    onPendingChange?.(value);
  }

  function showError(message: string, field?: ServiceContractField, form?: HTMLFormElement) {
    setError({ message, field });
    const target = field && form?.querySelector<HTMLElement>(`[name="${field}"]`);
    if (target) target.focus();
    else form?.querySelector<HTMLElement>("[data-form-error]")?.scrollIntoView({ block: "nearest" });
  }

  async function submit(form: HTMLFormElement) {
    if (saving.current || saved) return;
    saving.current = true;
    // Read the form before anything is disabled. The selected files are
    // taken out of this copy only: the picker keeps them, so a refused save
    // never loses them.
    const data = new FormData(form);
    const files = detachFiles(data, "sc_attachment");
    setPending(true);
    setError(null);
    try {
      if (edit) {
        const result = await updateServiceContractAction(initial.id, data);
        if (!result.ok) return showError(result.error, result.field, form);
        onSaved({ id: result.id, title: result.title, recordType, uploaded: false });
        return;
      }
      const id = (submission.current ||= uploadId());
      const batch: UploadBatch = { files, batch: id, parent: "", kind: "new-contract", label: "Checking Service Contract / Warranty" };
      if (files.length) rememberBatch(owner, batch);
      const result = await saveServiceContractAction(data, id);
      if (!result.ok) {
        // A refused form saved nothing: forget the interrupted-upload record.
        if (result.field && files.length) rememberBatch(owner, { ...batch, files: [] });
        return showError(result.error, result.field, form);
      }
      if (!files.length) {
        onSaved({ id: result.id, title: result.title, recordType, uploaded: false });
        return;
      }
      batch.parent = result.id;
      batch.label = `${RECORD_WORDING[recordType].typeLabel} saved · ${result.title}`;
      rememberBatch(owner, batch);
      setSaved({ batch, id: result.id, title: result.title });
      onUploadingChange?.(true);
    } catch {
      showError("Save not confirmed. Check your connection and press Save again.", undefined, form);
    } finally {
      setPending(false);
      saving.current = false;
    }
  }

  if (saved) {
    return (
      <div className="space-y-3">
        <p role="status" className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm font-semibold text-green-800">
          {words.typeLabel} saved. Uploading its files now.
        </p>
        <UploadQueue
          batch={saved.batch}
          doneLabel="Done"
          onDone={() => {
            onUploadingChange?.(false);
            onSaved({ id: saved.id, title: saved.title, recordType, uploaded: true });
          }}
        />
      </div>
    );
  }

  const invalid = (field: ServiceContractField) => (error?.field === field ? true : undefined);
  const describedBy = (field: ServiceContractField) => (error?.field === field ? "sc-form-error" : undefined);

  return (
    <form
      id={SERVICE_CONTRACT_FORM_ID}
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(event.currentTarget);
      }}
    >
      {error && (
        <div id="sc-form-error" data-form-error role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>{error.message}</span>
        </div>
      )}

      {/* Record */}
      <fieldset className="space-y-4" disabled={pending}>
        <legend className={groupTitle}>Record</legend>
        <div role="radiogroup" aria-label="Record type" aria-required="true" className="grid grid-cols-2 gap-2 pt-2">
          {(["service_contract", "warranty"] as const).map((type) => (
            <label
              key={type}
              className={cn(
                "flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm font-bold",
                recordType === type ? "border-[#ED1C24] bg-red-50 text-[#111827]" : "border-[#E5E7EB] bg-white text-[#4B5563] hover:bg-gray-50"
              )}
            >
              <input
                type="radio"
                name="record_type"
                value={type}
                checked={recordType === type}
                onChange={() => setRecordType(type)}
                className="accent-[#ED1C24]"
              />
              {RECORD_WORDING[type].typeLabel}
            </label>
          ))}
        </div>

        <div>
          <label htmlFor="sc-asset" className={lbl}>Asset / Equipment{req}</label>
          {edit ? (
            <>
              <p id="sc-asset" className="rounded-md border border-[#E5E7EB] bg-gray-50 px-3 py-2 text-sm font-semibold text-[#111827]">{initial.assetLabel}</p>
              <p className="mt-1 text-xs text-[#6B7280]">The asset cannot be changed after saving.</p>
            </>
          ) : assets.length === 0 ? (
            <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-700">
              No assets available. Create or import assets before adding a service contract or warranty.
            </p>
          ) : (
            <select id="sc-asset" name="asset_id" required defaultValue={preselectedAssetId ?? ""} className={inp} aria-invalid={invalid("asset_id")} aria-describedby={describedBy("asset_id")}>
              <option value="">Select asset / equipment…</option>
              {assets.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.asset_code} — {a.asset_name}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label htmlFor="sc-title" className={lbl}>{words.title}{req}</label>
            <input id="sc-title" type="text" name="contract_title" required maxLength={200} defaultValue={initial?.contractTitle ?? ""} placeholder={words.titlePlaceholder} className={inp} aria-invalid={invalid("contract_title")} aria-describedby={describedBy("contract_title")} />
          </div>
          <div>
            <label htmlFor="sc-num" className={lbl}>{words.number}</label>
            <input id="sc-num" type="text" name="contract_number" maxLength={120} defaultValue={initial?.contractNumber ?? ""} placeholder="Optional" className={inp} />
          </div>
        </div>
      </fieldset>

      {/* Provider */}
      <fieldset className="space-y-4" disabled={pending}>
        <legend className={groupTitle}>Provider &amp; contact</legend>
        <div className="grid gap-4 pt-2 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label htmlFor="sc-company" className={lbl}>{words.provider}{req}</label>
            <input id="sc-company" type="text" name="service_company" required maxLength={200} defaultValue={initial?.serviceCompany ?? ""} placeholder="Provider name" className={inp} aria-invalid={invalid("service_company")} aria-describedby={describedBy("service_company")} />
          </div>
          <div>
            <label htmlFor="sc-contact" className={lbl}>Contact person</label>
            <input id="sc-contact" type="text" name="contact_person" maxLength={120} defaultValue={initial?.contactPerson ?? ""} placeholder="Optional" className={inp} />
          </div>
          <div>
            <label htmlFor="sc-phone" className={lbl}>Phone</label>
            <input id="sc-phone" type="tel" name="phone" maxLength={60} defaultValue={initial?.phone ?? ""} placeholder="Optional" className={inp} />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="sc-email" className={lbl}>Email</label>
            <input id="sc-email" type="email" name="email" maxLength={200} defaultValue={initial?.email ?? ""} placeholder="Optional" className={inp} />
          </div>
        </div>
      </fieldset>

      {/* Dates */}
      <fieldset className="space-y-4" disabled={pending}>
        <legend className={groupTitle}>Coverage dates</legend>
        <div className="grid gap-4 pt-2 sm:grid-cols-2">
          <div>
            <label htmlFor="sc-start" className={lbl}>{words.startDate}{req}</label>
            <input id="sc-start" type="date" name="start_date" required defaultValue={initial?.startDate ?? ""} className={inp} aria-invalid={invalid("start_date")} aria-describedby={describedBy("start_date")} />
          </div>
          <div>
            <label htmlFor="sc-end" className={lbl}>{words.endDate}{req}</label>
            <input id="sc-end" type="date" name="end_date" required defaultValue={initial?.endDate ?? ""} className={inp} aria-invalid={invalid("end_date")} aria-describedby={describedBy("end_date")} />
          </div>
          <div>
            <label htmlFor="sc-renewal" className={lbl}>Renewal date</label>
            <input id="sc-renewal" type="date" name="renewal_date" defaultValue={initial?.renewalDate ?? ""} className={inp} aria-invalid={invalid("renewal_date")} aria-describedby={describedBy("renewal_date")} />
          </div>
          <div>
            <label htmlFor="sc-freq" className={lbl}>Service frequency</label>
            <select id="sc-freq" name="service_frequency" defaultValue={initial?.serviceFrequency ?? "One-time"} className={inp}>
              {/* A saved value outside the list stays selectable. */}
              {initial && !(SERVICE_FREQUENCIES as readonly string[]).includes(initial.serviceFrequency) && (
                <option value={initial.serviceFrequency}>{initial.serviceFrequency}</option>
              )}
              {SERVICE_FREQUENCIES.map((f) => (
                <option key={f} value={f}>{f}</option>
              ))}
            </select>
          </div>
        </div>
      </fieldset>

      {/* Details */}
      <fieldset className="space-y-4" disabled={pending}>
        <legend className={groupTitle}>Details</legend>
        <div className="grid gap-4 pt-2 sm:grid-cols-2">
          <div>
            <label htmlFor="sc-scope" className={lbl}>{words.scope}</label>
            <textarea id="sc-scope" name="scope_of_service" rows={3} maxLength={4000} defaultValue={initial?.scopeOfService ?? ""} placeholder={words.scopePlaceholder} className={cn(inp, "resize-y")} />
          </div>
          <div>
            <label htmlFor="sc-remarks" className={lbl}>Remarks</label>
            <textarea id="sc-remarks" name="remarks" rows={3} maxLength={4000} defaultValue={initial?.remarks ?? ""} placeholder="Optional notes" className={cn(inp, "resize-y")} />
          </div>
        </div>
      </fieldset>

      {/* Attachments — new records only; a saved record manages its files in its details. */}
      {mode === "create" && (
        <div className="border-t border-[#F3F4F6] pt-5">
          {canAttach ? (
            <AttachmentUploadFields
              mode="wizard"
              namePrefix="sc_attachment"
              subject="record"
              description={ATTACHMENTS_HELP}
              categories={CONTRACT_DOCUMENT_TYPES}
              defaultCategory={defaultDocumentType(recordType)}
              disabled={pending}
              showCamera
            />
          ) : (
            <section aria-label="Attachments">
              <h2 className="text-lg font-bold text-gray-900">Attachments (Optional)</h2>
              <p className="mt-1 text-sm text-[#4B5563]">
                Your role cannot upload files. Staff with file upload access can add documents to this record after it is saved.
              </p>
            </section>
          )}
        </div>
      )}

      {pending && (
        <p role="status" className="flex items-center gap-2 text-sm font-semibold text-[#4B5563]">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Saving…
        </p>
      )}
    </form>
  );
}
