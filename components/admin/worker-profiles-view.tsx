"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { Eye, Loader2, Pencil, Plus, Search, UserCheck, Users, UserX, X } from "lucide-react";

import { StatusBadge } from "@/components/ui/status-badge";
import { setWorkerProfileActiveAction } from "@/app/actions/workers";
import { WorkerProfileFormModal } from "@/components/admin/worker-profile-form-modal";
import type { WorkerProfileRow } from "@/lib/backend/workers/service";
import { WORKER_TYPES } from "@/lib/backend/workers/constants";
import { isSalaryPending, salaryMethodLabel } from "@/lib/backend/workers/salary";

type TypeFilter = "all" | (typeof WORKER_TYPES)[number];
type StatusFilter = "active" | "inactive" | "all";

// Worker Profiles layout: the app-wide `td, th { overflow-wrap: anywhere }`
// (globals.css) lets an auto-width table shrink every column to a letter or
// two, which split "Edit", "Deactivate", "Active" and "Mechanical" mid-word.
// This table turns that off for its own cells, keeps short values on one line
// (whitespace-nowrap) and lets only long free text (name, job title, location)
// wrap between words. All 11 columns need about 1,450 px, so:
//   ≥ 1760 px  every column separately (WIDE);
//   1280–1759  the same table with related values stacked (Worker = name,
//              status, Employee ID, phone; Type / Division; Job Title /
//              Location) — about 950 px, no sideways scrolling;
//   < 1280     one card per worker.
const WIDE = "hidden min-[1760px]:table-cell";
const COMPACT = "min-[1760px]:hidden";

const actionBase =
  "inline-flex h-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-3 text-sm font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-60";
const editButton = `${actionBase} border-[#C9D6EA] bg-[#EEF3FA] text-[#244B83] hover:bg-[#E1EAF6] focus-visible:outline-[#244B83]`;
const deactivateButton = `${actionBase} border-[#F3C6C2] bg-[#FEF3F2] text-[#B42318] hover:bg-[#FDE4E1] focus-visible:outline-[#B42318]`;
const reactivateButton = `${actionBase} border-[#B7E1CD] bg-[#EAF6F0] text-[#11704C] hover:bg-[#DDF0E6] focus-visible:outline-[#16845A]`;
const viewButton = `${actionBase} border-[#D1D5DB] bg-white text-[#374151] hover:bg-gray-50 focus-visible:outline-[#6B7280]`;
const icon = "h-4 w-4 shrink-0";

