"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertCircle, Check, CheckCircle2, FileText, Loader2, Pencil, Plus, RotateCcw, XCircle } from "lucide-react";
import { timeDismissButton, timeEditButton, timeIcon, timeReturnButton, timeSaveButton } from "@/components/work-orders/work-time-action-styles";

// Return for Correction: amber outline (shared work-time colours).
const returnButton = timeReturnButton;
const returnConfirmButton =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-md bg-amber-700 px-4 text-sm font-bold leading-tight text-white transition hover:bg-amber-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700 disabled:cursor-not-allowed disabled:opacity-50";

import { getClosureReviewDetailAction, type ClosureReviewDetail, type ClosureReviewWorker, type ClosureReviewAttachment } from "@/app/actions/closure-requests";
import { getSessionsForAssignmentAction } from "@/app/actions/work-sessions";
import { approveJobCardClosureModalAction, returnJobCardClosureModalAction } from "@/app/actions/workflow";
import { LargeFormModal } from "@/components/ui/large-form-modal";
import { ManagerHoursDialog } from "@/components/work-orders/manager-hours-dialog";
import { OVERLAP_WARNING } from "@/lib/work-orders/manager-hours-rules";
import { AttachmentPreviewModal } from "@/components/dashboard/attachment-preview-modal";
import { StatusBadge } from "@/components/ui/status-badge";
import { dispatchActionToast } from "@/lib/action-messages";
import type { SessionRow } from "@/lib/work-orders/work-session-totals";
import { computeHoursVariance, hoursVarianceTone, deriveSimpleWorkerState, simpleWorkerStateTone } from "@/lib/work-orders/hours-variance";
import { byTeamRole, checkWorkersReadyForClosure, isOverseeingSupervisor } from "@/lib/work-orders/closure-readiness";
import { supervisorInvolvementLabel, SUPERVISION_ONLY_LABEL } from "@/lib/work-orders/supervisor-involvement";
import { NotRequiredNote } from "@/components/work-orders/requirement-not-required";
import { JobCardTimeDetails, WorkerHoursSummary } from "@/components/work-orders/job-card-time-details";
import { formatDecimalHours, formatDurationMinutes, formatKuwaitDateTime, formatKuwaitMoment } from "@/lib/format/kuwait-time";
import { HoursReviewNotice, NeedsReviewBadge } from "@/components/work-orders/hours-review";
import { enteredReasonText } from "@/lib/work-orders/hours-review";
import { PRICE_PERMISSION_CHANGED_MESSAGE } from "@/lib/permissions/material-prices";
import { ClosureResubmissionPanel } from "@/components/dashboard/closure-resubmission-panel";
import { ClosureMaterialCosts, type MaterialPriceDraft } from "@/components/dashboard/closure-material-costs";

// Closure Requests Review Popup Unit 10G.2.
//
// Task 1/10: opened from the Closure Requests list's "Review Closure"
// button — fetches its OWN detail on demand (getClosureReviewDetailAction,
// Pattern B), never preloaded for the whole list. Per-worker session rows
// are fetched the same way, once per worker, only after this popup opens
// (getSessionsForAssignmentAction — the same call SessionHistoryModal
// already makes for one worker at a time; no bulk session query exists in
// this codebase, so N small parallel calls for the handful of workers on
// ONE Job Card is the only mechanism available and is cheap at this scale).
//
// Task 4: "Correct Session" swaps this popup's body for the EXISTING,
// completely unmodified SessionHistoryModal (Unit 8/10C.1) — same
// swap-in-place/swap-back pattern already used by WorkerActivityDetailModal
// and by the (now-simplified) Closure Requests list modal for the same
// purpose. Zero correction logic is duplicated here — this file adds no
// session-editing code, only entry points into the existing one, plus a
// read-only session table built from data the existing action already
// returns.

function materialsBadgeTone(status: string): "green" | "amber" | "red" | "blue" | "gray" {
  if (status === "Fully Issued") return "green";
  if (status === "Partially Issued") return "amber";
  return "red";
}
function sessionStatusTone(status: string): "green" | "amber" | "red" | "blue" | "gray" {
  if (status === "Active") return "blue";
  if (status === "Paused") return "amber";
  if (status === "Completed") return "green";
  if (status === "Cancelled") return "red";
  return "gray";
}
// Worker time single closure approval: Kuwait time (was the browser's own
// time zone), date only when a manual entry's time was not entered.
function formatSessionTime(iso: string | null, timeKnown = true): string {
  if (!iso) return "—";
  return formatKuwaitMoment(iso, timeKnown);
}

// Plain source labels for the Manager — informative, not alarming.
function sourceLabel(s: SessionRow): "System Recorded" | "Manually Entered" | "Manually Corrected" | "Manager Adjustment" {
  if (s.duration_source === "manager_adjustment") return "Manager Adjustment";
  if (s.is_manual_entry) return "Manually Entered";
  return s.original_started_at ? "Manually Corrected" : "System Recorded";
}

// Hours by source for one worker — the same stored duration_minutes every
// total uses (non-cancelled periods), so they add up to the effective total.
function hoursBySource(sessions: SessionRow[]) {
  const live = sessions.filter((s) => s.status !== "Cancelled");
  const sum = (rows: SessionRow[]) => rows.reduce((t, s) => t + s.duration_minutes, 0);
  return {
    // By where the period came from (a Manager Adjustment of a timer period
    // counts as corrected), so the three always add up to the total.
    system: sum(live.filter((s) => !s.is_manual_entry && !s.original_started_at)),
    manual: sum(live.filter((s) => s.is_manual_entry)),
    corrected: sum(live.filter((s) => !s.is_manual_entry && s.original_started_at)),
    effective: sum(live),
    // Which kinds of periods exist (a 0-minute timer period still counts as "timer used").
    timerPeriods: live.filter((s) => !s.is_manual_entry).length,
    manualPeriods: live.filter((s) => s.is_manual_entry).length,
  };
}

function enteredReason(s: SessionRow): string | null {
  if (s.correction_reason) return enteredReasonText(s.correction_reason);
  // "Entered manually" with nothing after it: no reason was written.
  return s.notes ? enteredReasonText(s.notes.replace(/^Entered manually(?: \(no timer( used)?\))?:?\s*/, "")) : null;
}
function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

