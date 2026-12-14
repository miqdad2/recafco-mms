"use client";

import { usePendingAttachments } from "@/components/files/upload-recovery";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, CheckCircle2, Loader2, XCircle } from "lucide-react";

import { requestJobCardClosureModalAction } from "@/app/actions/workflow";
import { UploadQueue } from "@/components/files/upload-queue";
import { pendingFile, uploadId, type UploadBatch } from "@/lib/files/upload-client";
import { LargeFormModal } from "@/components/ui/large-form-modal";
import { StatusBadge } from "@/components/ui/status-badge";
import { dispatchActionToast } from "@/lib/action-messages";
import { AttachmentUploadFields, type ClosureFile } from "@/components/files/attachment-upload-fields";
import type { DailyActivityCardData } from "@/components/work-orders/daily-activity-card";
import { checkWorkersReadyForClosure, countedWorkers } from "@/lib/work-orders/closure-readiness";
import { formatDurationMinutes, parseKuwaitInputValue } from "@/lib/format/kuwait-time";
import { checkWorkCompletedEntry, suggestedWorkCompleted, workCompletedHelp } from "@/lib/work-orders/job-card-timing";

// Unit 10F.6B, Task 5 — suggestions for the one existing attachment_type
// text field (2-80 chars, no separate description column in
// work_order_attachments — see app/actions/files.ts), offered via a native
// <input list="..."> combobox so the user can pick one OR type anything
// else freely (Task 5: "Do not force the user to use only dropdown
// values."). Local to this modal only; does not touch
// lib/files/attachment-constants.ts's JOB_CARD_ATTACHMENT_CATEGORIES, which
// has no closure-specific option.
const CLOSURE_ATTACHMENT_SUGGESTIONS = [
  "Completed Work Photo",
  "Technician Report",
  "Invoice / Bill",
  "Before/After Photo",
  "Inspection Document",
  "Other",
];

const inp =
  "w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-[#ED1C24] disabled:bg-gray-50 disabled:text-[#9CA3AF]";
const lbl = "mb-1 block text-xs font-bold text-[#4B5563]";

function ChecklistRow({ ok, label }: { ok: boolean; label: string }) {
  return (
    <li className="flex items-center gap-2 text-sm">
      {ok ? (
        <CheckCircle2 className="h-4 w-4 shrink-0 text-[#16A34A]" aria-hidden="true" />
      ) : (
        <XCircle className="h-4 w-4 shrink-0 text-[#9CA3AF]" aria-hidden="true" />
      )}
      <span className={ok ? "text-[#111827]" : "text-[#6B7280]"}>{label}</span>
    </li>
  );
}

