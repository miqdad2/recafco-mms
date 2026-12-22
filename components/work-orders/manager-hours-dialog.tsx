"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Check, Clock, Loader2, Plus, RotateCcw, X } from "lucide-react";

import { saveManagerWorkerHoursAction } from "@/app/actions/manager-work-hours";
import { getSessionsForAssignmentAction } from "@/app/actions/work-sessions";
import { timeDismissButton, timeIcon, timeSaveButton } from "@/components/work-orders/work-time-action-styles";
import { dispatchActionToast } from "@/lib/action-messages";
import { formatDurationMinutes, formatKuwaitMoment, toKuwaitInputValue } from "@/lib/format/kuwait-time";
import { hoursMinutesToMinutes, splitMinutes } from "@/lib/work-orders/manager-hours-rules";
import type { SessionRow } from "@/lib/work-orders/work-session-totals";

// Manager Working Hours — Edit Hours / Add Hours for one worker on one Job
// Card (Maintenance Manager / Super Admin; the server refuses anyone else).
// Each recorded period is one line (Hours + Minutes); the worker's total is
// the sum of the lines, so editing a line never double counts. A worker
// with no time yet gets one dated line. No reason to type: the change is
// recorded automatically (who, when, before and after).

type Line = { hours: string; minutes: string };

const field =
  "focus-ring min-h-12 w-20 rounded-md border border-[#9CA3AF] bg-white px-3 text-center text-xl font-black tabular-nums text-[#111827] disabled:bg-gray-50";

export function sourceName(s: Pick<SessionRow, "is_manual_entry" | "duration_source">): "System" | "Manual" | "Manager Adjustment" {
  if (s.duration_source === "manager_adjustment") return "Manager Adjustment";
  return s.is_manual_entry ? "Manual" : "System";
}

function periodLabel(s: SessionRow): string {
  const end = s.stopped_at ?? s.paused_at;
  const start = formatKuwaitMoment(s.started_at, s.start_time_known && !s.period_is_span);
  if (!end) return start;
  const startDay = toKuwaitInputValue(s.started_at).slice(0, 10);
  const endDay = toKuwaitInputValue(end).slice(0, 10);
  if (s.period_is_span || !s.start_time_known) return startDay === endDay ? formatKuwaitMoment(s.started_at, false) : `${formatKuwaitMoment(s.started_at, false)} – ${formatKuwaitMoment(end, false)}`;
  return `${start} → ${formatKuwaitMoment(end, s.end_time_known)}`;
}

function HoursMinutes({ id, value, onChange, disabled, label }: { id: string; value: Line; onChange: (v: Line) => void; disabled: boolean; label: string }) {
  return (
    <div className="flex items-end gap-2" role="group" aria-label={label}>
      <div>
        <label htmlFor={`${id}-h`} className="block text-xs font-bold text-[#374151]">
          Hours
        </label>
        <input
          id={`${id}-h`}
          inputMode="numeric"
          autoComplete="off"
          value={value.hours}
          onChange={(e) => onChange({ ...value, hours: e.target.value })}
          disabled={disabled}
          className={field}
        />
      </div>
      <div>
        <label htmlFor={`${id}-m`} className="block text-xs font-bold text-[#374151]">
          Minutes
        </label>
        <input
          id={`${id}-m`}
          inputMode="numeric"
          autoComplete="off"
          value={value.minutes}
          onChange={(e) => onChange({ ...value, minutes: e.target.value })}
          disabled={disabled}
          className={field}
        />
      </div>
    </div>
  );
}

const toLine = (minutes: number): Line => {
  const { hours, minutes: m } = splitMinutes(minutes);
  return { hours: String(hours), minutes: String(m) };
};