// Closure Review Work and Material Cost Unit 10G.72, Task 4/6 — one tile in
// the Job Card Cost Summary grid. `value` is only ever null when the whole
// summary block itself isn't rendered (canViewCosts false), so this never
// needs its own "hidden for your role" branch — it always receives a real
// number when actually mounted.
function CostTile({ label, value, emphasize }: { label: string; value: number | null; emphasize?: boolean }) {
  return (
    <div className={`rounded-md border p-2 text-center ${emphasize ? "border-[#ED1C24] bg-red-50" : "border-[#E5E7EB] bg-white"}`}>
      <p className={`font-black ${emphasize ? "text-lg text-[#ED1C24]" : "text-base text-[#111827]"}`}>{(value ?? 0).toFixed(3)} KWD</p>
      <p className="mt-0.5 text-[9px] font-bold uppercase tracking-wide text-[#6B7280]">{label}</p>
    </div>
  );
}

function SessionTable({
  sessions,
  canViewCosts,
  loading,
}: {
  sessions: SessionRow[] | null;
  canViewCosts: boolean;
  loading: boolean;
}) {
  // Closure Review Cleanup Unit 10G.25, Task 5: session rows bumped from
  // text-[11px]/text-[10px] to text-sm/text-xs with more padding/gap — same
  // data (time range, duration, pay, status, correction reason), just easier
  // to scan. Correct Session is still rendered under the exact same
  // `canCorrect` condition as before — not removed or re-gated.
  if (loading) return <p className="mt-2 text-sm text-[#9CA3AF]">Loading sessions…</p>;
  if (!sessions || sessions.length === 0) return <p className="mt-2 text-sm text-[#9CA3AF]">No sessions recorded.</p>;

  return (
    <div className="mt-2 space-y-1.5">
      {sessions.map((s) => {
        return (
          <div key={s.id} className="rounded-md border border-[#F3F4F6] bg-white px-3 py-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[#111827]">
                {formatSessionTime(s.started_at, s.start_time_known)} →{" "}
                {s.stopped_at ? formatSessionTime(s.stopped_at, s.end_time_known) : s.paused_at ? formatSessionTime(s.paused_at) : "—"}
              </span>
              <div className="flex items-center gap-1.5">
                <StatusBadge label={sourceLabel(s)} tone={sourceLabel(s) === "System Recorded" ? "gray" : "blue"} />
                {s.is_manual_entry && s.original_started_at ? <StatusBadge label="Changed" tone="blue" /> : null}
                <StatusBadge label={s.status} tone={sessionStatusTone(s.status)} />
              </div>
            </div>
            <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[#6B7280]">
              <span>
                {s.period_is_span ? "Hours worked" : "Duration"}: <strong className="text-[#111827]">{formatDuration(s.duration_minutes)}</strong>
                {/* Unit 10G.3, Task 3/6 (unchanged): session-level pay,
                    matching the task's own "Duration: 1m · Pay: 0.033 KWD"
                    example — same calculated_amount SessionHistoryModal
                    already shows. */}
                {canViewCosts ? (
                  <>
                    {" "}
                    · Pay: <strong className="text-[#111827]">{s.calculated_amount.toFixed(3)} KWD</strong>
                  </>
                ) : null}
              </span>
            </div>
            {s.is_manual_entry ? (
              <p className="mt-1 text-xs text-[#4B5563]">
                Entered by {s.entered_by_name ?? "—"} on {formatKuwaitDateTime(s.created_at)}
                {s.period_is_span ? " · Hours over the dates shown (not one continuous period)" : ""}
              </p>
            ) : null}
            {s.original_started_at ? (
              <p className="mt-1 text-xs text-[#4B5563]">
                {/* Manual entries: times are optional, so the first values show as dates and hours only. */}
                {s.is_manual_entry ? "First entered" : "First recorded"}: {formatSessionTime(s.original_started_at, !s.is_manual_entry)} →{" "}
                {formatSessionTime(s.original_ended_at, !s.is_manual_entry)} ({formatDuration(s.original_duration_minutes ?? 0)})
                {s.edited_by_name ? ` · Changed by ${s.edited_by_name}` : ""}
              </p>
            ) : null}
            {enteredReason(s) ? <p className="mt-1 text-xs text-[#374151]">Reason: {enteredReason(s)}</p> : null}
            {s.possible_conflicts.length ? (
              <p className="mt-1 text-xs text-[#1D4ED8]">
                {OVERLAP_WARNING} (Job Card {[...new Set(s.possible_conflicts)].join(", ")})
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function WorkerReviewCard({
  worker,
  canViewCosts,
  sessions,
  sessionsLoading,
  onEditHours,
  jobCardNumber,
  onReviewChanged,
}: {
  worker: ClosureReviewWorker;
  canViewCosts: boolean;
  sessions: SessionRow[] | null;
  sessionsLoading: boolean;
  // Manager Working Hours: set this worker's hours here, without returning the closure.
  onEditHours: () => void;
  jobCardNumber: string | null;
  // After Mark Reviewed / Edit Hours inside Review Hours: reload the review.
  onReviewChanged: () => void;
}) {
  // Supervisor's Involvement: Supervision Only = name and label, no time or
  // labour cost (no Add Hours — the server refuses it); "Worked — time not
  // recorded yet" stays a normal card with the label, so the two differ.
  const involvementLabel = supervisorInvolvementLabel({ worker_role: worker.role, supervisor_involvement: worker.supervisorInvolvement, total_minutes: worker.totalMinutes });
  if (involvementLabel === SUPERVISION_ONLY_LABEL && worker.sessionsCount === 0) {
    return (
      <div className="rounded-md border border-[#E5E7EB] bg-white p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-base font-bold text-[#111827] sm:text-lg">
            {worker.name} <span className="font-normal text-[#4B5563]">— {worker.role}</span>
          </p>
          <StatusBadge label={SUPERVISION_ONLY_LABEL} tone="gray" />
        </div>
        <p className="mt-1 text-sm text-[#4B5563]">Supervised the team. No working hours and no labour cost are recorded for this Supervisor.</p>
      </div>
    );
  }
  return (
    <div className="rounded-md border border-[#E5E7EB] bg-white p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Closure Review Cleanup Unit 10G.25, Task 3: worker name bumped to
            text-base/text-lg bold (was text-sm) — this and the readability
            changes below are the main fix this unit asks for; nothing in
            this card's DATA changed, only its type scale/spacing. */}
        <p className="text-base font-bold text-[#111827] sm:text-lg">
          {worker.name} <span className="font-normal text-[#4B5563]">— {worker.role}</span>
          {worker.skillCategory ? <span className="ml-1 text-sm font-normal text-[#9CA3AF]">({worker.skillCategory})</span> : null}
        </p>
        {/* Unit 10G.53, Task 9/11: same simple 4-state label as everywhere
            else — by the time a Job Card reaches this review, every worker
            here should already read "Finished" (closure is now gated on
            it), not the raw, now-inconsistent session status "Completed". */}
        <div className="flex flex-wrap items-center gap-2">
          {involvementLabel ? <StatusBadge label={involvementLabel} tone="amber" /> : null}
          <StatusBadge
            label={deriveSimpleWorkerState(worker.assignmentStatus, worker.status)}
            tone={simpleWorkerStateTone(deriveSimpleWorkerState(worker.assignmentStatus, worker.status))}
          />
          <button type="button" onClick={onEditHours} className={timeEditButton}>
            {worker.sessionsCount > 0 ? <Pencil className={timeIcon} aria-hidden /> : <Plus className={timeIcon} aria-hidden />}
            {worker.sessionsCount > 0 ? "Edit Hours" : "Add Hours"}
          </button>
        </div>
      </div>
      <HoursReviewNotice
        badge={worker.hoursReview ?? undefined}
        canReview
        canEditHours
        workerAssignmentId={worker.workerAssignmentId}
        workerName={worker.name}
        jobCardNumber={jobCardNumber}
        onChanged={onReviewChanged}
      />
      {/* Unit 10G.21, Task 6 (data/logic unchanged this unit — Task 4 of
          10G.25 keeps this exact block): Estimated/Actual/Variance/Status —
          always shown (hours only, unconditional on canViewCosts). A worker
          with no estimate shows "Estimated: Not recorded" plus a gray "No
          Estimate" badge (via computeHoursVariance's own no_estimate
          status) rather than nothing at all. Text bumped from text-xs to
          text-sm/text-base (Task 3) — still the main place a Manager
          compares planned vs actual per worker. */}
      {(() => {
        const variance = computeHoursVariance(worker.estimatedHours, worker.hours);
        return (
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-[#4B5563] sm:text-base">
            <span>Estimated Hours: <strong className="text-[#111827]">{worker.estimatedHours !== null ? `${worker.estimatedHours} h` : "Not recorded"}</strong></span>
            <span>Actual: <strong className="text-[#111827]">{worker.hours.toFixed(2)} h</strong></span>
            {variance.varianceHours !== null && (
              <span>Variance: <strong className="text-[#111827]">{variance.varianceHours >= 0 ? "+" : ""}{variance.varianceHours} h</strong></span>
            )}
            <StatusBadge label={variance.label} tone={hoursVarianceTone(variance.status)} />
          </div>
        );
      })()}
      {/* Unit 10G.3, Task 2/6 (data/logic unchanged this unit): Rate -> Total
          Pay -> Sessions. Rate/Total Pay both from worker.hourlyRate/
          worker.totalPay, which getClosureReviewDetailAction already
          resolves from the frozen hourly_rate_snapshot on this Job Card's
          assignment/sessions — never today's Worker Profile rate — and both
          are null (not just hidden) whenever canViewCosts is false. Text
          bumped from text-xs to text-sm (Task 3). */}
      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm text-[#4B5563] sm:grid-cols-3">
        {/* Worker Salary Breakdown and Manager Labor Cost View Unit 10G.41B,
            Task 9: this whole modal is already Manager/Super-Admin-only
            (getClosureReviewDetailAction asserts isManagerRole before
            returning anything — Data Entry can never open it), so "Rate not
            set" only needs to be gated by canViewCosts, same as the numbers
            around it. */}
        {canViewCosts && worker.hourlyRate !== null ? (
          worker.hourlyRate > 0 ? (
            <span>Hourly Rate: <strong className="text-[#111827]">{worker.hourlyRate.toFixed(3)} KWD/hr</strong></span>
          ) : (
            <span className="font-semibold text-amber-700">Rate not set</span>
          )
        ) : null}
        {/* Job Card Level Indirect Cost Correction Unit 10G.72B, Task 3 —
            only Direct Labor Cost remains here; Indirect Cost/Total Worker
            Cost are removed — Indirect Cost is no longer worker-level at
            all (it is a single Job-Card-wide figure shown once in the
            Final Job Card Cost summary near the end of this modal). */}
        {canViewCosts && worker.directLaborCost !== null ? (
          <span>Direct Labor Cost: <strong className="text-[#111827]">{worker.directLaborCost.toFixed(3)} KWD</strong></span>
        ) : null}
        <span>Sessions: <strong className="text-[#111827]">{worker.sessionsCount}</strong></span>
      </div>
      {/* Task 4 — session-level breakdown, inline under the worker (not
          behind a further click) — read-only display built from data
          already fetched; correction itself always goes through
          SessionHistoryModal, never re-implemented here. */}
      {sessions && sessions.length ? (
        (() => {
          const h = hoursBySource(sessions);
          return (
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-2.5 text-sm sm:grid-cols-4" aria-label={`Worker time for ${worker.name}`}>
              <div>
                <dt className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">System Recorded</dt>
                <dd className="font-bold text-[#111827]">{formatDurationMinutes(h.system)}</dd>
              </div>
              <div>
                <dt className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Manually Entered</dt>
                <dd className="font-bold text-[#111827]">{formatDurationMinutes(h.manual)}</dd>
              </div>
              <div>
                <dt className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Manually Corrected</dt>
                <dd className="font-bold text-[#111827]">{formatDurationMinutes(h.corrected)}</dd>
              </div>
              <div>
                <dt className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Effective Total</dt>
                <dd className="font-black text-[#111827]">{formatDurationMinutes(h.effective)}</dd>
              </div>
              <div className="col-span-2 sm:col-span-4">
                <dt className="sr-only">Recording method</dt>
                <dd className="text-xs text-[#4B5563]">
                  Recording method:{" "}
                  <strong className="text-[#111827]">
                    {h.manualPeriods > 0 && h.timerPeriods > 0
                      ? "Timer and manual entry"
                      : h.manualPeriods > 0
                        ? "Manual entry"
                        : h.corrected > 0
                          ? "Timer (with corrections)"
                          : "Timer"}
                  </strong>
                </dd>
              </div>
            </dl>
          );
        })()
      ) : null}
      <SessionTable
        sessions={sessions}
        canViewCosts={canViewCosts}
        loading={sessionsLoading}
      />
    </div>
  );
}

export function ClosureReviewModal({
  workOrderId,
  onClose,
  onApproved,
  onLoaded,
  loadErrorMessage,
}: {
  workOrderId: string;
  onClose: () => void;
  onApproved: () => void;
  // Critical Workflow Popup Review Modal Unit 10G.7, Task 6: called exactly
  // once, the first time detail load SUCCEEDS — the critical popup uses this
  // to mark its source notification read only once the review has actually
  // opened, never on click alone and never if the load fails. Reused,
  // pre-existing callers of this modal (the Closure Requests dashboard
  // section) simply don't pass it, so their behavior is unchanged.
  onLoaded?: () => void;
  // Optional override for the load-failure text (Daily Activity's Review
  // Closure & Approve entry point passes its own wording) — every other
  // caller omits it and keeps the default below.
  loadErrorMessage?: string;
}) {
  const router = useRouter();
  const [detail, setDetail] = useState<ClosureReviewDetail | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [sessionsByWorker, setSessionsByWorker] = useState<Map<string, SessionRow[]>>(new Map());
  const [hoursFor, setHoursFor] = useState<{ workerAssignmentId: string; workerName: string } | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  // Closure Review Cleanup and Attachment Preview Unit 10G.25, Task 7: which
  // attachment's preview modal is open, if any — stacks above this popup
  // (see AttachmentPreviewModal's own z-[60]/z-[70]) rather than swapping it
  // out, unlike sessionsFor above which replaces this popup's body entirely.
  const [previewAttachment, setPreviewAttachment] = useState<ClosureReviewAttachment | null>(null);

  const [managerNote, setManagerNote] = useState("");
  const [reviewedHours, setReviewedHours] = useState(false);
  const [reviewedAttachments, setReviewedAttachments] = useState(false);
  const [isApproving, setIsApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  // Return for Correction — the other decision; the reason is required.
  const [returnMode, setReturnMode] = useState(false);
  const [returnReason, setReturnReason] = useState("");
  const [isReturning, setIsReturning] = useState(false);
  // Material prices on screen (the table reports them): Approve sends the
  // changes and the server saves every shown price with the closure.
  const [materialDraft, setMaterialDraft] = useState<MaterialPriceDraft | null>(null);
  const [materialNotice, setMaterialNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const hasCalledOnLoaded = useRef(false);

  useEffect(() => {
    let cancelled = false;
    // Deliberately not resetting detail/loadError to null/false here first
    // (same pattern SessionHistoryModal's own reload already uses) — on a
    // reloadToken bump after a correction, the previous detail stays on
    // screen until the fresh fetch resolves, instead of flashing "Loading…"
    // mid-review.
    getClosureReviewDetailAction(workOrderId)
      .then((result) => {
        if (cancelled) return;
        if (!result) {
          setLoadError(true);
          return;
        }
        setDetail(result);
        if (!hasCalledOnLoaded.current) {
          hasCalledOnLoaded.current = true;
          onLoaded?.();
        }
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
    // onLoaded intentionally excluded — it's a one-shot callback (guarded by
    // hasCalledOnLoaded itself), not a value this effect should re-run for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workOrderId, reloadToken]);

  useEffect(() => {
    if (!detail || detail.workers.length === 0) return;
    let cancelled = false;
    Promise.all(detail.workers.map((w) => getSessionsForAssignmentAction(w.workerAssignmentId).then((rows) => [w.workerAssignmentId, rows] as const))).then((entries) => {
      if (cancelled) return;
      setSessionsByWorker(new Map(entries));
    });
    return () => {
      cancelled = true;
    };
    // detail is replaced wholesale on every reload, and workers is derived
    // from it — depending on detail itself (not detail.workers, a new array
    // identity every time) is intentional so this refetches after a
    // correction too.
  }, [detail]);
  // Derived, not stored — avoids a synchronous setState-in-effect (matches
  // this repo's react-hooks/set-state-in-effect lint rule) and is more
  // correct anyway: "loading" is simply "we have workers we haven't heard
  // back about yet."
  const sessionsLoading = detail ? detail.workers.some((w) => !sessionsByWorker.has(w.workerAssignmentId)) : false;

  function refetch() {
    setReloadToken((n) => n + 1);
    router.refresh(); // keeps the Closure Requests list's own summary figures in sync too
  }

  async function handleApprove() {
    if (!detail) return;
    setApproveError(null);
    setIsApproving(true);
    try {
      const form = new FormData();
      form.set("work_order_id", detail.id);
      form.set("comments", managerNote.trim());
      form.set("time_fingerprint", detail.timeFingerprint);
      if (materialDraft) {
        if (materialDraft.invalid) {
          setApproveError("Check the highlighted unit costs: use numbers like 2.500 (up to 3 decimals).");
          return;
        }
        if (materialDraft.needsReason && (materialDraft.reason ?? "").length < 3) {
          setApproveError("Please write why a saved price is being changed (under the material table).");
          return;
        }
        form.set("material_prices", JSON.stringify({ edits: materialDraft.edits, reason: materialDraft.reason }));
      }
      const result = await approveJobCardClosureModalAction(null, form);
      if (!result?.ok) {
        setApproveError(result?.error ?? "Failed to approve closure.");
        // Hours changed since this review was opened: show the latest now.
        // Price right switched off meanwhile: the review becomes read-only.
        if (result?.error === PRICE_PERMISSION_CHANGED_MESSAGE || /have changed since you opened|changed since you opened it/i.test(result?.error ?? "")) refetch();
        return;
      }
      dispatchActionToast({ tone: "success", title: "Job Card Closed", description: `${detail.workOrderNumber ?? "Job Card"} has been closed.` });
      onApproved();
    } finally {
      setIsApproving(false);
    }
  }

  async function handleReturn() {
    if (!detail) return;
    setApproveError(null);
    if (returnReason.trim().length < 5) {
      setApproveError("Please write what needs to be corrected (at least 5 letters).");
      return;
    }
    setIsReturning(true);
    try {
      const form = new FormData();
      form.set("work_order_id", detail.id);
      form.set("reason", returnReason.trim());
      const result = await returnJobCardClosureModalAction(null, form);
      if (!result?.ok) {
        setApproveError(result?.error ?? "Failed to return the closure request.");
        return;
      }
      dispatchActionToast({
        tone: "success",
        title: "Returned for correction",
        description: `${detail.workOrderNumber ?? "Job Card"} is active again. Data Entry has been told what to correct.`,
      });
      onApproved();
    } finally {
      setIsReturning(false);
    }
  }

  if (loadError) {
    return (
      <LargeFormModal title="Closure Review" onClose={onClose}>
        <p className="text-sm text-[#6B7280]">{loadErrorMessage ?? "Could not load this Job Card. It may no longer be visible to you."}</p>
      </LargeFormModal>
    );
  }
  if (!detail) {
    return (
      <LargeFormModal title="Closure Review" onClose={onClose}>
        <p className="text-sm text-[#6B7280]">Loading…</p>
      </LargeFormModal>
    );
  }

  // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 9: "All
  // workers finished" instead of "No active worker session" — by
  // construction every worker here should already be Finished (closure
  // requires it), but this keeps the wording consistent with every other
  // closure surface rather than a stale, narrower check.
  const allWorkersFinished = checkWorkersReadyForClosure(
    detail.workers.filter((w) => !isOverseeingSupervisor({ worker_role: w.role, assignment_status: w.assignmentStatus, status: w.status, total_minutes: w.totalMinutes, supervisor_involvement: w.supervisorInvolvement })).map((w) => ({
      workerAssignmentId: w.workerAssignmentId,
      workerName: w.name,
      assignmentStatus: w.assignmentStatus,
      sessionStatus: w.status,
    }))
  ).ready;
  // Task 8 — guidance-only checklist: materials/workers-finished mirror the
  // real backend guards read-only; the last two are the Manager's own
  // acknowledgement, never sent to the backend or used to block the button.
  // An empty worker / material list only counts once confirmed Not Required
  // (closure-readiness.ts checkClosureRequirements). A request sent before
  // this rule may show unticked — guidance only, approval is unchanged.
  const { requirements } = detail;
  const checklist = [
    requirements.materials === "not_required"
      ? { label: "No materials required (confirmed)", ok: true }
      : { label: "Materials completed", ok: requirements.materials === "present" && (detail.materials.length === 0 || detail.materialsFullyIssued) },
    requirements.workers === "not_required"
      ? { label: "No workers required (confirmed)", ok: true }
      : { label: "All workers finished", ok: requirements.workers === "present" && allWorkersFinished },
    { label: "Worker hours reviewed", ok: reviewedHours, manual: true },
    { label: "Attachments reviewed", ok: reviewedAttachments, manual: true },
  ];

  return (
    <>
      <LargeFormModal title="Closure Review" subtitle="Review work, materials, attachments, and labor before approving." onClose={onClose} size="review">
      <div className="space-y-4">
        {/* Task 2 — Job Card summary */}
        <div className="rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-black text-[#111827]">{detail.workOrderNumber ?? "Job Card"}</p>
            <StatusBadge label="Closure Requested" tone="amber" />
          </div>
          <p className="mt-1 text-xs text-[#4B5563]">{detail.assetLabel ?? "No asset linked"}</p>
          <p className="mt-0.5 text-xs text-[#374151]">{detail.issue}</p>
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-[#6B7280] sm:grid-cols-3">
            <span>Entered into System: <strong className="text-[#111827]">{detail.createdAtLabel}</strong></span>
            <span>Closure requested: <strong className="text-[#111827]">{detail.closureRequestedAtLabel ?? "—"}</strong></span>
            <span>Closure requested after entry: <strong className="text-[#111827]">{detail.daysTakenLabel ?? "—"}</strong></span>
            <span>Requested by: <strong className="text-[#111827]">{detail.requestedByName ?? "Unknown"}</strong></span>
          </div>
        </div>

        {detail.resubmission ? <ClosureResubmissionPanel resubmission={detail.resubmission} /> : null}

        <JobCardTimeDetails timing={detail.timing} />
        <WorkerHoursSummary estimatedHours={detail.estimatedHours} actualHours={detail.totalHours} />

        {/* Task 3/4 — worker summary + per-worker session breakdown */}
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Workers</p>
            <p className="text-[11px] text-[#6B7280]">
              Total workers: <strong className="text-[#111827]">{detail.workersCount}</strong>
            </p>
          </div>
          {/* Manual Worker Time Entry — source of the hours before closing. */}
          <p className="mt-1 text-[11px] text-[#4B5563]">
            Timer recorded: <strong className="text-[#111827]">{formatDurationMinutes(detail.timeSources.automaticMinutes)}</strong>
            {" (incl. corrected) · "}Manually entered: <strong className="text-[#111827]">{formatDurationMinutes(detail.timeSources.manualMinutes)}</strong>
            {detail.timeSources.correctedPeriods ? <> · Changed periods: <strong className="text-[#111827]">{detail.timeSources.correctedPeriods}</strong></> : null}
            {detail.timeSources.pending ? (
              <span className="ml-1 font-bold text-amber-700">
                · {detail.timeSources.pending} older {detail.timeSources.pending === 1 ? "entry" : "entries"} waiting for your decision in the Job Card — approve or reject before closing
              </span>
            ) : null}
          </p>
          {/* Worker Hours Manager Review: Data Entry changes not yet reviewed (information — closing is not blocked by it). */}
          {detail.timeSources.hoursReviewPending ? (
            <p className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-[#78350F]">
              <NeedsReviewBadge count={detail.timeSources.hoursReviewPending} />
              <span>Hours entered or changed by Maintenance Data Entry are not reviewed yet. Use Review Hours on the worker below.</span>
            </p>
          ) : null}
          {detail.workers.length === 0 ? (
            detail.requirements.workersConfirmation ? (
              <div className="mt-1.5">
                <NotRequiredNote label="No Workers Required" confirmation={detail.requirements.workersConfirmation} />
              </div>
            ) : (
              <p className="mt-1 text-xs font-semibold text-amber-700">No workers recorded, and No Workers Required was not confirmed.</p>
            )
          ) : (
            <div className="mt-1.5 space-y-1.5">
              {byTeamRole(detail.workers, (x) => x.role).map((w) => (
                <WorkerReviewCard
                  key={w.workerAssignmentId}
                  worker={w}
                  canViewCosts={detail.canViewCosts}
                  sessions={sessionsByWorker.get(w.workerAssignmentId) ?? null}
                  sessionsLoading={sessionsLoading}
                  onEditHours={() => setHoursFor({ workerAssignmentId: w.workerAssignmentId, workerName: w.name })}
                  jobCardNumber={detail.workOrderNumber ?? null}
                  onReviewChanged={refetch}
                />
              ))}
            </div>
          )}
          {/* Unit 10G.21, Task 7, extended by Closure Review Work and
              Material Cost Unit 10G.72, Task 3, repositioned/footed by
              Closure Review Cost Placement Polish Unit 10G.72A, Task 1/2:
              compact worker cost table — Worker/Estimated Hours/Actual
              Hours/Direct Labor Cost/Indirect Cost/Total Worker Cost/Status
              — alongside (not instead of) each worker's own card above.
              Unit 10G.72A widens this from "only when >1 worker" to always
              shown whenever at least one worker exists, so its own totals
              footer (Task 2's own explicit requirement) is always the place
              a Manager sees the worker cost totals, not just a duplicate of
              a single worker's own card. */}
          {detail.workers.length > 0 && (
            // Same bordered style as the Materials table below (cell borders
            // #D1D5DB, light grey header and total row). Display only: times
            // are the stored minutes shown as "1 h 30 min", amounts unchanged.
            <div className="mt-2 overflow-x-auto" data-testid="closure-worker-table">
              <table className="w-full min-w-[640px] border-collapse text-left [&_td]:[overflow-wrap:break-word] [&_th]:[overflow-wrap:break-word]">
                <thead>
                  <tr>
                    <th className="min-w-[12rem] border border-[#D1D5DB] bg-[#F3F4F6] px-3 py-2.5 text-[13px] font-semibold text-[#374151]">Worker</th>
                    <th className="border border-[#D1D5DB] bg-[#F3F4F6] px-3 py-2.5 text-right text-[13px] font-semibold text-[#374151]">Estimated Hours</th>
                    <th className="border border-[#D1D5DB] bg-[#F3F4F6] px-3 py-2.5 text-right text-[13px] font-semibold text-[#374151]">Actual Hours</th>
                    {detail.canViewCosts ? <th className="border border-[#D1D5DB] bg-[#F3F4F6] px-3 py-2.5 text-right text-[13px] font-semibold text-[#374151]">Direct Labor Cost</th> : null}
                    <th className="border border-[#D1D5DB] bg-[#F3F4F6] px-3 py-2.5 text-[13px] font-semibold text-[#374151]">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {byTeamRole(detail.workers, (x) => x.role).map((w) => {
                    const variance = computeHoursVariance(w.estimatedHours, w.hours);
                    const label = supervisorInvolvementLabel({ worker_role: w.role, supervisor_involvement: w.supervisorInvolvement, total_minutes: w.totalMinutes });
                    if (label === SUPERVISION_ONLY_LABEL && w.sessionsCount === 0) {
                      return (
                        <tr key={w.workerAssignmentId}>
                          <td className="border border-[#D1D5DB] px-3 py-2.5 align-top">
                            <p className="text-[15px] font-semibold text-[#111827]">{w.name}</p>
                            <p className="text-[13px] text-[#4B5563]">{w.role}</p>
                          </td>
                          <td className="border border-[#D1D5DB] px-3 py-2.5 text-right align-top text-[15px] text-[#374151]">—</td>
                          <td className="border border-[#D1D5DB] px-3 py-2.5 text-right align-top text-[15px] text-[#374151]">—</td>
                          {detail.canViewCosts ? <td className="border border-[#D1D5DB] px-3 py-2.5 text-right align-top text-[15px] text-[#374151]">—</td> : null}
                          <td className="border border-[#D1D5DB] px-3 py-2.5 align-top [&>span]:whitespace-nowrap [&>span]:text-[13px]"><StatusBadge label={SUPERVISION_ONLY_LABEL} tone="gray" /></td>
                        </tr>
                      );
                    }
                    return (
                      <tr key={w.workerAssignmentId}>
                        <td className="border border-[#D1D5DB] px-3 py-2.5 align-top">
                          <p className="text-[15px] font-semibold text-[#111827]">{w.name}</p>
                          <p className="text-[13px] text-[#4B5563]">{w.role}</p>
                          {label ? <p className="text-[13px] font-semibold text-amber-700">{label}</p> : null}
                        </td>
                        <td className="border border-[#D1D5DB] px-3 py-2.5 text-right align-top text-[15px] whitespace-nowrap tabular-nums text-[#374151]">{w.estimatedHours !== null ? formatDecimalHours(w.estimatedHours) : "—"}</td>
                        <td className="border border-[#D1D5DB] px-3 py-2.5 text-right align-top text-[15px] font-semibold whitespace-nowrap tabular-nums text-[#111827]">{formatDurationMinutes(w.minutes)}</td>
                        {detail.canViewCosts ? (
                          <td className="border border-[#D1D5DB] px-3 py-2.5 text-right align-top text-[15px] whitespace-nowrap tabular-nums text-[#111827]">{w.directLaborCost !== null ? `${w.directLaborCost.toFixed(3)} KWD` : "—"}</td>
                        ) : null}
                        <td className="border border-[#D1D5DB] px-3 py-2.5 align-top [&>span]:whitespace-nowrap [&>span]:text-[13px]">
                          <StatusBadge label={variance.label} tone={hoursVarianceTone(variance.status)} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                {/* Job Card Level Indirect Cost Correction Unit 10G.72B,
                    Task 3 — the worker table's own totals footer now shows
                    only Total Actual Hours / Total Direct Labor Cost (no
                    Indirect Cost, no Total Worker Cost — Indirect Cost is
                    Job-Card-wide, shown once in the Final Job Card Cost
                    summary below, never per worker or summed here). The
                    entire row stays gated on canViewCosts, same reasoning as
                    before (its own labels are cost-summary wording). */}
                {/* Total row: each total under its own column. Estimated = the
                    Job Card's computed estimate (detail.estimatedHours, the
                    shared rule) — "—" when none, never invented. */}
                <tfoot>
                  <tr className="bg-[#F3F4F6]" data-testid="closure-worker-total">
                    <td className="border border-[#D1D5DB] px-3 py-3 text-base font-bold text-[#111827]">{detail.canViewCosts ? "Total Direct Labor Cost" : "Total"}</td>
                    <td className="border border-[#D1D5DB] px-3 py-3 text-right text-[17px] font-bold whitespace-nowrap tabular-nums text-[#111827]">{detail.estimatedHours !== null ? formatDecimalHours(detail.estimatedHours) : "—"}</td>
                    <td className="border border-[#D1D5DB] px-3 py-3 text-right text-[18px] font-bold whitespace-nowrap tabular-nums text-[#111827]">{formatDurationMinutes(detail.totalMinutes)}</td>
                    {detail.canViewCosts ? (
                      <td className="border border-[#D1D5DB] px-3 py-3 text-right text-[18px] font-bold whitespace-nowrap tabular-nums text-[#111827]">{detail.directLaborCostTotal !== null ? `${detail.directLaborCostTotal.toFixed(3)} KWD` : "—"}</td>
                    ) : null}
                    <td className="border border-[#D1D5DB] px-3 py-3" />
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </div>

        {/* Task 5 — materials review */}
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Materials</p>
            {detail.materials.length > 0 ? (
              detail.materialsFullyIssued ? (
                <StatusBadge label="Materials Completed" tone="green" />
              ) : (
                <StatusBadge label="Materials not fully issued" tone="red" />
              )
            ) : null}
          </div>
          {detail.requirements.materialsConfirmation ? (
            <div className="mt-1.5">
              <NotRequiredNote label="No Materials Required" confirmation={detail.requirements.materialsConfirmation} />
            </div>
          ) : null}
          {detail.canViewCosts && (detail.materials.length > 0 || detail.manualMaterials.length > 0) ? (
            // Job Card material pricing: per-issue actual costs, manual
            // materials / outside services, estimates shown apart, and the
            // Manager's Save Material Prices (closure-material-costs.tsx).
            // Mounted again on every reload (new fingerprint) so it always
            // starts from the saved prices.
            <ClosureMaterialCosts
              key={`${detail.timeFingerprint}:${detail.canEditMaterialCosts}`}
              detail={detail}
              notice={materialNotice}
              onChange={setMaterialDraft}
              onSaved={(notice) => {
                setMaterialNotice(notice);
                setApproveError(null);
                refetch();
              }}
            />
          ) : detail.materials.length === 0 && detail.manualLines.length === 0 ? (
            detail.requirements.materials === "missing" ? (
              <p className="mt-1 text-xs font-semibold text-amber-700">No materials recorded, and No Materials Required was not confirmed.</p>
            ) : detail.requirements.materials === "present" ? (
              <p className="mt-1 text-xs text-[#9CA3AF]">No required materials on this Job Card.</p>
            ) : null
          ) : (
            // Task 7 — non-cost users keep the existing status/quantity-only
            // view, unchanged.
            <ul className="mt-1 space-y-1">
              {detail.materials.map((m, i) => (
                <li key={i} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-[#111827]">{m.description}</span>
                  <span className="flex items-center gap-1.5 text-[#6B7280]">
                    Req {m.requiredQty} · Issued {m.issuedQty} · Remaining {m.remainingQty} {m.unit}
                    <StatusBadge label={m.status} tone={materialsBadgeTone(m.status)} />
                  </span>
                </li>
              ))}
              {detail.manualLines.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-[#111827]">{m.description}</span>
                  <span className="text-[#6B7280]">{m.quantity} {m.unit} · {m.unit === "JOB" || m.unit === "SERVICE" ? "Outside service" : "Manual material"}, not from stock</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Closure Review Cost Placement Polish Unit 10G.72A, Task 1/5/6,
            corrected by Job Card Level Indirect Cost Correction Unit
            10G.72B, Task 4 — the FINAL Job Card cost summary, positioned
            after Workers and Materials, before Attachments/Closure Note/
            Review Checklist. Four tiles per Unit 10G.72B's own corrected
            formula: Direct Labor Cost, Material Cost, Indirect Cost (the
            ONE global, Job-Card-wide setting — not summed from workers),
            Grand Total Job Cost = the three added together. Same
            already-computed directLaborCostTotal/materialCostTotal/
            jobCardIndirectCost/grandTotalJobCost figures — no new
            calculation here. */}
        {detail.canViewCosts && detail.grandTotalJobCost !== null ? (
          <div className="rounded-md border border-[#ED1C24]/30 bg-[#F9FAFB] p-3">
            <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Final Job Card Cost</p>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <CostTile label="Direct Labor Cost" value={detail.directLaborCostTotal} />
              {/* Follows the prices in the material table as they are typed. */}
              <CostTile label="Material Cost" value={materialDraft ? materialDraft.materialTotal : detail.materialCostTotal} />
              <CostTile label="Indirect Cost" value={detail.jobCardIndirectCost} />
              <CostTile
                label="Grand Total Job Cost"
                value={
                  materialDraft
                    ? Math.round(((detail.directLaborCostTotal ?? 0) + materialDraft.materialTotal + (detail.jobCardIndirectCost ?? 0)) * 1000) / 1000
                    : detail.grandTotalJobCost
                }
                emphasize
              />
            </div>
          </div>
        ) : null}

        {/* Closure Review Cleanup Unit 10G.25, Task 6/7/8: attachments now
            sit inside one highlighted card (was a plain text list) so the
            section reads as its own distinct block; each row keeps every
            audit field the plain list already showed (type, file name,
            uploaded by, uploaded date/time — Task 8), just laid out more
            clearly. "Open" (a plain link that navigated away) is now
            "Preview" (Task 7), which opens AttachmentPreviewModal in place
            instead — the file itself is still never fetched until that
            click. */}
        <div>
          <p className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Attachments</p>
          <div className="mt-1.5 rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3">
            {detail.attachments.length === 0 ? (
              <p className="text-sm text-[#9CA3AF]">No attachments uploaded.</p>
            ) : (
              <ul className="space-y-2">
                {detail.attachments.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#E5E7EB] bg-white px-3 py-2.5">
                    <div className="flex min-w-0 items-start gap-2">
                      <FileText className="mt-0.5 h-4 w-4 shrink-0 text-[#9CA3AF]" aria-hidden="true" />
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-[#111827]">{a.type}</p>
                        <p className="truncate text-sm text-[#4B5563]">{a.fileName}</p>
                        <p className="mt-0.5 text-xs text-[#9CA3AF]">
                          Uploaded by {a.uploadedByName ?? "Unknown"} · {a.uploadedAtLabel}
                        </p>
                      </div>
                    </div>
                    {a.viewUrl ? (
                      <button
                        type="button"
                        onClick={() => setPreviewAttachment(a)}
                        className="inline-flex min-h-8 shrink-0 items-center rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-bold text-[#2563EB] transition hover:bg-blue-50"
                      >
                        Preview
                      </button>
                    ) : (
                      <span className="shrink-0 text-xs text-[#9CA3AF]">Access restricted</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Task 7 — closure note. Unit 10G.25, Task 9: text bumped from
            text-xs to text-sm/leading-relaxed for readability — position
            (below Attachments, near the end) and content unchanged. */}
        <div>
          <p className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Closure Note</p>
          <p className="mt-1.5 text-sm leading-relaxed text-[#374151]">{detail.note ? detail.note : "No remarks added."}</p>
        </div>

        {/* Task 8 — review checklist + Approve Closure */}
        <div className="rounded-md border border-green-200 bg-green-50 p-3">
          <p className="text-sm font-bold text-[#111827]">Review checklist</p>
          <ul className="mt-1.5 space-y-1">
            {checklist.map((item) => (
              <li key={item.label} className="flex items-center gap-2 text-xs">
                {item.manual ? (
                  <button type="button" onClick={() => (item.label === "Worker hours reviewed" ? setReviewedHours((v) => !v) : setReviewedAttachments((v) => !v))} className="flex items-center gap-2">
                    {item.ok ? <CheckCircle2 className="h-4 w-4 shrink-0 text-[#16A34A]" aria-hidden="true" /> : <XCircle className="h-4 w-4 shrink-0 text-[#9CA3AF]" aria-hidden="true" />}
                    <span className={item.ok ? "text-[#111827]" : "text-[#6B7280]"}>{item.label} (click to confirm)</span>
                  </button>
                ) : (
                  <>
                    {item.ok ? <CheckCircle2 className="h-4 w-4 shrink-0 text-[#16A34A]" aria-hidden="true" /> : <XCircle className="h-4 w-4 shrink-0 text-[#9CA3AF]" aria-hidden="true" />}
                    <span className={item.ok ? "text-[#111827]" : "text-[#6B7280]"}>{item.label}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-[#6B7280]">
            Materials/session status mirror the real closure guards; the last two are your own confirmation and do not block approval.
          </p>

          <label className="mt-3 block text-xs font-bold text-[#4B5563]">Manager approval note (optional)</label>
          <textarea
            value={managerNote}
            onChange={(e) => setManagerNote(e.target.value)}
            placeholder="Approval notes (optional)"
            rows={2}
            disabled={isApproving}
            className="mt-1 w-full resize-none rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-[#16A34A] disabled:bg-gray-50"
          />
          {approveError ? (
            <div className="mt-2 flex items-start gap-1.5 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{approveError}</span>
            </div>
          ) : null}
          {returnMode ? (
            <div className="mt-3 rounded-md border border-amber-200 bg-white p-2.5">
              <label htmlFor="closure-return-reason" className="block text-xs font-bold text-[#4B5563]">
                What needs to be corrected? <span className="text-[#ED1C24]">*</span>
              </label>
              <textarea
                id="closure-return-reason"
                value={returnReason}
                onChange={(e) => setReturnReason(e.target.value)}
                placeholder="Example: Worker 2's manual hours on 26 Oct look too high — please check and correct them."
                rows={2}
                maxLength={1000}
                disabled={isReturning}
                className="mt-1 w-full resize-none rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-amber-500 disabled:bg-gray-50"
              />
              <p className="mt-1 text-[11px] text-[#6B7280]">
                The Job Card becomes active again so Data Entry can correct it and request closure again. Nothing recorded is deleted.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" onClick={handleReturn} disabled={isReturning} className={returnConfirmButton}>
                  {isReturning ? (
                    <Loader2 className={`${timeIcon} animate-spin motion-reduce:animate-none`} aria-hidden="true" />
                  ) : (
                    <RotateCcw className={timeIcon} aria-hidden="true" />
                  )}
                  {isReturning ? "Returning…" : "Confirm Return for Correction"}
                </button>
                <button type="button" onClick={() => setReturnMode(false)} disabled={isReturning} className={timeDismissButton}>
                  Back
                </button>
              </div>
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" onClick={handleApprove} disabled={isApproving || isReturning} className={timeSaveButton}>
              {isApproving ? (
                <Loader2 className={`${timeIcon} animate-spin motion-reduce:animate-none`} aria-hidden="true" />
              ) : (
                <Check className={timeIcon} aria-hidden="true" />
              )}
              {isApproving ? "Approving…" : "Approve Closure"}
            </button>
            {!returnMode ? (
              <button type="button" onClick={() => setReturnMode(true)} disabled={isApproving} className={returnButton}>
                <RotateCcw className={timeIcon} aria-hidden="true" />
                Return for Correction
              </button>
            ) : null}
            <Link href={detail.detailHref} className={timeDismissButton}>
              Open Full Job Card
            </Link>
            <button type="button" onClick={onClose} disabled={isApproving} className={timeDismissButton}>
              Back to List
            </button>
          </div>
        </div>
      </div>
      </LargeFormModal>
      {/* Task 7 — stacks above the still-open Closure Review popup; see
          AttachmentPreviewModal's own doc comment for the z-index/stacking
          rationale. */}
      {previewAttachment ? <AttachmentPreviewModal attachment={previewAttachment} onClose={() => setPreviewAttachment(null)} /> : null}
      {hoursFor ? (
        <ManagerHoursDialog
          workerAssignmentId={hoursFor.workerAssignmentId}
          workerName={hoursFor.workerName}
          jobCardNumber={detail?.workOrderNumber ?? null}
          onClose={() => setHoursFor(null)}
          // The review shows the new totals (and a new fingerprint) at once.
          onSaved={refetch}
        />
      ) : null}
    </>
  );
}
