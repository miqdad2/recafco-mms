"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, ChevronDown, Loader2 } from "lucide-react";

import { addAssetTypeAction, saveAssetAction } from "@/app/actions/assets";
import { LargeFormModal, useLargeFormModal } from "@/components/ui/large-form-modal";
import {
  ASSET_FIELD_LABELS,
  ASSET_FORM_FIELDS,
  ASSET_STATUSES,
  ASSET_TYPE_MAX,
  EMPTY_ASSET_VALUES,
  assetTypeProfile,
  formatAssetDate,
  validateAssetValues,
  type AssetFieldErrors,
  type AssetFormField,
  type AssetFormValues,
  type AssetTypeChoices,
} from "@/lib/assets/asset-form-rules";
import type { SavedAsset } from "@/lib/backend/assets/save-asset";
import { newSubmissionId } from "@/lib/work-orders/job-card-create-result";

// Add Asset / Edit Asset: one form for both, always in this dialog. Opened by
// components/assets/asset-form-loader.tsx from the register, the vehicles
// list and the asset's own page.

type FormProps = {
  asset: { id: string; code: string; version: string } | null;
  initial: AssetFormValues;
  assetTypes: AssetTypeChoices;
  // "+ Add New Asset Type" at the top of the list.
  canAddAssetType: boolean;
  // Shown read-only, never editable first and refused later.
  statusLocked: boolean;
  locationLocked: boolean;
  expiryManagedByDocument: boolean;
  showViewAsset: boolean;
};

const input =
  "focus-ring mt-1.5 h-11 w-full rounded-md border bg-white px-3 text-base text-[#111827] placeholder:text-[#9CA3AF] sm:text-[15px]";
const border = (error?: string) => (error ? "border-[#DC2626]" : "border-[#D1D5DB]");
const primary = "focus-ring inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-[#ED1C24] px-5 text-sm font-bold text-white transition hover:bg-[#c9151c] disabled:cursor-not-allowed disabled:opacity-60";
const secondary = "focus-ring inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-[#D1D5DB] bg-white px-5 text-sm font-bold text-[#374151] transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60";
const ADD_TYPE = "__add_new_asset_type__";

const fieldId = (field: AssetFormField) => `asset-${field}`;

export function AssetFormDialog({ closeHref, ...form }: FormProps & { closeHref: string }) {
  return (
    <LargeFormModal
      size="asset"
      title={form.asset ? "Edit Asset" : "Add Asset"}
      subtitle={form.asset ? `${form.asset.code} · ${form.initial.asset_name}` : "The asset code is given when you save."}
      closeHref={closeHref}
    >
      <AssetForm {...form} viewQuery={closeHref.startsWith("/assets?") ? closeHref.slice("/assets".length) : ""} />
    </LargeFormModal>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="border-b border-[#E5E7EB] pb-2 text-base font-bold text-[#111827]">{title}</h3>
      <div className="mt-4 grid gap-x-6 gap-y-5 sm:grid-cols-2">{children}</div>
    </section>
  );
}