export function ManagerHoursDialog({
  workerAssignmentId,
  workerName,
  jobCardNumber,
  focusSessionId,
  onClose,
  onSaved,
}: {
  workerAssignmentId: string;
  workerName: string;
  jobCardNumber: string | null;
  focusSessionId?: string | null;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const today = toKuwaitInputValue(new Date()).slice(0, 10);
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [lines, setLines] = useState<Record<string, Line>>({});
  const [add, setAdd] = useState<(Line & { date: string }) | null>(null);
  const [submissionId, setSubmissionId] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ message: string; reload: boolean } | null>(null);

  const load = useCallback(() => {
    getSessionsForAssignmentAction(workerAssignmentId).then((rows) => {
      const live = rows.filter((s) => s.status !== "Cancelled");
      setSessions(live);
      setLines(Object.fromEntries(live.map((s) => [s.id, toLine(s.duration_minutes)])));
      setAdd(live.length === 0 ? { date: today, hours: "", minutes: "" } : null);
      setSubmissionId(crypto.randomUUID());
      setError(null);
    });
  }, [workerAssignmentId, today]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (sessions === null) return;
    const target = document.getElementById(`mh-${focusSessionId ?? sessions[0]?.id ?? "add"}-h`) as HTMLInputElement | null;
    target?.focus();
    target?.select();
  }, [sessions, focusSessionId]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !pending) onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [pending, onClose]);

  const running = sessions?.some((s) => s.status === "Active") ?? false;
  const currentTotal = (sessions ?? []).reduce((t, s) => t + s.duration_minutes, 0);
  const adding = (sessions?.length ?? 0) === 0;

  // Parse every line; the first problem is shown under the total.
  let problem: string | null = null;
  let newTotal = 0;
  const changes: { sessionId: string; minutes: number; expectedMinutes: number }[] = [];
  for (const s of sessions ?? []) {
    const parsed = hoursMinutesToMinutes(lines[s.id]?.hours ?? "", lines[s.id]?.minutes ?? "");
    if (!parsed.ok) {
      problem ??= parsed.message;
      continue;
    }
    newTotal += parsed.minutes;
    if (parsed.minutes !== s.duration_minutes) changes.push({ sessionId: s.id, minutes: parsed.minutes, expectedMinutes: s.duration_minutes });
  }
  let addValue: { date: string; minutes: number } | null = null;
  if (add) {
    const parsed = hoursMinutesToMinutes(add.hours, add.minutes);
    const empty = add.hours.trim() === "" && add.minutes.trim() === "";
    if (!parsed.ok) problem ??= parsed.message;
    else if (!add.date) problem ??= "Choose the date the work was done.";
    else if (parsed.minutes > 0) {
      addValue = { date: add.date, minutes: parsed.minutes };
      newTotal += parsed.minutes;
    } else if (adding && !empty) problem ??= "Enter the hours worked (more than 0).";
  }
  const unchanged = changes.length === 0 && !addValue;

  async function save() {
    if (problem || unchanged || pending) return;
    setPending(true);
    setError(null);
    const result = await saveManagerWorkerHoursAction({ workerAssignmentId, submissionId, expectedTotalMinutes: currentTotal, changes, add: addValue });
    setPending(false);
    if (!result.ok) {
      setError({ message: result.error, reload: /someone else/.test(result.error) });
      return;
    }
    dispatchActionToast({ tone: "success", title: "Working hours saved", description: result.message });
    if (result.warning) dispatchActionToast({ tone: "warning", title: "Please verify the total", description: result.warning });
    onSaved?.();
    onClose();
  }

  const title = adding ? "Add Hours" : "Edit Hours";

  return (
    <>
      <div className="fixed inset-0 z-[60] bg-black/50" aria-hidden="true" onClick={() => !pending && onClose()} />
      <div className="fixed inset-0 z-[70] flex items-end justify-center sm:items-center sm:p-4" role="presentation">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="manager-hours-heading"
          className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-xl bg-white shadow-2xl sm:rounded-xl"
        >
          <div className="flex items-start justify-between gap-3 border-b border-[#E5E7EB] px-5 py-3">
            <div className="min-w-0">
              <h2 id="manager-hours-heading" className="flex items-center gap-2 text-lg font-black text-[#111827]">
                <Clock className="h-5 w-5 text-[#1D4ED8]" aria-hidden="true" /> {title}
              </h2>
              <p className="mt-0.5 break-words text-sm text-[#4B5563]">
                <span className="font-bold text-[#111827]">{workerName}</span> · Job Card{" "}
                <span className="font-bold text-[#111827]">{jobCardNumber ?? "—"}</span>
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={pending}
              aria-label="Close"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[#4B5563] hover:bg-gray-100"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>

          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-3">
              {sessions === null ? (
                <p className="flex items-center gap-2 text-sm text-[#6B7280]">
                  <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Loading hours…
                </p>
              ) : (
                <>
                  <p className="text-sm text-[#4B5563]">
                    Current hours: <strong className="text-lg text-[#111827]">{formatDurationMinutes(currentTotal)}</strong>
                  </p>

                  {running ? (
                    <p role="alert" className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-900">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      This worker&apos;s timer is running. Pause or finish the timer first, then change the hours.
                    </p>
                  ) : (
                    <>
                      {sessions.length > 1 ? (
                        <p className="text-sm text-[#4B5563]">Change the line that is wrong. The total is the sum of the lines.</p>
                      ) : null}
                      <ul className="space-y-2">
                        {sessions.map((s) => (
                          <li
                            key={s.id}
                            className={`rounded-md border p-3 ${s.id === focusSessionId ? "border-[#1D4ED8] bg-blue-50/50" : "border-[#E5E7EB] bg-white"}`}
                          >
                            <p className="mb-2 text-sm text-[#374151]">
                              <span className="font-bold text-[#111827]">{periodLabel(s)}</span> · {sourceName(s)}
                              {s.status === "Paused" ? " · Paused" : ""}
                            </p>
                            <HoursMinutes
                              id={`mh-${s.id}`}
                              label={`Hours for ${periodLabel(s)}`}
                              value={lines[s.id] ?? { hours: "", minutes: "" }}
                              onChange={(v) => setLines((prev) => ({ ...prev, [s.id]: v }))}
                              disabled={pending}
                            />
                          </li>
                        ))}
                      </ul>

                      {add ? (
                        <div className="rounded-md border border-[#1D4ED8]/40 bg-blue-50/40 p-3">
                          <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
                            <div>
                              <label htmlFor="mh-add-date" className="block text-xs font-bold text-[#374151]">
                                Date worked
                              </label>
                              <input
                                id="mh-add-date"
                                type="date"
                                max={today}
                                value={add.date}
                                onChange={(e) => setAdd({ ...add, date: e.target.value })}
                                disabled={pending}
                                className="focus-ring min-h-11 rounded-md border border-[#9CA3AF] bg-white px-3 text-base"
                              />
                            </div>
                            {!adding ? (
                              <button type="button" onClick={() => setAdd(null)} disabled={pending} className="min-h-11 px-2 text-sm font-bold text-[#4B5563] underline">
                                Remove this line
                              </button>
                            ) : null}
                          </div>
                          <HoursMinutes id="mh-add" label="Hours for the new line" value={add} onChange={(v) => setAdd({ ...add, ...v })} disabled={pending} />
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setAdd({ date: today, hours: "", minutes: "" })}
                          disabled={pending}
                          className="inline-flex min-h-11 items-center gap-2 rounded-md border border-[#1D4ED8] bg-white px-4 text-sm font-bold text-[#1D4ED8] hover:bg-blue-50"
                        >
                          <Plus className={timeIcon} aria-hidden="true" />
                          Add hours for another day
                        </button>
                      )}

                      <div className="rounded-md bg-[#F3F4F6] p-3 text-sm" aria-live="polite">
                        {problem ? (
                          <p className="flex items-start gap-1.5 font-semibold text-amber-800">
                            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                            {problem}
                          </p>
                        ) : (
                          <p className="text-[#111827]">
                            New total: <strong className="text-lg">{formatDurationMinutes(newTotal)}</strong>
                            {newTotal !== currentTotal ? (
                              <span className="text-[#4B5563]">
                                {" "}
                                ({newTotal > currentTotal ? "+" : "−"}
                                {formatDurationMinutes(Math.abs(newTotal - currentTotal))})
                              </span>
                            ) : null}
                          </p>
                        )}
                      </div>
                    </>
                  )}

                  {error ? (
                    <div role="alert" className="flex flex-wrap items-start gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1">{error.message}</span>
                      {error.reload ? (
                        <button type="button" onClick={load} className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-red-300 bg-white px-3 font-bold text-red-800">
                          <RotateCcw className={timeIcon} aria-hidden="true" />
                          Reload hours
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </div>

            <div className="flex flex-col-reverse gap-2 border-t border-[#E5E7EB] bg-white px-5 py-3 sm:flex-row sm:justify-end">
              <button type="button" onClick={onClose} disabled={pending} className={timeDismissButton}>
                Cancel
              </button>
              <button type="submit" disabled={pending || running || sessions === null || Boolean(problem) || unchanged} className={timeSaveButton}>
                {pending ? <Loader2 className={`${timeIcon} animate-spin motion-reduce:animate-none`} aria-hidden="true" /> : <Check className={timeIcon} aria-hidden="true" />}
                {pending ? "Saving…" : "Save Changes"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </>
  );
}
