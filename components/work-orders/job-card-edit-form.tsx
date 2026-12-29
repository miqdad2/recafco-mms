"use client";

import { startTransition, useActionState, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertCircle, CalendarClock, ClipboardList, FileText, Loader2, Package, Paperclip, Users } from "lucide-react";

import { saveJobCardEditAction, type JobCardEditState } from "@/app/actions/maintenance";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormSection } from "@/components/ui/form-section";
import { CancelEditButton } from "@/components/work-orders/cancel-edit-button";
import { JobCardMaterialsEditor, type EditInventoryLine, type EditManualLine } from "@/components/work-orders/edit/job-card-materials-editor";
import { DEFAULT_MAINTENANCE_TYPE, MAINTENANCE_TYPES } from "@/lib/work-orders/maintenance-types";
import { formatKuwaitDateTime } from "@/lib/format/kuwait-time";
import type { EditTab } from "@/lib/work-orders/job-card-edit-tabs";
import { FROM_DAILY_ACTIVITY, type DailyActivityFilters } from "@/lib/work-orders/daily-activity-return";

// Edit Job Card — six sections the user can open in any order (no forced
// steps). Job Details, Dates & Time, Materials and Additional Details are
// one form saved with Save Changes (saveJobCardEditAction, one transaction).
// Work Team & Hours and Attachments use their own existing dialogs, saved
// straight away — they sit outside the form element (a form cannot contain
// another form). Every section stays mounted, so switching never loses what
// was typed.

const WORKER_TYPES = ["Auto", "Mechanical", "Electrical", "Other"];
const PRIORITIES = ["Low", "Normal", "High", "Urgent"];

import type { MaterialPriceFlags } from "@/lib/permissions/material-prices";

type FormRecord = Record<string, string | number | null | undefined>;
type Option = { id: string; name: string };
type AssetOption = { id: string; asset_code: string; asset_name: string };

export type JobCardEditRelated = {
  detailHref: string;
  timing: { completed: string; duration: string; approved: string | null };
  /** returned: sent back for correction, so the Inventory list is open again. help: the exact next step. */
  materialsRequest: { number: string | null; status: string; href: string; returned: boolean; help: string } | null;
  /** The Manager's return remarks while the correction is open. */
  closureReturn: { remarks: string | null; byName: string | null; at: string } | null;
  attachmentsCount: number;
  teamCount: number;
  inventoryLines: EditInventoryLine[];
  manualLines: EditManualLine[];
  priceFlags: MaterialPriceFlags;
};

const TABS: Array<{ id: EditTab; label: string; icon: typeof FileText; savedSeparately?: boolean }> = [
  { id: "details", label: "Job Details", icon: ClipboardList },
  { id: "dates", label: "Dates & Time", icon: CalendarClock },
  { id: "team", label: "Work Team & Hours", icon: Users, savedSeparately: true },
  { id: "materials", label: "Materials", icon: Package },
  { id: "attachments", label: "Attachments", icon: Paperclip, savedSeparately: true },
  { id: "additional", label: "Additional Details", icon: FileText },
];

// Which section a server-reported field belongs to.
const FIELD_TAB: Record<string, EditTab> = {
  ordered_by: "details", requested_by_department_id: "details", asset_id: "details", job_location: "details", asset_category: "details",
  serial_number: "details", plate_number: "details", maintenance_type: "details", worker_type: "details", priority: "details",
  operator_complaint: "details", description_of_work: "details", running_hours: "details", kilometers: "details", estimated_labor_hours: "details",
  date_of_order: "dates", job_card_start_date: "dates", job_card_open_time: "dates", job_card_end_date: "dates",
  materials: "materials",
  operator_requester_confirmation: "additional", supervisor_verification: "additional", maintenance_manager_closure: "additional",
  next_service_date: "additional", next_service_kilometer: "additional", next_service_running_hours: "additional",
};

const select = "focus-ring mt-1 min-h-11 w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2";
const help = "mt-1 text-xs leading-relaxed text-[#6B7280]";

function Hint({ children }: { children: ReactNode }) {
  return <p className={help}>{children}</p>;
}

