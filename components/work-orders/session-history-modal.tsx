"use client";

import { useEffect, useRef, useState, useActionState } from "react";
import { AlertCircle, Check, History, Loader2, Pencil, X, XCircle } from "lucide-react";

import { getSessionsForAssignmentAction, editWorkSessionAction, cancelWorkSessionAction, type WorkSessionState } from "@/app/actions/work-sessions";
import { CorrectTimeForm } from "@/components/work-orders/correct-time-form";
import { ManualWorkTimeForm } from "@/components/work-orders/manual-work-time-form";
import { ManagerHoursDialog, sourceName } from "@/components/work-orders/manager-hours-dialog";
import { OVERLAP_WARNING } from "@/lib/work-orders/manager-hours-rules";
import { StatusBadge } from "@/components/ui/status-badge";
import { dispatchActionToast } from "@/lib/action-messages";
import { formatDurationMinutes, formatKuwaitDateTime, formatKuwaitMoment, parseKuwaitInputValue, toKuwaitInputValue } from "@/lib/format/kuwait-time";
import { LongPeriodConfirm } from "@/components/work-orders/long-period-confirm";
import {
  timeDangerButton,
  timeDangerConfirmButton,
  timeDismissButton,
  timeEditButton,
  timeIcon,
  timeSaveButton,
} from "@/components/work-orders/work-time-action-styles";
import { isUnusuallyLongPeriod, periodMinutes } from "@/lib/work-orders/work-time-correction-rules";
import type { SessionRow } from "@/lib/work-orders/work-session-totals";

const inp =
  "min-h-11 w-full rounded-md border border-[#D1D5DB] bg-white px-3 text-base focus:outline-none focus:ring-2 focus:ring-[#1D4ED8] disabled:bg-gray-50 sm:text-sm";
const fieldLabel = "mb-1 block text-xs font-bold text-[#374151]";

function statusTone(status: string): "green" | "amber" | "blue" | "red" | "gray" {
  if (status === "Active") return "green";
  if (status === "Paused") return "amber";
  if (status === "Completed") return "blue";
  if (status === "Cancelled") return "red";
  return "gray";
}