function AssetForm({ asset, initial, assetTypes, canAddAssetType, statusLocked, locationLocked, expiryManagedByDocument, showViewAsset, viewQuery }: FormProps & { viewQuery: string }) {
  const modal = useLargeFormModal();
  const formRef = useRef<HTMLFormElement>(null);
  // Fixed when the form opens: a page refresh behind the dialog must not make
  // old entries look like they were made on the newest version.
  const [version] = useState(asset?.version ?? "");
  const [submissionId, setSubmissionId] = useState("");
  const [values, setValues] = useState(initial);
  const [errors, setErrors] = useState<AssetFieldErrors>({});
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saved, setSaved] = useState<SavedAsset | null>(null);
  const [types, setTypes] = useState(assetTypes);
  const [addingType, setAddingType] = useState(false);
  const [addedType, setAddedType] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);

  useEffect(() => {
    if (!saved) document.getElementById(fieldId(initial.category ? "asset_name" : "category"))?.focus();
  }, [saved, initial.category]);

  const profile = assetTypeProfile(values.category);
  // Never hide a value, or a field with a problem, behind More details.
  const optional: AssetFormField[] = ["plate_number", "colour", "registration_expiry_date"];
  const mustShowMore = optional.some((field) => values[field] || initial[field] || errors[field]);
  const showMore = moreOpen || mustShowMore;
  const filledAtStart = optional.some((field) => initial[field]);

  function set(field: AssetFormField, value: string) {
    setValues((current) => ({ ...current, [field]: value }));
    setErrors((current) => ({ ...current, [field]: undefined }));
  }

  function pickType(name: string) {
    if (name !== values.category) modal?.markDirty();
    set("category", name);
  }

  function closeNewType() {
    setAddingType(false);
    setTimeout(() => document.getElementById(fieldId("category"))?.focus(), 0);
  }

  function showErrors(fieldErrors: AssetFieldErrors, text: string) {
    setErrors(fieldErrors);
    setMessage(text);
    const first = ASSET_FORM_FIELDS.find((field) => fieldErrors[field]);
    if (first) setTimeout(() => document.getElementById(fieldId(first))?.focus(), 0);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (savingRef.current) return;
    const problems = validateAssetValues(values);
    // The browser gives an empty value for a half-typed date.
    const dateInput = formRef.current?.querySelector<HTMLInputElement>(`#${fieldId("registration_expiry_date")}`);
    if (dateInput?.validity?.badInput) problems.registration_expiry_date = "Enter a valid date.";
    if (Object.keys(problems).length) return showErrors(problems, "Check the highlighted fields.");

    savingRef.current = true;
    setSaving(true);
    setMessage(null);
    const data = new FormData();
    if (asset) {
      data.set("id", asset.id);
      data.set("version", version);
    } else {
      const id = submissionId || newSubmissionId();
      setSubmissionId(id);
      data.set("submission_id", id);
    }
    for (const field of ASSET_FORM_FIELDS) {
      const locked = (field === "status" && statusLocked) || (field === "location" && locationLocked) || (field === "registration_expiry_date" && expiryManagedByDocument);
      if (!locked) data.set(field, values[field]);
    }
    try {
      const result = await saveAssetAction(data);
      if (result.ok) {
        modal?.markClean();
        setSaved(result.asset);
      } else {
        showErrors(result.fieldErrors, result.error);
      }
    } catch {
      setMessage("The connection was lost before the save was confirmed. Your entries are still here; press the button again. It will not be saved twice.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const text = (field: AssetFormField, options: { placeholder?: string; label?: string; hint?: string; required?: boolean } = {}) => (
    <Labelled field={field} label={options.label} hint={options.hint} required={options.required} error={errors[field]}>
      <input
        id={fieldId(field)}
        name={field}
        value={values[field]}
        onChange={(e) => set(field, e.target.value)}
        placeholder={options.placeholder}
        autoComplete="off"
        aria-required={options.required || undefined}
        aria-invalid={errors[field] ? true : undefined}
        aria-describedby={describedBy(field, errors[field], options.hint)}
        className={`${input} ${border(errors[field])}`}
      />
    </Labelled>
  );

  if (saved) {
    return (
      <SavedPanel
        saved={saved}
        viewHref={showViewAsset ? `/assets/${saved.id}${viewQuery}` : null}
        onAddAnother={() => {
          setValues({ ...EMPTY_ASSET_VALUES, category: saved.category });
          setSubmissionId("");
          setErrors({});
          setMessage(null);
          setMoreOpen(false);
          setSaved(null);
        }}
      />
    );
  }

  const expiry = expiryManagedByDocument ? (
    <ReadOnly
      field="registration_expiry_date"
      value={formatAssetDate(values.registration_expiry_date) || "Not set"}
      note={<>Set by the current registration (Daftar) document. <Link href={`/assets/${asset?.id}?tab=documents`} className="font-semibold text-[#1D4ED8] underline">Open Documents</Link></>}
    />
  ) : (
    <Labelled
      field="registration_expiry_date"
      hint={formatAssetDate(values.registration_expiry_date) ? undefined : "Expiry date of the vehicle registration (Daftar)."}
      error={errors.registration_expiry_date}
    >
      <input
        id={fieldId("registration_expiry_date")}
        type="date"
        name="registration_expiry_date"
        min="1900-01-01"
        max="2199-12-31"
        value={values.registration_expiry_date}
        onChange={(e) => set("registration_expiry_date", e.target.value)}
        aria-invalid={errors.registration_expiry_date ? true : undefined}
        aria-describedby={`${describedBy("registration_expiry_date", errors.registration_expiry_date, "hint") ?? ""} asset-expiry-text`}
        className={`${input} ${border(errors.registration_expiry_date)}`}
      />
      {/* The date box follows the computer's own day / month order. */}
      <p id="asset-expiry-text" aria-live="polite" className="text-sm font-semibold text-[#111827]">
        {formatAssetDate(values.registration_expiry_date) ? <span className="mt-1 block">{formatAssetDate(values.registration_expiry_date)}</span> : null}
      </p>
    </Labelled>
  );

  return (
    <>
    <form ref={formRef} onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-7 overflow-y-auto px-4 py-5 sm:px-6">
        {message && (
          <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-800">{message}</p>
        )}

        <Section title="Asset details">
          <Labelled field="category" required error={errors.category}>
            <select
              id={fieldId("category")}
              name="category"
              value={values.category}
              // Opening "+ Add New Asset Type" is not an entry; pickType marks a real one.
              data-no-dirty
              onChange={(e) => {
                setAddedType(null);
                if (e.target.value === ADD_TYPE) setAddingType(true);
                else pickType(e.target.value);
              }}
              // An arrow key on the closed box opens the list, instead of
              // stepping through the entries (and into the action) unseen.
              onKeyDown={(e) => {
                if (!["ArrowDown", "ArrowUp", "Home", "PageUp"].includes(e.key) || !("showPicker" in e.currentTarget)) return;
                e.preventDefault();
                try { e.currentTarget.showPicker(); } catch { /* the mouse still opens it */ }
              }}
              aria-required
              aria-invalid={errors.category ? true : undefined}
              aria-describedby={describedBy("category", errors.category)}
              className={`${input} ${border(errors.category)}`}
            >
              <option value="">Select asset type…</option>
              {canAddAssetType && <option value={ADD_TYPE} className="font-bold text-[#C8151D]">+ Add New Asset Type</option>}
              {/* An asset keeps a type that is no longer offered (Needs Review). */}
              {values.category && !types.inUse.includes(values.category) && !types.other.includes(values.category) && <option value={values.category}>{values.category}</option>}
              <optgroup label="Types in use">
                {types.inUse.map((type) => <option key={type} value={type}>{type}</option>)}
              </optgroup>
              {types.other.length > 0 && (
                <optgroup label="Other types">
                  {types.other.map((type) => <option key={type} value={type}>{type}</option>)}
                </optgroup>
              )}
            </select>
            <p role="status" className="text-sm font-semibold text-[#15803D]">
              {addedType && <span className="mt-1 block">{`"${addedType}" was added and selected.`}</span>}
            </p>
          </Labelled>
          {text("asset_name", { required: true, placeholder: profile.namePlaceholder })}
          {text("model_input", { label: profile.modelLabel, placeholder: profile.modelPlaceholder, hint: profile.modelHint })}
          {text("file_number")}
        </Section>

        {profile.equipment ? (
          <Section title="Equipment details">
            {text("chassis_number", { hint: "Or the machine's serial number, if it has no chassis number." })}
            {/* The button's place stays while someone types below it. */}
            {!filledAtStart && <div className="flex items-start sm:pt-7">
              {!mustShowMore && (
                <button type="button" aria-expanded={showMore} aria-controls="asset-more-details" onClick={() => setMoreOpen((open) => !open)} className={`${secondary} w-full sm:w-auto`}>
                  <ChevronDown className={`h-4 w-4 transition motion-reduce:transition-none ${showMore ? "rotate-180" : ""}`} aria-hidden="true" />
                  {showMore ? "Hide more details" : "More details"}
                </button>
              )}
            </div>}
            {showMore && (
              <div id="asset-more-details" className={filledAtStart ? "contents" : "grid gap-x-6 gap-y-5 sm:col-span-2 sm:grid-cols-2"}>
                {text("plate_number")}
                {text("colour")}
                {expiry}
              </div>
            )}
          </Section>
        ) : (
          <Section title="Vehicle details">
            {text("plate_number")}
            {text("chassis_number")}
            {text("colour")}
            {expiry}
          </Section>
        )}

        <Section title="Location & responsibility">
          {locationLocked
            ? <ReadOnly field="location" value={values.location || "Not set"} note="This asset is at a site. Its location changes through Receive Back." />
            : text("location")}
          {text("assigned_operator_driver")}
        </Section>

        <Section title="Status & remarks">
          {statusLocked ? (
            <ReadOnly field="status" value={values.status} note={asset ? "Only the Maintenance Manager can change the status." : "New assets start as Active."} />
          ) : (
            <Labelled field="status" error={errors.status}>
              <select id={fieldId("status")} name="status" value={values.status} onChange={(e) => set("status", e.target.value)} className={`${input} ${border(errors.status)}`}>
                {(ASSET_STATUSES.includes(values.status) ? ASSET_STATUSES : [values.status, ...ASSET_STATUSES]).map((status) => <option key={status}>{status}</option>)}
              </select>
            </Labelled>
          )}
          <div className="sm:col-span-2">
            <Labelled field="remarks" error={errors.remarks}>
              <textarea id={fieldId("remarks")} name="remarks" rows={3} value={values.remarks} onChange={(e) => set("remarks", e.target.value)} className={`${input} ${border()} h-auto min-h-24 py-2.5`} />
            </Labelled>
          </div>
        </Section>
      </div>

      <div className="flex flex-col-reverse gap-2 border-t border-[#E5E7EB] bg-white px-4 py-4 sm:flex-row sm:items-center sm:justify-end sm:gap-3 sm:rounded-b-xl sm:px-6">
        <button type="button" onClick={() => modal?.requestClose()} disabled={saving} className={secondary}>Cancel</button>
        <button type="submit" disabled={saving} className={`${primary} sm:min-w-40`}>
          {saving && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
          {saving ? "Saving…" : asset ? "Save Changes" : "Add Asset"}
        </button>
      </div>
    </form>
    {addingType && (
      <NewTypeDialog
        onCancel={closeNewType}
        onSelect={(name, added) => {
          setTypes((current) => (current.inUse.includes(name) || current.other.includes(name) ? current : { ...current, other: [...current.other, name].sort((a, b) => a.localeCompare(b)) }));
          pickType(name);
          setAddedType(added ? name : null);
          closeNewType();
        }}
      />
    )}
    </>
  );
}

function describedBy(field: AssetFormField, error?: string, hint?: string) {
  if (error) return `${fieldId(field)}-error`;
  return hint ? `${fieldId(field)}-hint` : undefined;
}

function Labelled({ field, label, hint, required, error, children }: { field: AssetFormField; label?: string; hint?: string; required?: boolean; error?: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <label htmlFor={fieldId(field)} className="block text-sm font-semibold text-[#111827]">
        {label ?? ASSET_FIELD_LABELS[field]}
        {required && <span className="text-[#ED1C24]"> *</span>}
      </label>
      {children}
      {error ? (
        <p id={`${fieldId(field)}-error`} className="mt-1 text-sm font-semibold text-[#B91C1C]">{error}</p>
      ) : hint ? (
        <p id={`${fieldId(field)}-hint`} className="mt-1 text-[13px] text-[#6B7280]">{hint}</p>
      ) : null}
    </div>
  );
}

function ReadOnly({ field, value, note }: { field: AssetFormField; value: string; note: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p id={`${fieldId(field)}-label`} className="text-sm font-semibold text-[#111827]">{ASSET_FIELD_LABELS[field]}</p>
      <p aria-labelledby={`${fieldId(field)}-label`} className="mt-1.5 flex min-h-11 items-center break-words rounded-md border border-[#E5E7EB] bg-gray-50 px-3 py-2 text-[15px] font-semibold text-[#111827]">{value}</p>
      <p className="mt-1 text-[13px] text-[#6B7280]">{note}</p>
    </div>
  );
}

// Over the asset form, which stays as it is underneath.
function NewTypeDialog({ onSelect, onCancel }: { onSelect: (name: string, added: boolean) => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [existing, setExisting] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (savingRef.current) return;
    if (existing) return onSelect(existing, false);
    if (name.trim().length < 2) return setError("Enter the asset type name (at least 2 characters).");
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const result = await addAssetTypeAction(name);
      if (result.ok) return onSelect(result.name, true);
      setError(result.error);
      setExisting(result.existing ?? null);
    } catch {
      setError("The connection was lost. Press Save & Select again.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  // Escape closes this dialog only. The asset form listens on the document, so
  // the key is taken here before it gets there.
  const cancelRef = useRef(onCancel);
  useEffect(() => { cancelRef.current = onCancel; });
  useEffect(() => {
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (!savingRef.current) cancelRef.current();
    }
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, []);

  function onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key !== "Tab") return;
    event.stopPropagation();
    const stops = [...event.currentTarget.querySelectorAll<HTMLElement>("input, button:not(:disabled)")];
    const edge = event.shiftKey ? stops[0] : stops[stops.length - 1];
    if (document.activeElement !== edge) return;
    event.preventDefault();
    (event.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onKeyDown={onKeyDown} onMouseDown={(e) => { if (e.target === e.currentTarget) e.preventDefault(); }}>
      <form onSubmit={submit} noValidate role="dialog" aria-modal="true" aria-labelledby="new-asset-type-heading" className="w-full max-w-md rounded-xl bg-white shadow-2xl">
        <div className="border-b border-[#E5E7EB] px-6 py-5">
          <h3 id="new-asset-type-heading" className="text-lg font-black text-[#111827]">Add New Asset Type</h3>
          <p className="mt-1 text-sm text-[#4B5563]">Use this only when the type is not in the list.</p>
        </div>
        <div className="px-6 py-5">
          <label htmlFor="new-asset-type" className="block text-sm font-semibold text-[#111827]">Asset Type Name<span className="text-[#ED1C24]"> *</span></label>
          <input
            id="new-asset-type"
            data-no-dirty
            autoFocus
            autoComplete="off"
            maxLength={ASSET_TYPE_MAX}
            readOnly={saving}
            value={name}
            placeholder="e.g. Air Dryer"
            onChange={(e) => { setName(e.target.value); setError(null); setExisting(null); }}
            aria-required
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "new-asset-type-error" : undefined}
            className={`${input} ${border(error ?? undefined)}`}
          />
          {error && <p id="new-asset-type-error" role="alert" className="mt-1.5 text-sm font-semibold text-[#B91C1C]">{error}{existing ? " You can select it instead." : ""}</p>}
        </div>
        <div className="flex flex-col-reverse gap-2 border-t border-[#E5E7EB] px-6 py-4 sm:flex-row sm:justify-end sm:gap-3">
          <button type="button" onClick={onCancel} disabled={saving} className={secondary}>Cancel</button>
          <button type="submit" disabled={saving} className={`${primary} min-w-0`}>
            {saving && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
            <span className="truncate">{saving ? "Saving…" : existing ? `Select ${existing}` : "Save & Select"}</span>
          </button>
        </div>
      </form>
    </div>
  );
}

function SavedPanel({ saved, viewHref, onAddAnother }: { saved: SavedAsset; viewHref: string | null; onAddAnother: () => void }) {
  const modal = useLargeFormModal();
  const doneRef = useRef<HTMLButtonElement>(null);
  useEffect(() => doneRef.current?.focus(), []);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-8 text-center sm:px-6" role="status">
        <CheckCircle2 className="mx-auto h-12 w-12 text-[#16A34A]" aria-hidden="true" />
        <p className="mt-3 text-lg font-bold text-[#111827]">{saved.created ? "Asset added" : saved.changed.length ? "Changes saved" : "Nothing was changed"}</p>
        <p className="mt-3 text-2xl font-black text-[#ED1C24]">{saved.assetCode}</p>
        <p className="mt-1 break-words text-base font-semibold text-[#111827]">{saved.assetName}</p>
        <p className="mt-0.5 text-sm text-[#4B5563]">{saved.category}</p>
        {saved.changed.length > 0 && <p className="mt-3 text-sm text-[#4B5563]">Updated: {saved.changed.join(", ")}</p>}
      </div>
      <div className="flex flex-col-reverse gap-2 border-t border-[#E5E7EB] px-4 py-4 sm:flex-row sm:justify-end sm:gap-3 sm:px-6">
        {saved.created && <button type="button" onClick={onAddAnother} className={secondary}>Add Another</button>}
        {viewHref && <Link href={viewHref} className={secondary}>View Asset</Link>}
        <button ref={doneRef} type="button" onClick={() => modal?.requestClose()} className={primary}>Done</button>
      </div>
    </div>
  );
}