function ReadOnly({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-sm font-semibold text-[#111827]">{label}</p>
      <p className="mt-1 rounded-md bg-[#F9FAFB] px-3 py-2 text-sm text-[#374151]">{value}</p>
    </div>
  );
}

function AutomaticNote({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-[#E5E7EB] bg-[#F9FAFB] px-3 py-2 text-sm text-[#4B5563] md:col-span-2">{children}</p>;
}

export function JobCardEditForm({
  workOrder,
  departments,
  assets,
  related,
  cancelHref,
  dailyActivityFilters = null,
  canRequestMaterials = false,
  derivedEstimateHours = null,
  version,
  statusLabel,
  initialTab = "details",
  workTeamPanel,
  attachmentsPanel,
}: {
  workOrder: FormRecord;
  departments: Option[];
  assets: AssetOption[];
  related: JobCardEditRelated;
  cancelHref: string;
  /** Opened from Daily Activity: its filters, so Save Changes goes back there. */
  dailyActivityFilters?: DailyActivityFilters | null;
  canRequestMaterials?: boolean;
  /** Sum of the assigned workers' estimates when any has one: the total is then read-only. */
  derivedEstimateHours?: number | null;
  /** work_orders.updated_at when the page was loaded — a save over a newer version is refused. */
  version: string;
  statusLabel: string;
  initialTab?: EditTab;
  workTeamPanel: ReactNode;
  attachmentsPanel: ReactNode;
}) {
  const [state, action, pending] = useActionState<JobCardEditState, FormData>(saveJobCardEditAction, null);
  const formRef = useRef<HTMLFormElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<EditTab>(initialTab);
  const [dirty, setDirty] = useState(false);
  // A section with a browser-reported empty required field (onInvalid below).
  const [invalidTab, setInvalidTab] = useState<EditTab | null>(null);
  const submittingRef = useRef(false);

  // A new save result: open the section the problem is in (adjusting state
  // while rendering, not in an effect).
  const serverErrorTab = state?.field ? FIELD_TAB[state.field] ?? null : null;
  const [seenState, setSeenState] = useState(state);
  if (state !== seenState) {
    setSeenState(state);
    setInvalidTab(null);
    if (serverErrorTab) setTab(serverErrorTab);
  }
  const errorTab = invalidTab ?? serverErrorTab;

  // Show the problem and move to the field it is about.
  useEffect(() => {
    if (!state) return;
    submittingRef.current = false;
    requestAnimationFrame(() => {
      errorRef.current?.scrollIntoView({ block: "center" });
      const field = state.field ? formRef.current?.elements.namedItem(state.field) : null;
      if (field instanceof HTMLElement) field.focus();
    });
  }, [state]);

  // Leaving the page (reload, close, typed address) with unsaved changes.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (submittingRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  // Submitted by hand: a <form action> makes React reset the form afterwards,
  // which would clear everything typed when the save is refused.
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // The ref also stops a second click before React shows the save as pending.
    if (pending || submittingRef.current) return;
    submittingRef.current = true;
    const form = new FormData(event.currentTarget);
    startTransition(() => action(form));
  }

  // A required field left empty in a closed section: open that section so the
  // browser can show its message.
  function onInvalid(event: FormEvent<HTMLFormElement>) {
    const el = event.target as HTMLElement;
    const panel = el.closest<HTMLElement>("[data-edit-tab]");
    const target = panel?.dataset.editTab as EditTab | undefined;
    if (target && target !== tab) {
      setTab(target);
      setInvalidTab(target);
      requestAnimationFrame(() => (el as HTMLInputElement).reportValidity?.());
    }
  }

  const markDirty = () => setDirty(true);
  const legacyType = (value: unknown, list: readonly string[]) => (typeof value === "string" && value && !list.includes(value) ? value : null);
  const legacyMaintenance = legacyType(workOrder.maintenance_type, MAINTENANCE_TYPES);
  const legacyWorker = legacyType(workOrder.worker_type, WORKER_TYPES);
  const panel = (id: EditTab) => ({ "data-edit-tab": id, hidden: tab !== id, role: "tabpanel", id: `edit-panel-${id}`, "aria-labelledby": `edit-tab-${id}` } as const);
  const badge = (id: EditTab) => (id === "team" ? related.teamCount : id === "attachments" ? related.attachmentsCount : id === "materials" ? related.inventoryLines.length + related.manualLines.length : null);

  return (
    <div className="space-y-4 pb-24">
      {/* Job Card number and status, always visible. */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#E5E7EB] bg-white px-4 py-3 shadow-sm">
        <div className="min-w-0">
          <p className="text-xs font-bold uppercase tracking-wide text-[#6B7280]">Job Card</p>
          <p className="break-words text-lg font-black text-[#111827]">{String(workOrder.work_order_number ?? "Job Card")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-md bg-blue-50 px-2.5 py-1 text-sm font-bold text-blue-800">{statusLabel}</span>
          {dirty ? <span className="rounded-md bg-amber-50 px-2.5 py-1 text-sm font-bold text-amber-800">Unsaved changes</span> : null}
        </div>
      </div>

      {/* Sections — open any of them directly. */}
      <div role="tablist" aria-label="Edit Job Card sections" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1">
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          const count = badge(t.id);
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`edit-tab-${t.id}`}
              aria-selected={active}
              aria-controls={`edit-panel-${t.id}`}
              onClick={() => setTab(t.id)}
              className={`focus-ring relative inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md border px-3 text-sm font-bold transition ${
                active ? "border-[#ED1C24] bg-red-50 text-[#B91C1C]" : "border-[#E5E7EB] bg-white text-[#374151] hover:bg-gray-50"
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              {t.label}
              {count ? <span className="rounded-full bg-gray-100 px-1.5 text-xs font-semibold text-[#4B5563]">{count}</span> : null}
              {errorTab === t.id ? (
                <span className="ml-0.5 inline-flex h-2.5 w-2.5 rounded-full bg-[#DC2626]" aria-label="has a problem" title="This section has a problem" />
              ) : null}
            </button>
          );
        })}
      </div>

      {related.closureReturn ? (
        <div role="status" className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-[#111827]">
          <p className="font-black text-[#92400E]">Returned for correction</p>
          <p className="mt-0.5 whitespace-pre-line break-words font-semibold">{related.closureReturn.remarks || "No remarks were written."}</p>
          <p className="mt-0.5 text-xs text-[#4B5563]">{related.closureReturn.byName ?? "Manager"} · {formatKuwaitDateTime(related.closureReturn.at)}</p>
        </div>
      ) : null}

      {state ? (
        <div ref={errorRef} role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{state.pricePermissionChanged ? state.error : `${state.error} Nothing was saved. Your changes are still in the form.`}</span>
        </div>
      ) : null}

      <form ref={formRef} onSubmit={submit} onInvalidCapture={onInvalid} onChange={markDirty} className="space-y-5">
        <input type="hidden" name="id" value={String(workOrder.id)} />
        <input type="hidden" name="edit_version" value={version} />
        {dailyActivityFilters ? (
          <>
            <input type="hidden" name="return_from" value={FROM_DAILY_ACTIVITY} />
            {Object.entries(dailyActivityFilters).map(([key, value]) => (
              <input key={key} type="hidden" name={`return_${key}`} value={value} />
            ))}
          </>
        ) : null}
        {/* Kept as they are: no longer edited here. */}
        <input type="hidden" name="assigned_supervisor_id" value={typeof workOrder.assigned_supervisor_id === "string" ? workOrder.assigned_supervisor_id : ""} />
        <input type="hidden" name="notes" value={typeof workOrder.notes === "string" ? workOrder.notes : ""} />
        {/* Older paper-form start / end times: not shown, sent back exactly as
            stored (an absent field would be saved as blank). The start feeds the
            overdue reports. */}
        <input type="hidden" name="starting_datetime" value={typeof workOrder.starting_datetime === "string" ? workOrder.starting_datetime : ""} />
        <input type="hidden" name="ending_datetime" value={typeof workOrder.ending_datetime === "string" ? workOrder.ending_datetime : ""} />

        <div {...panel("details")} className="space-y-5">
          <FormSection title="Job Details" description="Who asked for the work, which machine it is for and what is wrong.">
            <Field label="Requested by *" name="ordered_by" defaultValue={workOrder.ordered_by} required />
            <Field label="Requested by department" name="requested_by_department_id">
              <select className={select} name="requested_by_department_id" defaultValue={workOrder.requested_by_department_id ?? ""}>
                <option value="">Not assigned</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </Field>
            <Field label="Machine / Asset" name="asset_id">
              <select className={select} name="asset_id" defaultValue={workOrder.asset_id ?? ""}>
                <option value="">No asset selected</option>
                {assets.map((a) => (
                  <option key={a.id} value={a.id}>{a.asset_code} - {a.asset_name}</option>
                ))}
              </select>
            </Field>
            <Field label="Job location" name="job_location" defaultValue={workOrder.job_location} />
            <div className="grid gap-4 sm:grid-cols-3 md:col-span-2">
              <Field label="Asset category" name="asset_category" defaultValue={workOrder.asset_category} />
              <Field label="Serial number" name="serial_number" defaultValue={workOrder.serial_number} />
              <Field label="Plate number" name="plate_number" defaultValue={workOrder.plate_number} />
              <p className={`${help} sm:col-span-3 -mt-2`}>
                Copied onto this Job Card when it was created. Changing them here does not change the asset record, and choosing another asset does not update them.
              </p>
            </div>
            <Field label="Maintenance type" name="maintenance_type">
              <select className={select} name="maintenance_type" defaultValue={workOrder.maintenance_type ?? DEFAULT_MAINTENANCE_TYPE}>
                {legacyMaintenance ? <option value={legacyMaintenance}>{legacyMaintenance} (older value)</option> : null}
                {MAINTENANCE_TYPES.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </Field>
            <Field label="Worker type" name="worker_type">
              <select className={select} name="worker_type" defaultValue={workOrder.worker_type ?? "Mechanical"}>
                {legacyWorker ? <option value={legacyWorker}>{legacyWorker} (older value)</option> : null}
                {WORKER_TYPES.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </Field>
            <Field label="Priority" name="priority">
              <select className={select} name="priority" defaultValue={workOrder.priority ?? "Normal"}>
                {PRIORITIES.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </Field>
            <div className="hidden md:block" aria-hidden="true" />
            <label className="block md:col-span-2">
              <span className="text-sm font-semibold text-[#111827]">Operator complaint</span>
              <textarea className="focus-ring mt-1 min-h-24 w-full rounded-md border border-[#E5E7EB] px-3 py-2" name="operator_complaint" defaultValue={workOrder.operator_complaint ?? ""} />
            </label>
            <label className="block md:col-span-2">
              <span className="text-sm font-semibold text-[#111827]">Description of work</span>
              <textarea className="focus-ring mt-1 min-h-24 w-full rounded-md border border-[#E5E7EB] px-3 py-2" name="description_of_work" defaultValue={workOrder.description_of_work ?? ""} />
            </label>
            <Field label="Running hours" name="running_hours" type="number" min="0" step="any" defaultValue={workOrder.running_hours} />
            <Field label="Kilometers" name="kilometers" type="number" min="0" step="any" defaultValue={workOrder.kilometers} />
            {derivedEstimateHours === null ? (
              <div>
                <Field label="Total Estimated Worker Hours" name="estimated_labor_hours" type="number" min="0" step="any" defaultValue={workOrder.estimated_labor_hours} />
                <Hint>Combined working hours expected for all workers. When workers have their own estimates (Work Team &amp; Hours), the total is their sum.</Hint>
              </div>
            ) : null}
          </FormSection>
        </div>

        <div {...panel("dates")} className="space-y-5">
          <FormSection title="Dates & Time" description="All times are Kuwait time. Optional dates stay empty until you enter them.">
            <Field label="Date of order *" name="date_of_order" type="date" defaultValue={workOrder.date_of_order} required />
            <div>
              <Field label="Job Card Closed Date" name="job_card_end_date" type="date" defaultValue={workOrder.job_card_end_date ?? ""} />
              <Hint>Optional. Cannot be before the Open Date. This is not the Manager&apos;s approval.</Hint>
            </div>
            <div>
              <Field label="Job Card Open Date" name="job_card_start_date" type="date" defaultValue={workOrder.job_card_start_date ?? ""} />
              <Hint>Optional. The date this Job Card was opened.</Hint>
            </div>
            <div>
              <Field label="Job Card Open Time" name="job_card_open_time" type="time" defaultValue={workOrder.job_card_open_time ?? undefined} />
              <Hint>Optional. Enter it only if the opening time is known; it is needed for Elapsed Time.</Hint>
            </div>
            <div className="grid gap-4 sm:grid-cols-3 md:col-span-2">
              <ReadOnly label="Work Completed" value={related.timing.completed} />
              <ReadOnly label="Elapsed Time" value={related.timing.duration} />
              <ReadOnly label="Manager Approved On" value={related.timing.approved ?? "Not approved yet"} />
              <p className={`${help} sm:col-span-3 -mt-2`}>Filled automatically from worker time and the closure request. They cannot be changed here.</p>
            </div>
          </FormSection>
        </div>

        <div {...panel("materials")} className="space-y-5">
          <section className="rounded-md border border-[#E5E7EB] bg-white p-4 shadow-sm sm:p-5">
            <h2 className="text-base font-bold text-[#111827]">Materials</h2>
            <p className="mb-4 mt-0.5 text-sm text-[#6B7280]">Inventory materials, manual materials and outside services needed for this Job Card.</p>
            <JobCardMaterialsEditor
              inventoryLines={related.inventoryLines}
              manualLines={related.manualLines}
              initialPriceFlags={related.priceFlags}
              saveProblem={state}
              openRequest={related.materialsRequest && related.materialsRequest.status !== "Issued" ? related.materialsRequest : null}
              detailHref={related.detailHref}
              canRequestMaterials={canRequestMaterials}
              onDirty={markDirty}
            />
          </section>
        </div>

        <div {...panel("additional")} className="space-y-5">
          <FormSection title="Additional Details" description="Text printed on the paper Job Card, and the next service.">
            <AutomaticNote>
              Paper-form signature text, printed on the Job Card. Writing here does not approve, verify or close the Job Card: closure goes through Request Closure and the Manager&apos;s approval.
            </AutomaticNote>
            <Field label="Operator / requester confirmation" name="operator_requester_confirmation" defaultValue={workOrder.operator_requester_confirmation} />
            <Field label="Supervisor verification" name="supervisor_verification" defaultValue={workOrder.supervisor_verification} />
            <Field label="Maintenance manager closure (text)" name="maintenance_manager_closure" defaultValue={workOrder.maintenance_manager_closure} />
            <div className="hidden md:block" aria-hidden="true" />
            <AutomaticNote>Next service, printed on this Job Card. It does not change the asset&apos;s own service schedule.</AutomaticNote>
            <Field label="Next service date" name="next_service_date" type="date" defaultValue={workOrder.next_service_date} />
            <Field label="Next service kilometers" name="next_service_kilometer" type="number" min="0" step="any" defaultValue={workOrder.next_service_kilometer} />
            <Field label="Next service running hours" name="next_service_running_hours" type="number" min="0" step="any" defaultValue={workOrder.next_service_running_hours} />
          </FormSection>
        </div>

        {/* Fixed, not sticky: the page body is its own (non-scrolling) scroll
            container, so position: sticky never engages there. Sits above the
            phone bottom navigation and beside the desktop sidebar. */}
        <div className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-20 flex flex-wrap items-center justify-end gap-2 border-t border-[#E5E7EB] bg-white/95 px-4 py-3 shadow-[0_-4px_12px_rgba(17,24,39,0.06)] lg:bottom-0 lg:left-64 lg:px-6">
          {TABS.find((t) => t.id === tab)?.savedSeparately ? (
            <p className="mr-auto hidden text-xs text-[#6B7280] sm:block">This section saves in its own dialogs. Save Changes saves the other sections.</p>
          ) : null}
          <CancelEditButton returnHref={cancelHref} />
          <Button type="submit" className="min-h-11" disabled={pending}>
            {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : null}
            {pending ? "Saving…" : "Save Changes"}
          </Button>
        </div>
      </form>

      {/* Saved straight away by their own dialogs — outside the form. */}
      <div {...panel("team")}>{workTeamPanel}</div>
      <div {...panel("attachments")}>{attachmentsPanel}</div>
    </div>
  );
}