export function WorkerProfilesView({
  workers,
  canViewCosts,
  canManageWorkerProfiles,
}: {
  workers: WorkerProfileRow[];
  // Worker Rate Visibility and Data Entry Lockdown Unit 10F.4, Task 1: hides
  // the Hourly Rate column entirely for anyone without cost visibility
  // (Data Entry), rather than a "Not visible" placeholder — the preferred
  // option per the task.
  canViewCosts: boolean;
  // Task 2: hides Edit/Deactivate/Reactivate — Add Worker stays visible for
  // everyone, since Data Entry can still create a profile.
  canManageWorkerProfiles: boolean;
}) {
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("active");
  const [modalWorker, setModalWorker] = useState<WorkerProfileRow | "new" | null>(null);
  // Worker Profile Data Entry Contact Fields and Manager Salary Only Unit
  // 10G.41D, Task 3: Data Entry's read-only "View" action opens the same
  // modal as Manager's "Edit" — this flag is what tells it to disable every
  // field and hide the Save button instead of asserting who's allowed to
  // submit (the server already does that; this is just which UI mode to
  // show).
  const [viewMode, setViewMode] = useState(false);
  // Deactivate asks first (the server action and its checks are unchanged).
  const [confirming, setConfirming] = useState<WorkerProfileRow | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workers.filter((w) => {
      if (typeFilter !== "all" && w.worker_type !== typeFilter) return false;
      if (statusFilter === "active" && !w.is_active) return false;
      if (statusFilter === "inactive" && w.is_active) return false;
      // Worker Profile Form Simplification and Division Rename Unit 10G.6,
      // Task 6: search also matches Employee ID and Division (skill_category).
      if (
        q &&
        !w.name.toLowerCase().includes(q) &&
        !(w.employee_id ?? "").toLowerCase().includes(q) &&
        !(w.skill_category ?? "").toLowerCase().includes(q) &&
        !(w.phone ?? "").toLowerCase().includes(q)
      )
        return false;
      return true;
    });
  }, [workers, search, typeFilter, statusFilter]);

  const filtersActive = search.trim() !== "" || typeFilter !== "all" || statusFilter !== "active";
  const openEdit = (w: WorkerProfileRow) => {
    setModalWorker(w);
    setViewMode(false);
  };
  const openView = (w: WorkerProfileRow) => {
    setModalWorker(w);
    setViewMode(true);
  };

  const actionsFor = (w: WorkerProfileRow, stretch = false) => {
    const grow = stretch ? " flex-1 sm:flex-none" : "";
    if (!canManageWorkerProfiles) {
      // Task 3/4 — Data Entry can look at a worker's full non-sensitive
      // details (including Nationality/Reporting Manager, not shown in this
      // table) without being able to change anything — "create but not
      // edit" stays true.
      return (
        <button type="button" onClick={() => openView(w)} className={viewButton + grow} aria-label={`View ${w.name}`}>
          <Eye className={icon} aria-hidden />
          View
        </button>
      );
    }
    return (
      <>
        <button type="button" onClick={() => openEdit(w)} className={editButton + grow} aria-label={`Edit ${w.name}`}>
          <Pencil className={icon} aria-hidden />
          Edit
        </button>
        {w.is_active ? (
          <button type="button" onClick={() => setConfirming(w)} className={deactivateButton + grow} aria-label={`Deactivate ${w.name}`}>
            <UserX className={icon} aria-hidden />
            Deactivate
          </button>
        ) : (
          <form action={setWorkerProfileActiveAction} className={stretch ? "flex flex-1 sm:flex-none" : "flex"}>
            <input type="hidden" name="id" value={w.id} />
            <input type="hidden" name="is_active" value="true" />
            <ReactivateButton name={w.name} className={reactivateButton + grow} />
          </form>
        )}
      </>
    );
  };

  const salaryCell = (w: WorkerProfileRow) => (
    <>
      {isSalaryPending(w) ? (
        <StatusBadge label="Salary Pending" tone="amber" />
      ) : (
        <StatusBadge label={w.salary_input_method === "manual_hourly_rate" ? "Manual Rate" : "Set"} tone="green" />
      )}
      {/* Worker Salary Cost Method and Rate Calculation Unit 10G.68, Task 11
          — the method as a small muted line under the status badge. */}
      {!isSalaryPending(w) && salaryMethodLabel(w.salary_input_method) && (
        <p className="mt-1 text-xs text-[#6B7280]">{salaryMethodLabel(w.salary_input_method)}</p>
      )}
    </>
  );

  return (
    <div className="space-y-4">
      {/* Search, filters and Add Worker */}
      <div className="flex flex-col gap-3 rounded-lg border border-[#E5E7EB] bg-white p-3 shadow-sm xl:flex-row xl:items-center xl:justify-between">
        <div className="flex min-w-0 flex-col gap-3 md:flex-row md:flex-wrap md:items-center">
          <div className="relative w-full md:w-72">
            <label htmlFor="worker-search" className="sr-only">
              Search workers
            </label>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#6B7280]" aria-hidden />
            <input
              id="worker-search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, Employee ID, division…"
              className="focus-ring h-10 w-full rounded-md border border-[#D1D5DB] bg-white pl-9 pr-3 text-sm text-[#111827] placeholder:text-[#9CA3AF]"
            />
          </div>
          <FilterGroup
            label="Type"
            value={typeFilter}
            onChange={setTypeFilter}
            options={[{ value: "all", label: "All Types" }, ...WORKER_TYPES.map((t) => ({ value: t, label: t }))]}
          />
          <FilterGroup
            label="Status"
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: "active", label: "Active" },
              { value: "inactive", label: "Inactive" },
              { value: "all", label: "All" },
            ]}
          />
        </div>
        <button
          type="button"
          onClick={() => {
            setModalWorker("new");
            setViewMode(false);
          }}
          className="inline-flex h-10 w-full shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-[#ED1C24] px-4 text-sm font-bold text-white transition hover:bg-[#C8181E] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#ED1C24] sm:w-auto sm:self-start xl:self-auto"
        >
          <Plus className={icon} aria-hidden />
          Add Worker
        </button>
      </div>

      <p className="text-sm text-[#4B5563]" aria-live="polite">
        Showing <strong className="text-[#142438]">{filtered.length}</strong> of {workers.length} worker{workers.length === 1 ? "" : "s"}
      </p>

      {filtered.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-[#D1D5DB] bg-white px-4 py-12 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[#F4F6F9]">
            <Users className="h-6 w-6 text-[#6B7280]" aria-hidden />
          </span>
          <p className="text-sm font-semibold text-[#142438]">No workers match your search or filters.</p>
          {filtersActive ? (
            <button
              type="button"
              onClick={() => {
                setSearch("");
                setTypeFilter("all");
                setStatusFilter("active");
              }}
              className={viewButton}
            >
              <X className={icon} aria-hidden />
              Clear filters
            </button>
          ) : null}
        </div>
      ) : (
        <>
          {/* Desktop (≥ 1280 px): the table — every column from 1760 px,
              related values stacked below that. Actions stay pinned on the
              right as a safeguard; the page itself never scrolls sideways. */}
          <div className="hidden overflow-hidden rounded-lg border border-[#E5E7EB] bg-white shadow-sm xl:block">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm [&_td]:align-middle [&_td]:[overflow-wrap:normal] [&_th]:[overflow-wrap:normal]">
                <thead className="border-b border-[#E5E7EB] bg-[#F4F6F9]">
                  {/* Worker Profile Data Entry Contact Fields and Manager
                      Salary Only Unit 10G.41D, Task 2: Salary Status is
                      Manager/Super-Admin-only and Hourly Rate needs cost
                      visibility (Unit 10F.4); Nationality/Reporting Manager
                      stay in the View/Edit popup only. */}
                  <tr className="text-[11px] font-bold uppercase tracking-wide text-[#4B5563]">
                    <th scope="col" className={`${WIDE} whitespace-nowrap px-3 py-3`}>Employee ID</th>
                    <th scope="col" className="whitespace-nowrap px-3 py-3">
                      <span className="hidden min-[1760px]:inline">Worker Name</span>
                      <span className={COMPACT}>Worker</span>
                    </th>
                    <th scope="col" className={`${WIDE} whitespace-nowrap px-3 py-3`}>Worker Type</th>
                    <th scope="col" className={`${WIDE} whitespace-nowrap px-3 py-3`}>Division</th>
                    <th scope="col" className={`${COMPACT} whitespace-nowrap px-3 py-3`}>Type / Division</th>
                    <th scope="col" className={`${WIDE} whitespace-nowrap px-3 py-3`}>Job Title</th>
                    <th scope="col" className={`${WIDE} whitespace-nowrap px-3 py-3`}>Work Location</th>
                    <th scope="col" className={`${COMPACT} whitespace-nowrap px-3 py-3`}>Job Title / Location</th>
                    <th scope="col" className={`${WIDE} whitespace-nowrap px-3 py-3`}>Contact No.</th>
                    <th scope="col" className={`${WIDE} whitespace-nowrap px-3 py-3`}>Status</th>
                    {canManageWorkerProfiles && <th scope="col" className="whitespace-nowrap px-3 py-3">Salary Status</th>}
                    {canViewCosts && (
                      <th scope="col" className="px-3 py-3 text-right min-[1760px]:whitespace-nowrap">
                        Hourly Rate (KWD)
                      </th>
                    )}
                    <th scope="col" className="sticky right-0 whitespace-nowrap bg-[#F4F6F9] px-3 py-3 shadow-[-8px_0_8px_-8px_rgba(15,23,42,0.18)]">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EEF0F3]">
                  {filtered.map((w) => (
                    <tr key={w.id} className="group transition-colors hover:bg-[#F8FAFC]">
                      <td className={`${WIDE} whitespace-nowrap px-3 py-3 tabular-nums text-[#4B5563]`}>{w.employee_id ?? "—"}</td>
                      <td className="min-w-[12rem] max-w-[16rem] break-words px-3 py-3">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="font-semibold text-[#142438]">{w.name}</span>
                          <span className={`${COMPACT} whitespace-nowrap`}>
                            <StatusBadge label={w.is_active ? "Active" : "Inactive"} tone={w.is_active ? "green" : "gray"} />
                          </span>
                        </div>
                        <p className={`${COMPACT} mt-1 text-xs tabular-nums text-[#6B7280]`}>
                          {w.employee_id ? `ID ${w.employee_id}` : "No Employee ID"}
                          {w.phone ? <span className="whitespace-nowrap"> · {w.phone}</span> : null}
                        </p>
                      </td>
                      <td className={`${WIDE} whitespace-nowrap px-3 py-3 text-[#374151]`}>{w.worker_type}</td>
                      <td className={`${WIDE} whitespace-nowrap px-3 py-3 text-[#374151]`}>{w.skill_category ?? "—"}</td>
                      <td className={`${COMPACT} whitespace-nowrap px-3 py-3`}>
                        <p className="text-[#374151]">{w.worker_type}</p>
                        <p className="mt-0.5 text-xs text-[#6B7280]">{w.skill_category ?? "—"}</p>
                      </td>
                      <td className={`${WIDE} min-w-[8rem] max-w-[13rem] break-words px-3 py-3 text-[#4B5563]`}>{w.job_title ?? "—"}</td>
                      <td className={`${WIDE} min-w-[8rem] max-w-[12rem] break-words px-3 py-3 text-[#4B5563]`}>{w.work_location ?? "—"}</td>
                      <td className={`${COMPACT} min-w-[9rem] max-w-[15rem] break-words px-3 py-3`}>
                        <p className="text-[#374151]">{w.job_title ?? "—"}</p>
                        <p className="mt-0.5 text-xs text-[#6B7280]">{w.work_location ?? "—"}</p>
                      </td>
                      <td className={`${WIDE} whitespace-nowrap px-3 py-3 tabular-nums text-[#4B5563]`}>{w.phone ?? "—"}</td>
                      <td className={`${WIDE} whitespace-nowrap px-3 py-3`}>
                        <StatusBadge label={w.is_active ? "Active" : "Inactive"} tone={w.is_active ? "green" : "gray"} />
                      </td>
                      {canManageWorkerProfiles && <td className="whitespace-nowrap px-3 py-3">{salaryCell(w)}</td>}
                      {canViewCosts && (
                        <td className="whitespace-nowrap px-3 py-3 text-right font-semibold tabular-nums text-[#142438]">{w.hourly_rate.toFixed(3)}</td>
                      )}
                      <td className="sticky right-0 whitespace-nowrap bg-white px-3 py-2 shadow-[-8px_0_8px_-8px_rgba(15,23,42,0.18)] transition-colors group-hover:bg-[#F8FAFC]">
                        <div className="flex items-center gap-2">{actionsFor(w)}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Tablet and phone (< 1280 px): one card per worker. */}
          <ul className="grid gap-3 md:grid-cols-2 xl:hidden">
            {filtered.map((w) => (
              <li key={w.id} className="flex flex-col rounded-lg border border-[#E5E7EB] bg-white p-4 shadow-sm">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words text-base font-bold text-[#142438]">{w.name}</p>
                    <p className="mt-0.5 text-xs tabular-nums text-[#6B7280]">{w.employee_id ? `Employee ID ${w.employee_id}` : "No Employee ID"}</p>
                  </div>
                  <span className="shrink-0 whitespace-nowrap">
                    <StatusBadge label={w.is_active ? "Active" : "Inactive"} tone={w.is_active ? "green" : "gray"} />
                  </span>
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                  <CardField label="Worker Type" value={w.worker_type} />
                  <CardField label="Division" value={w.skill_category} />
                  <CardField label="Job Title" value={w.job_title} />
                  <CardField label="Work Location" value={w.work_location} />
                  <CardField label="Contact No." value={w.phone} />
                  {canViewCosts ? <CardField label="Hourly Rate (KWD)" value={w.hourly_rate.toFixed(3)} strong /> : null}
                  {canManageWorkerProfiles ? (
                    <div className="col-span-2">
                      <dt className="text-xs font-semibold text-[#6B7280]">Salary Status</dt>
                      <dd className="mt-1">{salaryCell(w)}</dd>
                    </div>
                  ) : null}
                </dl>
                <div className="mt-auto pt-3">
                  <div className="flex flex-wrap gap-2 border-t border-[#EEF0F3] pt-3">{actionsFor(w, true)}</div>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      {modalWorker && (
        <WorkerProfileFormModal
          worker={modalWorker === "new" ? null : modalWorker}
          canManageWorkerProfiles={canManageWorkerProfiles}
          readOnly={viewMode}
          onClose={() => {
            setModalWorker(null);
            setViewMode(false);
          }}
        />
      )}
      {confirming ? <ConfirmDeactivate worker={confirming} onClose={() => setConfirming(null)} /> : null}
    </div>
  );
}

function CardField({ label, value, strong = false }: { label: string; value: string | null | undefined; strong?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-semibold text-[#6B7280]">{label}</dt>
      <dd className={`mt-0.5 break-words ${strong ? "font-semibold tabular-nums text-[#142438]" : "text-[#374151]"}`}>{value || "—"}</dd>
    </div>
  );
}

function ReactivateButton({ name, className }: { name: string; className: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className={className} aria-label={`Reactivate ${name}`}>
      {pending ? <Loader2 className={`${icon} animate-spin motion-reduce:animate-none`} aria-hidden /> : <UserCheck className={icon} aria-hidden />}
      Reactivate
    </button>
  );
}

function ConfirmSubmit() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="inline-flex h-11 items-center justify-center gap-2 whitespace-nowrap rounded-md bg-[#B42318] px-4 text-sm font-bold text-white transition hover:bg-[#912018] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#B42318] disabled:opacity-60"
    >
      {pending ? <Loader2 className={`${icon} animate-spin motion-reduce:animate-none`} aria-hidden /> : <UserX className={icon} aria-hidden />}
      {pending ? "Deactivating…" : "Deactivate"}
    </button>
  );
}

// Deactivate confirmation — the same setWorkerProfileActiveAction as before
// (server-side permission checks unchanged); it only asks first.
function ConfirmDeactivate({ worker, onClose }: { worker: WorkerProfileRow; onClose: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <>
      <div className="fixed inset-0 z-[60] bg-black/50" aria-hidden="true" onClick={onClose} />
      <div className="fixed inset-0 z-[70] flex items-center justify-center p-4" role="presentation">
        <div role="alertdialog" aria-modal="true" aria-labelledby="deactivate-heading" aria-describedby="deactivate-text" className="w-full max-w-md rounded-xl bg-white p-5 shadow-2xl">
          <h2 id="deactivate-heading" className="flex items-center gap-2 text-lg font-black text-[#142438]">
            <UserX className="h-5 w-5 text-[#B42318]" aria-hidden />
            Deactivate this worker?
          </h2>
          <p className="mt-2 break-words text-sm font-semibold text-[#142438]">{worker.name}</p>
          <p id="deactivate-text" className="mt-1 text-sm text-[#4B5563]">
            They will no longer be offered for new Job Card assignments. Their past work, hours and costs are kept, and you can reactivate them at any time.
          </p>
          <form
            action={async (formData) => {
              await setWorkerProfileActiveAction(formData);
              onClose();
            }}
            className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"
          >
            <input type="hidden" name="id" value={worker.id} />
            <input type="hidden" name="is_active" value="false" />
            <button
              ref={cancelRef}
              type="button"
              onClick={onClose}
              className="inline-flex h-11 items-center justify-center whitespace-nowrap rounded-md border border-[#D1D5DB] bg-white px-4 text-sm font-bold text-[#374151] hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6B7280]"
            >
              Cancel
            </button>
            <ConfirmSubmit />
          </form>
        </div>
      </div>
    </>
  );
}

function FilterGroup<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
}) {
  return (
    <div role="group" aria-label={`${label} filter`} className="flex flex-wrap items-center gap-1.5">
      <span className="mr-0.5 text-xs font-bold uppercase tracking-wide text-[#6B7280]">{label}</span>
      {options.map((o) => {
        const selected = value === o.value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(o.value)}
            className={`inline-flex h-10 items-center whitespace-nowrap rounded-full border px-3.5 text-sm font-semibold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#244B83] ${
              selected ? "border-[#244B83] bg-[#244B83] text-white" : "border-[#D1D5DB] bg-white text-[#374151] hover:border-[#244B83] hover:text-[#244B83]"
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