export function DailyActivityClosureModal({
  card,
  onClose,
}: {
  card: DailyActivityCardData;
  onClose: () => void;
}) {
  const router = useRouter();
  const [note, setNote] = useState("");
  const [workCompleted, setWorkCompleted] = useState(() => (card.timing ? (suggestedWorkCompleted(card.timing) ?? "") : ""));
  const [workCompletedHelpText] = useState(() => (card.timing ? workCompletedHelp(card.timing) : ""));
  const [rows, setRows] = useState<ClosureFile[]>([]);
  const [batch, setBatch] = useState<UploadBatch | null>(null);
  const [resolved, setResolved] = useState(false);
  const [checking, setChecking] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Unit 10F.6B, Task 3 — readiness checklist no longer includes the note
  // (it's not a blocker); only the real closure guards this page mirrors
  // remain. Materials/worker data is the same read-only mirror of the real
  // backend guards used everywhere else on this page — never re-derived.
  //
  // Worker Timer and Closure Logic Hardening Unit 10G.53, Task 9: "No active
  // worker session" only ever checked for a currently-running session and
  // let a Paused or Not Started worker straight through — replaced with
  // "All workers finished", backed by the same checkWorkersReadyForClosure()
  // the server guard/Daily Activity board/Job Card detail page all use, so
  // this modal can never show "ready" when the real backend guard would
  // still reject the request.
  // An empty worker / material list only counts once confirmed Not Required
  // (closure-readiness.ts checkClosureRequirements, same as the server).
  const materialsNotRequired = card.requirements.materials === "not_required";
  const workersNotRequired = card.requirements.workers === "not_required";
  const materialsReady = card.materialsChip.label === "Materials Completed" || materialsNotRequired;
  const workersCheck = checkWorkersReadyForClosure(
    countedWorkers(card.laborSummary.workers).map((w) => ({
      workerAssignmentId: w.worker_assignment_id,
      workerName: w.worker_name,
      assignmentStatus: w.assignment_status,
      sessionStatus: w.status,
      manualMinutes: w.manual_minutes,
    }))
  );
  const allWorkersFinished = workersCheck.ready && card.requirements.workers !== "missing";
  // Manual Worker Time Entry — minutes by source (never money) and anything
  // still waiting for the Manager; the server refuses closure while waiting.
  const time = card.timeSummary;
  const pendingTime = time ? time.pendingManualEntries + time.pendingCorrections : 0;
  const isReady = card.closureChip.label === "Ready";
  const blockers = card.closureReasons;

  const invalidType = rows.some(r => r.type.trim().length === 1);

  // Same rule as the server, checked here first because attachments upload
  // before the closure request: a refused time must not upload them twice.
  function workCompletedProblem(): string | null {
    if (!workCompleted || !card.timing?.needsCompletionEntry || !card.dates) return null;
    const at = parseKuwaitInputValue(workCompleted);
    if (!at) return "Please enter a valid Work Completed date and time.";
    const { opened } = card.timing;
    return checkWorkCompletedEntry({
      at,
      now: new Date(),
      openDate: opened.state === "date_only" ? opened.date : null,
      openedAt: opened.state === "exact" ? opened.at : null,
      closedDate: card.timing.closedDate,
      dates: card.dates,
    });
  }

  const pending = usePendingAttachments(card.id);
  async function handleSubmit() {
    if (pending) return;
    setSubmitError(null);
    if (checking || invalidType) return;
    const timeProblem = workCompletedProblem();
    if (timeProblem) {
      setSubmitError(timeProblem);
      return;
    }

    if (rows.length && !batch) {
      setBatch({ kind: "job", parent: card.id, batch: uploadId(), label: "Completion files · Closure has not been requested",
        files: rows.map(row => pendingFile(row.file, row.type.trim() || row.file.name.slice(0, 80).trim())) });
      return;
    }
    if (batch && !resolved) return;
    setIsSubmitting(true);
    try {
      const closureForm = new FormData();
      closureForm.set("work_order_id", card.id);
      closureForm.set("note", note.trim());
      closureForm.set("work_completed_at", workCompleted);
      const closureResult = await requestJobCardClosureModalAction(null, closureForm);

      if (!closureResult?.ok) {
        setSubmitError(closureResult?.error ?? "Failed to request closure.");
        return;
      }

      dispatchActionToast({
        tone: "success",
        title: "Closure request submitted.",
        description: "Waiting for Manager approval.",
      });
      onClose();
      router.refresh();
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <LargeFormModal title="Request Job Card Closure" subtitle="Submit completed work for Manager approval." onClose={onClose}>
      <div className="space-y-4">
        {/* Job Card summary */}
        <div className="rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-black text-[#111827]">{card.workOrderNumber ?? "Job Card"}</p>
            <StatusBadge label={card.displayStatus} tone={card.displayStatusTone} />
          </div>
          <p className="mt-1 text-xs text-[#4B5563]">{card.assetLabel ?? "No asset linked"}</p>
          <p className="mt-0.5 text-xs text-[#374151]">{card.issue}</p>
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-[#6B7280] sm:grid-cols-3">
            <span>Workers: <strong className="text-[#111827]">{countedWorkers(card.laborSummary.workers).length}</strong></span>
            <span>Materials: <strong className="text-[#111827]">{card.materialsChip.label}</strong></span>
            <span>Work time: <strong className="text-[#111827]">{card.workTimeChip.label}</strong></span>
          </div>
        </div>

        {/* Manual Worker Time Entry — small worker-time summary */}
        {time ? (
          <div className="rounded-md border border-[#E5E7EB] p-3" aria-label="Worker time">
            <p className="mb-1.5 text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Worker Time</p>
            <dl className="grid grid-cols-1 gap-x-3 gap-y-1 text-xs sm:grid-cols-3">
              <div>
                <dt className="text-[#6B7280]">Timer recorded</dt>
                <dd className="text-sm font-bold text-[#111827]">{formatDurationMinutes(time.automaticMinutes)}</dd>
              </div>
              <div>
                <dt className="text-[#6B7280]">Manually entered</dt>
                <dd className="text-sm font-bold text-[#111827]">{formatDurationMinutes(time.manualMinutes)}</dd>
              </div>
              <div>
                <dt className="text-[#6B7280]">Older entries waiting</dt>
                <dd className={`text-sm font-bold ${pendingTime ? "text-amber-700" : "text-[#111827]"}`}>
                  {time.pendingManualEntries} manual · {time.pendingCorrections} {time.pendingCorrections === 1 ? "correction" : "corrections"}
                </dd>
              </div>
            </dl>
            {pendingTime > 0 ? (
              <p className="mt-2 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs font-semibold text-amber-800">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                An older worker time entry is waiting for the Manager&apos;s decision. The Manager must approve or reject it before closure can be requested.
              </p>
            ) : null}
          </div>
        ) : null}

        {/* Readiness checklist / blockers */}
        <div className="rounded-md border border-[#E5E7EB] p-3">
          <p className="mb-2 text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Closure Readiness</p>
          <ul className="space-y-1.5">
            <ChecklistRow ok={materialsReady} label={materialsNotRequired ? "No materials required (confirmed)" : "Materials completed"} />
            <ChecklistRow ok={allWorkersFinished} label={workersNotRequired ? "No workers required (confirmed)" : "All workers finished"} />
            <ChecklistRow ok={pendingTime === 0} label="No older worker time waiting for the Manager" />
          </ul>
          {/* Task 9 — named, specific worker call-outs (not just the generic
              blockers line below) so a Manager/Data Entry knows exactly who
              still needs to finish, not just that "something" blocks it. */}
          {workersCheck.pausedWorkers.length > 0 ? (
            <div className="mt-2.5 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs font-semibold text-amber-800">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                Worker paused: {workersCheck.pausedWorkers.map((w) => w.workerName).join(", ")}. Finish work before requesting closure.
              </span>
            </div>
          ) : null}
          {workersCheck.workingWorkers.length > 0 ? (
            <div className="mt-2.5 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs font-semibold text-amber-800">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                Worker still working: {workersCheck.workingWorkers.map((w) => w.workerName).join(", ")}. Pause or finish work before requesting closure.
              </span>
            </div>
          ) : null}
          {workersCheck.notStartedWorkers.length > 0 ? (
            <div className="mt-2.5 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs font-semibold text-amber-800">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                Worker not started: {workersCheck.notStartedWorkers.map((w) => w.workerName).join(", ")}. Finish or remove this assignment before requesting closure.
              </span>
            </div>
          ) : null}
          {!isReady && blockers.length > 0 && workersCheck.ready ? (
            <div className="mt-2.5 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs font-semibold text-amber-800">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{blockers.join(" · ")}</span>
            </div>
          ) : null}
        </div>

        {/* Worker time cannot prove when the work finished (No Workers
            Required, or manual time without a clock time). Starts with the
            saved time; otherwise the current Kuwait time only for a Job Card
            opened today, else empty. Blank leaves Elapsed Time Not recorded. */}
        {card.timing?.needsCompletionEntry ? (
          <div>
            <label htmlFor="closure-work-completed" className={lbl}>
              Work Completed date and time (optional)
            </label>
            <input
              id="closure-work-completed"
              type="datetime-local"
              value={workCompleted}
              onChange={(e) => setWorkCompleted(e.target.value)}
              className={inp}
              disabled={isSubmitting}
            />
            <p className="mt-1 text-[11px] text-[#6B7280]">{workCompletedHelpText}</p>
          </div>
        ) : null}

        {/* Unit 10F.6B, Task 1 — completion note is optional. */}
        <div>
          <label htmlFor="closure-note" className={lbl}>
            Completion note / remarks (optional)
          </label>
          <textarea
            id="closure-note"
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Add remarks about completed work, if needed."
            className={`${inp} resize-none`}
            disabled={isSubmitting}
          />
          <p className="mt-1 text-[11px] text-[#9CA3AF]">Optional. Add remarks if needed.</p>
        </div>

        <div>
          {batch ? <UploadQueue batch={batch} onResolved={setResolved} /> :
          <AttachmentUploadFields mode="closure" suggestions={CLOSURE_ATTACHMENT_SUGGESTIONS}
            disabled={isSubmitting} onChange={setRows} onChecking={setChecking} />}
          {invalidType && <p role="alert" className="text-sm text-red-700">Use at least two characters for the attachment type or leave it blank.</p>}
        </div>

        {pending && <p role="status">Resolve the interrupted attachments before requesting closure.</p>}
        {submitError && (
          <div className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <span>{submitError}</span>
          </div>
        )}

        <div className="flex items-center gap-2 border-t border-[#F3F4F6] pt-4">
          <button
            type="button"
            onClick={handleSubmit}
            disabled={pending || !isReady || (!!batch && !resolved) || checking || invalidType || isSubmitting}
            className="flex flex-1 items-center justify-center gap-2 rounded-md bg-[#ED1C24] py-2.5 text-sm font-bold text-white transition hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {isSubmitting ? "Requesting…" : rows.length && !batch ? "Upload files before closure" : "Request Closure"}
          </button>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="rounded-md border border-[#E5E7EB] bg-white px-4 py-2.5 text-sm font-bold text-[#4B5563] transition hover:bg-gray-50"
          >
            Cancel
          </button>
        </div>
      </div>
    </LargeFormModal>
  );
}