function EditSessionForm({
  session,
  workerName,
  jobCardNumber,
  assetLabel,
  canViewCosts,
  onDone,
}: {
  session: SessionRow;
  workerName: string;
  jobCardNumber?: string | null;
  assetLabel?: string | null;
  canViewCosts: boolean;
  onDone: () => void;
}) {
  const [state, formAction, isPending] = useActionState<WorkSessionState, FormData>(editWorkSessionAction, null);
  // Final Integration Review: Kuwait wall-clock in, Kuwait wall-clock out —
  // never the browser's or the server's own time zone.
  const [start, setStart] = useState(() => toKuwaitInputValue(session.started_at));
  const [stop, setStop] = useState(() => toKuwaitInputValue(session.stopped_at ?? session.paused_at ?? session.started_at));
  const [confirmLong, setConfirmLong] = useState(false);
  const startDate = parseKuwaitInputValue(start);
  const stopDate = parseKuwaitInputValue(stop);
  const enteredMinutes = startDate && stopDate && stopDate > startDate ? periodMinutes(startDate, stopDate) : null;
  const isLong = enteredMinutes !== null && isUnusuallyLongPeriod(enteredMinutes);

  useEffect(() => {
    if (state?.ok) {
      dispatchActionToast({ tone: "success", title: "Session Updated" });
      onDone();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.ok]);

  // Manager Worker Time Correction Enhancement Unit 10C.1, Task 3 — the
  // "Original session" reference block. Start/end editing above remains the
  // primary correction mechanism (Task 3 allows a direct duration edit "only
  // if safer" — reusing the existing start/end fields is safer since it's
  // already validated, audited, and recalculates duration/amount correctly);
  // this block exists purely so the original values stay visible while the
  // Manager edits, per the task's explicit requirement.
  return (
    <form action={formAction} className="mt-2 space-y-2 rounded-md border border-[#E5E7EB] bg-gray-50 p-2">
      <input type="hidden" name="session_id" value={session.id} />
      <div className="rounded-md border border-[#E5E7EB] bg-white p-2 text-xs text-[#4B5563]">
        <p className="mb-1 font-bold text-[#111827]">Original session</p>
        <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5">
          <dt className="text-[#9CA3AF]">Worker</dt>
          <dd className="text-[#111827]">{workerName}</dd>
          {jobCardNumber && (
            <>
              <dt className="text-[#9CA3AF]">Job Card</dt>
              <dd className="text-[#111827]">{jobCardNumber}</dd>
            </>
          )}
          {assetLabel && (
            <>
              <dt className="text-[#9CA3AF]">Asset</dt>
              <dd className="text-[#111827]">{assetLabel}</dd>
            </>
          )}
          <dt className="text-[#9CA3AF]">Original start</dt>
          <dd className="text-[#111827]">{formatKuwaitDateTime(session.started_at)}</dd>
          <dt className="text-[#9CA3AF]">Original end</dt>
          <dd className="text-[#111827]">
            {session.stopped_at || session.paused_at ? formatKuwaitDateTime(session.stopped_at ?? session.paused_at!) : "(in progress)"}
          </dd>
          <dt className="text-[#9CA3AF]">Original duration</dt>
          <dd className="text-[#111827]">{session.duration_minutes} min</dd>
          {canViewCosts && (
            <>
              <dt className="text-[#9CA3AF]">Original amount</dt>
              <dd className="text-[#111827]">{session.calculated_amount.toFixed(3)} KWD</dd>
            </>
          )}
          <dt className="text-[#9CA3AF]">Current status</dt>
          <dd className="text-[#111827]">{session.status}</dd>
        </dl>
      </div>
      {state?.ok === false && (
        <div className="flex items-start gap-1.5 rounded-md border border-red-200 bg-red-50 px-2 py-1.5 text-xs text-red-700">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>{state.error}</span>
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className={fieldLabel}>Start</label>
          <input type="datetime-local" name="started_at" value={start} onChange={(e) => setStart(e.target.value)} required className={inp} disabled={isPending} />
        </div>
        <div>
          <label className={fieldLabel}>Stop</label>
          <input
            type="datetime-local"
            name="stopped_at"
            value={stop}
            onChange={(e) => setStop(e.target.value)}
            required
            className={inp}
            disabled={isPending}
          />
        </div>
      </div>
      <p className="text-xs text-[#6B7280]">Kuwait time. For work past midnight, choose the next day as the stop date.</p>
      {isLong && enteredMinutes !== null ? (
        <LongPeriodConfirm id={`edit-confirm-long-${session.id}`} minutes={enteredMinutes} checked={confirmLong} onChange={setConfirmLong} disabled={isPending} />
      ) : null}
      <div>
        <label className={fieldLabel}>Correction reason (required)</label>
        <input type="text" name="correction_reason" required minLength={5} placeholder="Why is this being corrected?" className={inp} disabled={isPending} />
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row">
        <button type="button" onClick={onDone} disabled={isPending} className={timeDismissButton}>
          Cancel
        </button>
        <button type="submit" disabled={isPending || (isLong && !confirmLong)} className={timeSaveButton}>
          {isPending ? <Loader2 className={`${timeIcon} animate-spin motion-reduce:animate-none`} aria-hidden /> : <Check className={timeIcon} aria-hidden />}
          Save Correction
        </button>
      </div>
    </form>
  );
}

function CancelSessionForm({ session, onDone }: { session: SessionRow; onDone: () => void }) {
  const [state, formAction, isPending] = useActionState<WorkSessionState, FormData>(cancelWorkSessionAction, null);

  useEffect(() => {
    if (state?.ok) {
      dispatchActionToast({ tone: "warning", title: "Session Cancelled" });
      onDone();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.ok]);

  return (
    <form action={formAction} className="mt-2 space-y-2 rounded-md border border-red-200 bg-red-50 p-2">
      <input type="hidden" name="session_id" value={session.id} />
      {state?.ok === false && <p className="text-sm text-red-700">{state.error}</p>}
      <p className="text-sm font-bold text-[#7F1D1D]">Cancel this session? Its time will no longer count for this worker.</p>
      <label className={fieldLabel}>Reason for cancelling (required)</label>
      <input type="text" name="correction_reason" required minLength={5} placeholder="Why is this session wrong?" className={inp} disabled={isPending} />
      <div className="flex flex-col-reverse gap-2 sm:flex-row">
        <button type="button" onClick={onDone} disabled={isPending} className={timeDismissButton}>
          Back
        </button>
        <button type="submit" disabled={isPending} className={timeDangerConfirmButton}>
          {isPending ? <Loader2 className={`${timeIcon} animate-spin motion-reduce:animate-none`} aria-hidden /> : <XCircle className={timeIcon} aria-hidden />}
          Confirm Cancel Session
        </button>
      </div>
    </form>
  );
}

export function SessionHistoryModal({
  workerAssignmentId,
  workerName,
  isManager,
  canViewCosts,
  onClose,
  initialEditSessionId,
  jobCardNumber,
  assetLabel,
  canRequestCorrection = false,
  closureRequested = false,
}: {
  workerAssignmentId: string;
  workerName: string;
  isManager: boolean;
  canViewCosts: boolean;
  onClose: () => void;
  // Worker Time Correction: Data Entry's "Correct Time" (sent to the Manager
  // for approval) on finished work periods. Off unless the caller passes it.
  canRequestCorrection?: boolean;
  // Manager Worker Time Correction Enhancement Unit 10C.1, Task 2 — when set,
  // the correction form for this exact session opens immediately instead of
  // requiring the Manager to find and click "Edit / Correct" in the list.
  initialEditSessionId?: string;
  // Task 3 — carried through into the "Original session" reference block;
  // the session row itself doesn't know its own Job Card number/asset, only
  // the caller (WorkerActivityDetailModal) does.
  jobCardNumber?: string | null;
  assetLabel?: string | null;
  // The Job Card's closure is requested (Closure Review, or the Job Card /
  // Daily Activity while it waits): manual hours are locked on the server
  // (changeManualWorkTime, correctRecordedWorkTime), so no Edit Hours and no
  // Data Entry Correct Time; the Manager sees "select Return for
  // Correction". The Manager's Correct Time on timer periods is unchanged.
  closureRequested?: boolean;
}) {
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  // Manager Working Hours: Edit Hours opens the worker's hours at this line.
  const [managerHoursFocus, setManagerHoursFocus] = useState<string | null>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  // Change Manual Time (manual entries): Data Entry, or the Manager.
  const [changingManual, setChangingManual] = useState<SessionRow | null>(null);
  const canChangeManual = canRequestCorrection || isManager;
  const [reloadToken, setReloadToken] = useState(0);
  // initialEditSessionId opens the form that fits that session, once, on the
  // first load: a manual entry → Edit Hours; a timer period → the Manager's
  // Correct Time, or Data Entry's Correct Time for a non-Manager.
  const routedInitial = useRef(false);

  useEffect(() => {
    let cancelled = false;
    getSessionsForAssignmentAction(workerAssignmentId).then((rows) => {
      if (cancelled) return;
      setSessions(rows);
      if (routedInitial.current || !initialEditSessionId) return;
      routedInitial.current = true;
      const target = rows.find((r) => r.id === initialEditSessionId);
      if (!target) return;
      if (isManager) {
        // The Manager sets the hours directly — also while closure is requested.
        if (target.status !== "Active" && target.status !== "Cancelled") setManagerHoursFocus(target.id);
      } else if (target.is_manual_entry) {
        // Data Entry: locked while closure is requested.
        if (!closureRequested && canChangeManual && target.status === "Completed" && !target.pending_correction) setChangingManual(target);
      } else if (canRequestCorrection && !closureRequested) {
        setCorrectingId(target.id);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [workerAssignmentId, reloadToken, initialEditSessionId, canChangeManual, isManager, canRequestCorrection, closureRequested]);

  function afterChange() {
    setEditingId(null);
    setManagerHoursFocus(null);
    setCancellingId(null);
    setCorrectingId(null);
    setChangingManual(null);
    setReloadToken((n) => n + 1);
  }

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/50" aria-hidden="true" onClick={onClose} />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="presentation">
        <div role="dialog" aria-modal="true" aria-labelledby="session-history-heading" className="relative flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl bg-white shadow-2xl">
          <div className="flex items-center justify-between border-b border-[#F3F4F6] px-6 py-4">
            <h2 id="session-history-heading" className="text-lg font-bold text-[#111827]">
              Sessions — {workerName}
            </h2>
            <button
              type="button"
              onClick={onClose}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[#4B5563] hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6B7280]"
              aria-label="Close"
            >
              <X className="h-5 w-5" aria-hidden />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
            {sessions === null ? (
              <p className="text-sm text-[#9CA3AF]">Loading…</p>
            ) : sessions.length === 0 ? (
              <p className="text-sm text-[#9CA3AF]">No sessions yet.</p>
            ) : (
              <div className="space-y-2">
                {sessions.map((s) => {
                  const source = sourceName(s);
                  const recorded = s.original_duration_minutes ?? s.duration_minutes;
                  const end = s.stopped_at ?? s.paused_at;
                  const open = s.status !== "Active" && s.status !== "Cancelled";
                  const hasHistory = Boolean(s.notes || s.correction_reason || s.original_started_at || s.entered_by_name);
                  const showingHistory = historyId === s.id;
                  // Data Entry keeps its own rules (reason required; locked while closure is requested).
                  const deEditHours = !isManager && !closureRequested && canRequestCorrection && s.is_manual_entry && s.status === "Completed" && !s.pending_correction;
                  const deCorrect =
                    !isManager && !closureRequested && canRequestCorrection && !s.is_manual_entry && (s.status === "Completed" || s.status === "Paused") && !s.pending_correction;
                  const busy = editingId === s.id || cancellingId === s.id || correctingId === s.id;
                  return (
                    <div key={s.id} className={`rounded-md border p-3 text-sm ${s.status === "Cancelled" ? "border-[#E5E7EB] bg-gray-50" : "border-[#E5E7EB]"}`}>
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-semibold text-[#111827]">
                            {formatKuwaitMoment(s.started_at, s.start_time_known)}
                            {end ? ` → ${formatKuwaitMoment(end, s.end_time_known)}` : " → (in progress)"}
                          </p>
                          <p className="mt-0.5 text-[#374151]">
                            {recorded !== s.duration_minutes ? (
                              <>
                                Recorded: {formatDurationMinutes(recorded)} · Effective: <strong className="text-[#111827]">{formatDurationMinutes(s.duration_minutes)}</strong>
                              </>
                            ) : (
                              <>
                                Hours: <strong className="text-[#111827]">{formatDurationMinutes(s.duration_minutes)}</strong>
                              </>
                            )}
                            {canViewCosts ? <span className="text-[#6B7280]"> · {s.calculated_amount.toFixed(3)} KWD</span> : null}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          <StatusBadge label={source} tone={source === "System" ? "gray" : "blue"} />
                          <StatusBadge label={s.status} tone={statusTone(s.status)} />
                        </div>
                      </div>
                      {s.possible_conflicts.length ? (
                        <p className="mt-1.5 text-sm font-semibold text-amber-800">
                          {OVERLAP_WARNING} (Job Card {[...new Set(s.possible_conflicts)].join(", ")})
                        </p>
                      ) : null}
                      {s.pending_correction ? (
                        <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                          <p className="font-bold">Older correction waiting for the Manager&apos;s decision</p>
                          <p className="mt-0.5">
                            Corrected: {formatKuwaitDateTime(s.pending_correction.corrected_started_at)} →{" "}
                            {formatKuwaitDateTime(s.pending_correction.corrected_ended_at)} (
                            {formatDurationMinutes(s.pending_correction.corrected_duration_minutes)}) — sent by {s.pending_correction.requested_by_name}
                          </p>
                          <p className="mt-0.5">The system time above is used until the Manager approves.</p>
                        </div>
                      ) : null}
                      {s.status === "Active" && (isManager || canRequestCorrection) ? (
                        <p className="mt-2 text-sm font-semibold text-amber-700">Pause or finish the timer to change these hours.</p>
                      ) : null}

                      {!busy && (open || hasHistory) ? (
                        <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-[#F3F4F6] pt-3">
                          {isManager && open ? (
                            <button type="button" onClick={() => setManagerHoursFocus(s.id)} className={timeEditButton}>
                              <Pencil className={timeIcon} aria-hidden />
                              Edit Hours
                            </button>
                          ) : null}
                          {deEditHours ? (
                            <button type="button" onClick={() => setChangingManual(s)} className={timeEditButton}>
                              <Pencil className={timeIcon} aria-hidden />
                              Edit Hours
                            </button>
                          ) : null}
                          {deCorrect ? (
                            <button type="button" onClick={() => setCorrectingId(s.id)} className={timeEditButton}>
                              <Pencil className={timeIcon} aria-hidden />
                              Correct Time
                            </button>
                          ) : null}
                          {hasHistory ? (
                            <button
                              type="button"
                              onClick={() => setHistoryId(showingHistory ? null : s.id)}
                              aria-expanded={showingHistory}
                              className={timeDismissButton}
                            >
                              <History className={timeIcon} aria-hidden />
                              {showingHistory ? "Hide History" : "View History"}
                            </button>
                          ) : null}
                          {isManager && open ? (
                            <button type="button" onClick={() => setCancellingId(s.id)} className={`${timeDangerButton} sm:ml-auto`}>
                              <XCircle className={timeIcon} aria-hidden />
                              Cancel Session
                            </button>
                          ) : null}
                        </div>
                      ) : null}

                      {showingHistory ? (
                        <div className="mt-3 space-y-1 rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3 text-xs text-[#4B5563]">
                          {s.is_manual_entry && s.entered_by_name ? (
                            <p>
                              Entered by {s.entered_by_name} on {formatKuwaitDateTime(s.created_at)}
                            </p>
                          ) : null}
                          {s.notes ? <p>Note: {s.notes}</p> : null}
                          {s.correction_reason ? (
                            <p>
                              Last changed{s.edited_by_name ? ` by ${s.edited_by_name}` : ""}: {s.correction_reason}
                            </p>
                          ) : null}
                          {s.original_started_at ? (
                            <p>
                              First recorded: {formatKuwaitMoment(s.original_started_at, s.start_time_known)} → {formatKuwaitMoment(s.original_ended_at, s.end_time_known)} (
                              {formatDurationMinutes(s.original_duration_minutes ?? 0)})
                            </p>
                          ) : null}
                          {isManager && open && !s.is_manual_entry && !s.period_is_span ? (
                            <div className="pt-2">
                              <button type="button" onClick={() => setEditingId(s.id)} className={timeDismissButton}>
                                <Pencil className={timeIcon} aria-hidden />
                                Change start / stop times
                              </button>
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {canRequestCorrection && correctingId === s.id ? (
                        <CorrectTimeForm session={s} workerName={workerName} jobCardNumber={jobCardNumber} onDone={afterChange} />
                      ) : null}
                      {isManager && editingId === s.id && (
                        <EditSessionForm
                          session={s}
                          workerName={workerName}
                          jobCardNumber={jobCardNumber}
                          assetLabel={assetLabel}
                          canViewCosts={canViewCosts}
                          onDone={afterChange}
                        />
                      )}
                      {isManager && cancellingId === s.id && <CancelSessionForm session={s} onDone={afterChange} />}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
      {managerHoursFocus ? (
        <ManagerHoursDialog
          workerAssignmentId={workerAssignmentId}
          workerName={workerName}
          jobCardNumber={jobCardNumber ?? null}
          focusSessionId={managerHoursFocus}
          onClose={() => setManagerHoursFocus(null)}
          onSaved={afterChange}
        />
      ) : null}
      {changingManual ? (
        <ManualWorkTimeForm
          workerAssignmentId={workerAssignmentId}
          workerName={workerName}
          jobCardNumber={jobCardNumber ?? null}
          hasRecordedTime
          existing={{
            sessionId: changingManual.id,
            startedAt: changingManual.started_at,
            stoppedAt: changingManual.stopped_at ?? changingManual.started_at,
            startTimeKnown: changingManual.start_time_known,
            endTimeKnown: changingManual.end_time_known,
            minutes: changingManual.duration_minutes,
          }}
          managerChange={isManager}
          onClose={() => setChangingManual(null)}
          onSaved={afterChange}
        />
      ) : null}
    </>
  );
}
