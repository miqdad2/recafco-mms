"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, AlertTriangle, CheckCircle2, ClipboardCheck, Loader2, Pencil, X } from "lucide-react";

import { getWorkerHoursReviewAction, markWorkerHoursReviewedAction } from "@/app/actions/worker-hours-review";
import { ManagerHoursDialog } from "@/components/work-orders/manager-hours-dialog";
import { timeDismissButton, timeEditButton, timeIcon, timeReviewButton, timeSaveButton } from "@/components/work-orders/work-time-action-styles";
import type { HoursReviewEntry, WorkerHoursReview } from "@/lib/backend/work-orders/work-time-corrections";
import { dispatchActionToast } from "@/lib/action-messages";
import { formatDurationMinutes, formatKuwaitDateTime, formatKuwaitMoment } from "@/lib/format/kuwait-time";
import { hoursReviewVerb, type HoursReviewBadge } from "@/lib/work-orders/hours-review";

// Worker Hours Manager Review — the amber "Needs Review" indicator for hours
// entered, changed or corrected by Maintenance Data Entry, and the Manager's
// Review Hours dialog (Mark Reviewed / Edit Hours). One indicator per worker;
// opening the dialog never marks anything reviewed.

export function NeedsReviewBadge({ count }: { count: number }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-800">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      Needs Review{count > 1 ? ` (${count})` : ""}
    </span>
  );
}

export function ReviewedBadge() {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-green-200 bg-green-50 px-2.5 py-1 text-xs font-bold text-green-700">
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      Reviewed
    </span>
  );
}

export function hoursReviewLine(badge: HoursReviewBadge): string {
  return `${formatDurationMinutes(badge.latestMinutes)} ${hoursReviewVerb(badge.latestKind)} by ${badge.latestByName}`;
}

/**
 * The worker row's indicator: badge + "2 h 30 min entered by …" + Review Hours.
 * Shown only to a user who can review worker hours (canReview — the
 * Maintenance Manager / Super Admin, canReviewTimeCorrection); for everyone
 * else, including Maintenance Data Entry, it renders nothing (no panel, no
 * gap). Hiding it never changes the pending review: it stays Needs Review
 * until the Manager marks it reviewed. Renders nothing when no change is waiting.
 */
export function HoursReviewNotice({
  badge,
  canReview,
  canEditHours,
  workerAssignmentId,
  workerName,
  jobCardNumber,
  onChanged,
}: {
  badge: HoursReviewBadge | undefined;
  canReview: boolean;
  canEditHours: boolean;
  workerAssignmentId: string;
  workerName: string;
  jobCardNumber: string | null;
  onChanged?: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (!badge || !canReview) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50/60 px-3 py-2" data-testid="hours-review-notice">
      <NeedsReviewBadge count={badge.count} />
      <p className="min-w-0 flex-1 break-words text-sm text-[#78350F]">
        <span className="font-bold">{hoursReviewLine(badge)}</span>
        <span className="text-[#92400E]"> · {formatKuwaitDateTime(badge.latestAt)}</span>
      </p>
      <button type="button" onClick={() => setOpen(true)} className={`${timeReviewButton} w-full sm:w-auto`}>
        <ClipboardCheck className={timeIcon} aria-hidden="true" /> Review Hours
      </button>
      {open ? (
        <HoursReviewDialog
          workerAssignmentId={workerAssignmentId}
          workerName={workerName}
          jobCardNumber={jobCardNumber}
          canEditHours={canEditHours}
          onClose={() => setOpen(false)}
          onChanged={onChanged}
        />
      ) : null}
    </div>
  );
}

function kindLabel(kind: HoursReviewEntry["kind"]): string {
  if (kind === "manual_entry") return "Entered manually";
  if (kind === "manager_adjustment") return "Manager Adjustment";
  return "Changed";
}

function signed(minutes: number): string {
  if (minutes === 0) return "No change";
  return `${minutes > 0 ? "+" : "−"}${formatDurationMinutes(Math.abs(minutes))}`;
}

