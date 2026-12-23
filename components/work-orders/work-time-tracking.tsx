import Link from "next/link";
import { supervisorsFirst } from "@/lib/work-orders/closure-readiness";
import { Clock, PauseCircle, PlayCircle, Users } from "lucide-react";

import { TimeCorrectionsPanel } from "@/components/work-orders/time-corrections-panel";
import { WorkerSessionRow } from "@/components/work-orders/worker-session-row";
import { hoursReviewBadges } from "@/lib/work-orders/hours-review";
import { StatusBadge } from "@/components/ui/status-badge";
import type { TimeCorrectionView } from "@/lib/backend/work-orders/work-time-corrections";
import type { WorkOrderLaborSummary } from "@/lib/work-orders/work-session-totals";
import { WORKER_HOURS_EXPLANATION } from "@/lib/work-orders/job-card-timing";
import { computeHoursVariance, hoursVarianceTone } from "@/lib/work-orders/hours-variance";
import { formatDecimalHours, formatDurationMinutes, formatSignedDurationMinutes } from "@/lib/format/kuwait-time";
import { isCurrentlyPaused, isCurrentlyWorking } from "@/lib/work-orders/paused-work";

// Work Session Time Tracking and Labor Cost Calculation Unit 8, Task 6/7/9.
// Internal Team roster only (Unit 7) — Freelancer/External Company have no
// timer controls here; their agreed amount stays in the Assignment section.
//
// Job Card Work Tracking Entry Points and Assignment Visibility Unit 8B,
// Task 5/7: this section now always renders (previously returned null with
// no internal workers, so its own `id="work-time-tracking"` anchor didn't
// exist yet for a Job Card that hadn't been assigned) — an empty Job Card
// still needs a real, scrollable landing spot for the quick-view's "Assign
// Workers"/"Track Work" links and the "?section=work-time" deep link below.
//
// Premium Job Card Detail Page Redesign Unit 8C.2, Task 7: added a
// "Workers working now" / "Paused sessions" read at the top (purely derived
// from `summary.workers`, already loaded — no new query) so Data Entry
// never has to scan every row to see the overall state at a glance.
export function WorkTimeTracking({
  workOrderId,
  summary,
  canManageSessions,
  isManager,
  canViewCosts,
  canAssign,
  // Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 5:
  // work_orders.estimated_labor_hours, already available on the page's own
  // `wo` object (an `include`-based query, so every root scalar including
  // this new column is already fetched — no new query). Visible to every
  // role that reaches this section (Data Entry included) — hours are not a
  // cost/pay field.
  estimatedTotalHours,
  // Closed Job Card whose saved estimate differs from the worker sum (historicalEstimateNote).
  estimatedTotalNote = null,
  // Worker Time Correction (optional): corrections on this Job Card, Data
  // Entry's Correct Time, and the Manager's review.
  jobCardNumber,
  corrections = [],
  canRequestCorrection = false,
  canReviewCorrections = false,
  closureRequested = false,
}: {
  workOrderId: string;
  summary: WorkOrderLaborSummary;
  canManageSessions: boolean;
  isManager: boolean;
  canViewCosts: boolean;
  canAssign: boolean;
  estimatedTotalHours: number | null;
  estimatedTotalNote?: string | null;
  jobCardNumber?: string | null;
  corrections?: TimeCorrectionView[];
  canRequestCorrection?: boolean;
  canReviewCorrections?: boolean;
  // The Job Card's closure is requested: manual hours are locked until it is
  // returned for correction (display only; the server enforces it).
  closureRequested?: boolean;
}) {
  if (summary.workers.length === 0) {
    return (
      <section id="work-time-tracking" className="rounded-md border border-[#DDE2EA] bg-white p-5 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="rounded-md bg-[#111827] p-2 text-white">
            <Clock className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <p className="text-xs font-black uppercase tracking-wide text-[#ED1C24]">Time &amp; Cost</p>
            <h2 className="mt-0.5 text-lg font-black text-[#111827]">Work Time Tracking</h2>
          </div>
        </div>
        {/* Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task
            5: an estimate can be recorded before any worker is assigned —
            shown here too. Unit 10G.21, Task 13: Actual (0 h — no workers
            assigned yet) now always shows too, matching the assigned-worker
            state's own "Actual always visible" behavior, instead of a bare
            "No estimate recorded." when there's also no estimate. */}
        <div className="mt-3 rounded-md border border-[#E5E7EB] bg-white p-3">
          <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Workers&apos; Working Hours</p>
          <p className="mt-1 text-sm text-[#4B5563]">
            Total Estimated Worker Hours: <strong className="text-[#111827]">{estimatedTotalHours !== null ? formatDecimalHours(estimatedTotalHours) : "Not recorded"}</strong>
            {" · "}Actual Worker Hours: <strong className="text-[#111827]">{formatDurationMinutes(0)}</strong>
          </p>
          <p className="mt-1 text-xs text-[#6B7280]">{WORKER_HOURS_EXPLANATION}</p>
        </div>
        <div className="mt-4 flex flex-col items-center gap-3 rounded-md border border-dashed border-[#E5E7EB] bg-[#F9FAFB] py-8 text-center">
          <p className="text-sm text-[#6B7280]">No internal workers assigned yet.</p>
          {canAssign && (
            <Link
              href="#assignment"
              className="inline-flex items-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-red-700"
            >
              <Users className="h-4 w-4" aria-hidden />
              Assign Workers
            </Link>
          )}
        </div>
      </section>
    );
  }

  // Shared definition (lib/work-orders/paused-work.ts): a worker finished
  // from a paused state is Finished, not paused.
  const workingNow = summary.workers.filter((w) => isCurrentlyWorking(w.assignment_status, w.status)).length;
  const pausedCount = summary.workers.filter((w) => isCurrentlyPaused(w.assignment_status, w.status)).length;
  // Worker Hours Manager Review: one indicator per worker (latest change, count).
  const reviewBadges = hoursReviewBadges(corrections);

  return (
    <section id="work-time-tracking" className="rounded-md border border-[#DDE2EA] bg-white p-5 shadow-sm">
      <div className="flex items-center gap-3">
        <div className="rounded-md bg-[#111827] p-2 text-white">
          <Clock className="h-4 w-4" aria-hidden="true" />
        </div>
        <div>
          <p className="text-xs font-black uppercase tracking-wide text-[#ED1C24]">Live status</p>
          <h2 className="mt-0.5 text-lg font-black text-[#111827]">Work Time Tracking</h2>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3">
          <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Total labor hours</p>
          <p className="text-lg font-black text-[#111827]">{formatDurationMinutes(summary.total_minutes)}</p>
        </div>
        <div className="rounded-md border border-green-200 bg-green-50 p-3">
          <p className="flex items-center gap-1 text-[10px] font-black uppercase tracking-wide text-green-700">
            <PlayCircle className="h-3 w-3" aria-hidden /> Working now
          </p>
          <p className="text-lg font-black text-green-800">{workingNow}</p>
        </div>
        <div className="rounded-md border border-amber-200 bg-amber-50 p-3">
          <p className="flex items-center gap-1 text-[10px] font-black uppercase tracking-wide text-amber-700">
            <PauseCircle className="h-3 w-3" aria-hidden /> Paused
          </p>
          <p className="text-lg font-black text-amber-800">{pausedCount}</p>
        </div>
        {canViewCosts && (
          <div className="rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3">
            <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Total labor cost</p>
            <p className="text-lg font-black text-[#111827]">{summary.total_amount.toFixed(3)} KWD</p>
          </div>
        )}
      </div>

      {/* Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task
          5: Estimated / Actual / Variance, visible to every role (Data
          Entry included — hours only, no pay).
          Manager Closure Review Estimated vs Actual Labor Transparency
          Unit 10G.21, Task 13: Actual now always renders even with no
          estimate recorded ("Estimated: Not recorded" plus a gray "No
          Estimate" badge), consistent with the same block reused in
          Closure Review and Closed Jobs — was previously a bare "No
          estimate recorded." paragraph that hid Actual/status entirely. */}
      <div className="mt-3 rounded-md border border-[#E5E7EB] bg-white p-3">
        <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Workers&apos; Working Hours</p>
        {(() => {
          const variance = computeHoursVariance(estimatedTotalHours, summary.total_hours);
          return (
            <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="text-sm text-[#4B5563]">Total Estimated Worker Hours: <strong className="text-[#111827]">{estimatedTotalHours !== null ? formatDecimalHours(estimatedTotalHours) : "Not recorded"}</strong></span>
              <span className="text-sm text-[#4B5563]">Actual Worker Hours: <strong className="text-[#111827]">{formatDurationMinutes(summary.total_minutes)}</strong></span>
              {variance.varianceHours !== null && (
                <span className="text-sm text-[#4B5563]">
                  Variance: <strong className="text-[#111827]">{formatSignedDurationMinutes(summary.total_minutes - Math.round((estimatedTotalHours ?? 0) * 60))}</strong>
                </span>
              )}
              <StatusBadge label={variance.label} tone={hoursVarianceTone(variance.status)} />
            </div>
          );
        })()}
        {estimatedTotalNote ? <p className="mt-1 text-xs text-[#6B7280]">{estimatedTotalNote}</p> : null}
        <p className="mt-1 text-xs text-[#6B7280]">{WORKER_HOURS_EXPLANATION}</p>
      </div>

      <div className="mt-4 space-y-3">
        {/* Supervisors first, then everyone else — same row and controls for all. */}
        {supervisorsFirst(summary.workers).map((w) => {
          const review = reviewBadges[w.worker_assignment_id];
          const mine = corrections.filter((c) => c.workerAssignmentId === w.worker_assignment_id);
          // Manual Worker Time Entry: corrections and manual entries share
          // one list; each feeds its own row indicators.
          const myCorrections = mine.filter((c) => c.kind === "correction");
          const myManual = mine.filter((c) => c.kind === "manual_entry");
          return (
            <WorkerSessionRow
              key={w.worker_assignment_id}
              workOrderId={workOrderId}
              worker={w}
              canManageSessions={canManageSessions}
              isManager={isManager}
              canViewCosts={canViewCosts}
              canRequestCorrection={canRequestCorrection}
              jobCardNumber={jobCardNumber}
              closureRequested={closureRequested}
              corrections={{
                pending: myCorrections.filter((c) => c.status === "Pending").length,
                approved: myCorrections.filter((c) => c.status === "Approved").length,
              }}
              canRequestManualTime={canRequestCorrection}
              pendingManualEntries={myManual
                .filter((c) => c.status === "Pending")
                .map((c) => ({ start: c.correctedStart, end: c.correctedEnd, minutes: c.correctedMinutes }))}
              manualMinutes={myManual.filter((c) => c.status === "Approved").reduce((n, c) => n + c.correctedMinutes, 0)}
              hoursReview={review}
            />
          );
        })}
      </div>

      {!canManageSessions && (
        <p className="mt-3 text-xs text-[#9CA3AF]">This Job Card is closed — work sessions are read-only.</p>
      )}

      <TimeCorrectionsPanel
        corrections={corrections}
        canReview={canReviewCorrections}
        edit={canManageSessions ? { isManager, canRequestCorrection, canViewCosts, jobCardNumber: jobCardNumber ?? null, closureRequested } : null}
      />
    </section>
  );
}