function dates(e: HoursReviewEntry): string {
  const start = formatKuwaitMoment(e.start, e.startTimeKnown && !e.periodIsSpan);
  const end = formatKuwaitMoment(e.end, e.endTimeKnown && !e.periodIsSpan);
  return start === end ? start : `${start} → ${end}`;
}

function EntryCard({ e }: { e: HoursReviewEntry }) {
  return (
    <li className={`rounded-md border p-3 ${e.needsReview ? "border-amber-300 bg-amber-50/50" : "border-[#E5E7EB] bg-white"}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-bold text-[#111827]">{kindLabel(e.kind)}</p>
        {e.needsReview ? <NeedsReviewBadge count={1} /> : e.reviewedAt ? <ReviewedBadge /> : null}
      </div>
      <dl className="mt-2 grid grid-cols-3 gap-2 text-center">
        <div className="rounded bg-[#F3F4F6] px-2 py-1.5">
          <dt className="text-[11px] font-semibold uppercase text-[#6B7280]">Before</dt>
          <dd className="text-base font-black tabular-nums text-[#111827]">{e.previousMinutes === null ? "—" : formatDurationMinutes(e.previousMinutes)}</dd>
        </div>
        <div className="rounded bg-[#F3F4F6] px-2 py-1.5">
          <dt className="text-[11px] font-semibold uppercase text-[#6B7280]">After</dt>
          <dd className="text-base font-black tabular-nums text-[#111827]">{formatDurationMinutes(e.newMinutes)}</dd>
        </div>
        <div className="rounded bg-[#F3F4F6] px-2 py-1.5">
          <dt className="text-[11px] font-semibold uppercase text-[#6B7280]">Difference</dt>
          <dd className="text-base font-black tabular-nums text-[#111827]">{signed(e.differenceMinutes)}</dd>
        </div>
      </dl>
      <p className="mt-2 break-words text-sm text-[#374151]">
        Work dates: <span className="font-semibold">{dates(e)}</span>
      </p>
      <p className="break-words text-sm text-[#374151]">
        By <span className="font-semibold">{e.enteredByName}</span> · {formatKuwaitDateTime(e.enteredAt)}
      </p>
      {e.reasonEntered ? <p className="break-words text-sm text-[#4B5563]">Note: {e.reasonEntered}</p> : null}
      {e.reviewedAt ? (
        <p className="break-words text-xs text-[#15803D]">
          Reviewed by {e.reviewedByName ?? "the Manager"} · {formatKuwaitDateTime(e.reviewedAt)}
        </p>
      ) : null}
    </li>
  );
}

export function HoursReviewDialog({
  workerAssignmentId,
  workerName,
  jobCardNumber,
  canEditHours,
  onClose,
  onChanged,
}: {
  workerAssignmentId: string;
  workerName: string;
  jobCardNumber: string | null;
  canEditHours: boolean;
  onClose: () => void;
  // Called after Mark Reviewed or Edit Hours (default: refresh the page).
  onChanged?: () => void;
}) {
  const router = useRouter();
  const [review, setReview] = useState<WorkerHoursReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [editing, setEditing] = useState(false);

  const changed = useCallback(() => (onChanged ? onChanged() : router.refresh()), [onChanged, router]);

  const load = useCallback(() => {
    getWorkerHoursReviewAction(workerAssignmentId).then((result) => {
      if (result.ok) {
        setReview(result.review);
        setError(null);
      } else setError(result.error);
    });
  }, [workerAssignmentId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !pending && !editing) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, pending, editing]);

  async function markReviewed() {
    if (!review || review.pending.length === 0) return;
    setPending(true);
    // Exactly the changes shown here — a newer one stays Needs Review.
    const result = await markWorkerHoursReviewedAction({ workOrderId: review.workOrderId, correctionIds: review.pending.map((p) => p.id) });
    setPending(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    dispatchActionToast({ tone: "success", title: "Hours reviewed", description: result.message });
    changed();
    onClose();
  }

  const editable = canEditHours && review !== null && review.jobCardStatus !== "Closed";

  return (
    <>
      <div className="fixed inset-0 z-[60] bg-black/50" aria-hidden="true" onClick={() => !pending && !editing && onClose()} />
      <div className="fixed inset-0 z-[70] flex items-end justify-center sm:items-center sm:p-4" role="presentation">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="hours-review-heading"
          className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-xl bg-white shadow-2xl sm:rounded-xl"
        >
          <div className="flex items-start justify-between gap-3 border-b border-[#E5E7EB] px-5 py-3">
            <div className="min-w-0">
              <h2 id="hours-review-heading" className="flex items-center gap-2 text-lg font-black text-[#111827]">
                <ClipboardCheck className="h-5 w-5 text-[#1D4ED8]" aria-hidden="true" /> Review Hours
              </h2>
              <p className="mt-0.5 break-words text-sm text-[#4B5563]">
                <span className="font-bold text-[#111827]">{workerName}</span>
                {review?.workerRole ? <> ({review.workerRole})</> : null} · Job Card <span className="font-bold text-[#111827]">{jobCardNumber ?? review?.jobCardNumber ?? "—"}</span>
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

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {error ? (
              <p role="alert" className="flex items-start gap-1.5 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                {error}
              </p>
            ) : null}
            {!review && !error ? (
              <p className="flex items-center gap-2 text-sm text-[#4B5563]">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading…
              </p>
            ) : null}
            {review ? (
              <>
                <p className="text-base text-[#111827]">
                  Total hours now: <span className="font-black tabular-nums">{formatDurationMinutes(review.currentMinutes)}</span>
                </p>
                <section aria-labelledby="hours-review-pending">
                  <h3 id="hours-review-pending" className="text-sm font-black uppercase tracking-wide text-[#92400E]">
                    Needs review ({review.pending.length})
                  </h3>
                  {review.pending.length === 0 ? (
                    <p className="mt-1 text-sm text-[#15803D]">All changes of this worker&apos;s hours are reviewed.</p>
                  ) : (
                    <ul className="mt-2 space-y-2">
                      {review.pending.map((e) => (
                        <EntryCard key={e.id} e={e} />
                      ))}
                    </ul>
                  )}
                </section>
                {review.history.length > 0 ? (
                  <section aria-labelledby="hours-review-history">
                    <h3 id="hours-review-history" className="text-sm font-black uppercase tracking-wide text-[#4B5563]">
                      Previous changes
                    </h3>
                    <ul className="mt-2 space-y-2">
                      {review.history.map((e) => (
                        <EntryCard key={e.id} e={e} />
                      ))}
                    </ul>
                  </section>
                ) : null}
              </>
            ) : null}
          </div>

          <div className="flex flex-wrap justify-end gap-2 border-t border-[#E5E7EB] px-5 py-3">
            <button type="button" onClick={onClose} disabled={pending} className={`${timeDismissButton} flex-1 sm:flex-none`}>
              Close
            </button>
            {editable ? (
              <button type="button" onClick={() => setEditing(true)} disabled={pending} className={`${timeEditButton} flex-1 sm:flex-none`}>
                <Pencil className={timeIcon} aria-hidden="true" /> Edit Hours
              </button>
            ) : null}
            {review && review.pending.length > 0 ? (
              <button type="button" onClick={markReviewed} disabled={pending} className={`${timeSaveButton} flex-1 sm:flex-none`}>
                {pending ? <Loader2 className={`${timeIcon} animate-spin`} aria-hidden="true" /> : <CheckCircle2 className={timeIcon} aria-hidden="true" />}
                Mark Reviewed
              </button>
            ) : null}
          </div>
        </div>
      </div>
      {editing && review ? (
        <ManagerHoursDialog
          workerAssignmentId={workerAssignmentId}
          workerName={workerName}
          jobCardNumber={jobCardNumber ?? review.jobCardNumber}
          onClose={() => setEditing(false)}
          onSaved={() => {
            // The edit does not mark anything reviewed; reload to show the new total.
            load();
            changed();
          }}
        />
      ) : null}
    </>
  );
}
