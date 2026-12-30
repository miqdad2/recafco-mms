import Link from "next/link";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronRight,
  Clock,
  Hourglass,
  PackageSearch,
  PackageX,
  PauseCircle,
  Pencil,
  PlayCircle,
  Printer,
  Users,
  type LucideIcon,
} from "lucide-react";

import { StatusBadge } from "@/components/ui/status-badge";
import { WorkerSessionRow } from "@/components/work-orders/worker-session-row";
import { jobCardDateText } from "@/components/work-orders/job-card-dates-section";
import { JobCardTimeDetails, WorkerHoursSummary } from "@/components/work-orders/job-card-time-details";
import type { JobCardDates } from "@/lib/work-orders/job-card-dates";
import type { JobCardTiming } from "@/lib/work-orders/job-card-timing";
import { NOT_ENTERED } from "@/lib/work-orders/job-card-edit";
import { ReviewApproveClosureButton } from "@/components/work-orders/review-approve-closure-button";
import type { WorkOrderLaborSummary } from "@/lib/work-orders/work-session-totals";
import type { MaterialFulfillment } from "@/lib/work-orders/material-fulfillment";
// No-Confusion Material + Status Panel Unit 10G.56: the exact same pure
// state-derivation function the real closure guard (Unit 10G.53) already
// uses server-side, called here against the same laborSummary.workers data
// already on the card — never a re-guess from rendered text.
import { deriveSimpleWorkerState } from "@/lib/work-orders/hours-variance";
import { countedWorkers, supervisorsFirst, type RequirementConfirmation, type RequirementState } from "@/lib/work-orders/closure-readiness";
import { REQUEST_FOR_JOB_LABEL, stockNeedText } from "@/lib/work-orders/stock-need";
import { NotRequiredButton, NotRequiredNote } from "@/components/work-orders/requirement-not-required";
import { formatKuwaitDateTime } from "@/lib/format/kuwait-time";
import type { HoursReviewBadge } from "@/lib/work-orders/hours-review";

// Daily Activity Compact Control Board Unit 9C, polished in Final UI Polish
// Unit 9D.
//
// Two surfaces live here:
//  - DailyActivityListRow — a compact, low-height row for the left list.
//    Identity + a soft state-colored background/border and one color-matched
//    action line (Status Color Cards Unit 10G.55 — replaced the previous
//    white card + up to three mini chips). No worker controls, no buttons —
//    clicking it just selects the Job Card.
//  - DailyActivitySelectedPanel — the full control surface (Next Action,
//    worker session controls, materials/closure mini-sections, footer
//    actions), rendered ONCE, for whichever single Job Card is selected.
// Rendering full WorkerSessionRow controls for every one of up to 50 Job
// Cards was what made the old page so tall (Unit 9C) — this split keeps
// that to one card at a time. Unit 9D tightens spacing further and (Task 2)
// makes the selected state read as "this is what you're looking at," not
// "this is a problem."

export type DailyActivityChip = { label: string; tone: "green" | "amber" | "red" | "blue" | "gray" };
export type DailyActivityNextAction = { message: string; buttonLabel: string | null; href: string | null };

// Mirrors app/(dashboard)/maintenance/daily-activity/page.tsx's own
// PriorityBucket union exactly (kept in sync manually, same convention as
// the role-slug checks duplicated elsewhere in this app) — used only to
// pick the list row's left accent color. Unit 10G.54 added "waiting-approval";
// Daily Activity Status Accuracy Unit added "closed" (Closed Today filter).
type PriorityBucket = "working" | "paused" | "materials" | "closure" | "waiting-approval" | "assigned-idle" | "unassigned" | "closed";

export type DailyActivityCardData = {
  id: string;
  workOrderNumber: string | null;
  status: string;
  displayStatus: string;
  displayStatusTone: "green" | "amber" | "red" | "blue" | "gray";
  // Daily Activity Status Accuracy Unit, Issue 4: one short plain-language
  // sentence for displayStatus (e.g. "Work has been paused.").
  statusDescription: string;
  isUnusualActiveSession: boolean;
  assetLabel: string | null;
  issue: string;
  createdLabel: string;
  // Daily Activity New Job Card Visibility and Timestamp Polish Unit 10F.5,
  // Task 2: true for the first 60 minutes after creation — drives the list
  // row's "NEW" badge only, not a workflow/status concept.
  isNewJobCard: boolean;
  workTeam: string | null;
  assignmentChip: DailyActivityChip;
  materialsChip: DailyActivityChip;
  workTimeChip: DailyActivityChip;
  closureChip: DailyActivityChip;
  closureReasons: string[];
  materialAlert: string | null;
  materialsActionLabel: string;
  /** What the open Materials Request needs when it is not simply "process" or "receive" (returned, corrected, or a mistake). */
  requestNote: string | null;
  materialsActionHref: string;
  // Unified Material Processing Flow Unit 10G.23 (replaces Unit 10D's
  // separate issue/receive modal-action split): true when the primary
  // materials action (both the Next Action button and the Materials
  // mini-section button, whichever one shows it) should open the one
  // Process Materials modal instead of navigating to materialsActionHref.
  // false means the existing navigation behavior is unchanged (e.g. "View
  // Materials" when there's no work_order_required_parts tracking yet, or
  // "Materials Completed").
  showProcessMaterials: boolean;
  materialsTotals: { required: number; issued: number; remaining: number };
  // Manual materials / outside services on the Job Card (not Inventory
  // items, so not in the totals or lines below — only used for wording).
  manualRequirementCount?: number;
  // Unit 10G.14, Task 4 — per-line Required/Available/Issued/Status, shown
  // under the totals line so each material's own state is clear (e.g. one
  // line "Ready to Issue" and another "Needs Receiving" on the same Job
  // Card) instead of only the summed totals across every line.
  fulfillment: MaterialFulfillment[];
  priorityBucket: PriorityBucket;
  priorityLabel: string;
  nextAction: DailyActivityNextAction;
  showAssignWorkers: boolean;
  canEditTeam: boolean;
  showRequestClosure: boolean;
  // Daily Activity Manager Closure Request Review Action: true only when
  // this Job Card's real status is Closure Requested AND the viewer is a
  // Manager/Super Admin (the same role check the closure review/approve
  // backend enforces) — computed server-side in page.tsx, never guessed
  // from label text here.
  showReviewClosure: boolean;
  laborSummary: WorkOrderLaborSummary;
  canManageSessions: boolean;
  isManager: boolean;
  canViewCosts: boolean;
  detailHref: string;
  // Estimated Work Hours for Job Cards and Workers Unit 10G.13, Task 7.
  estimatedHours: number | null;
  // Manual Worker Time Entry — minutes by source and entries waiting for the
  // Manager (never money), lifecycle dates, and whether this viewer may
  // enter time manually (Data Entry; server re-checks).
  timeSummary: {
    automaticMinutes: number;
    manualMinutes: number;
    correctedPeriods: number;
    pendingManualEntries: number;
    pendingCorrections: number;
    pendingByAssignment: Record<string, { start: string; end: string; minutes: number }[]>;
    manualMinutesByAssignment: Record<string, number>;
    hoursReviewByAssignment?: Record<string, HoursReviewBadge>;
  } | null;
  dates: JobCardDates | null;
  timing: JobCardTiming | null;
  canRequestManualTime: boolean;
  // Date of order and the typed Job Card Start / End Date, already formatted
  // ("Not entered" when blank) — not worker time.
  requestDates: { dateOfOrder: string; start: string; end: string };
  // work_orders.manage and the Job Card is still editable (closure not yet
  // requested). The edit page and its save action re-check both.
  canEditJobCard: boolean;
  // Manual materials / outside services on the Job Card, by name.
  manualLines: { id: string; description: string; quantity: number; unit: string }[];
  // Edit Job Card, coming back here with the same filters.
  editHref: string;
  // The Job Card's open Materials Request: number, status and what comes next.
  openRequest: { number: string | null; statusLabel: string; href: string; next: string | null } | null;
  // Workers / materials: present, confirmed not required, or missing
  // (lib/work-orders/closure-readiness.ts checkClosureRequirements — same
  // rule as the closure guard). addMaterialsHref is the existing Job Card
  // Materials Request form, null without permission or once closure is
  // requested; canConfirmNotRequired gates the Not Required buttons.
  requirements: {
    workers: RequirementState;
    materials: RequirementState;
    workersConfirmation: RequirementConfirmation | null;
    materialsConfirmation: RequirementConfirmation | null;
    canConfirmNotRequired: boolean;
    addMaterialsHref: string | null;
    // The Job Card Materials Request form: asks for supply for this job.
    requestMaterialsHref: string | null;
  };
  // Needs My Action: the one action this viewer can take here
  // (lib/work-orders/daily-activity-my-action.ts), null when none.
  myActionMessage: string | null;
  // The Manager returned the last closure request for correction — their
  // remarks, until closure is requested again.
  closureReturn: { remarks: string | null; byName: string | null; at: string } | null;
};

// Anchor target inside the panel that the Next Action button scrolls to for
// the Paused/Not-Started cases (Task 7) — same panel, so this is a plain
// same-page hash link, not a new route. Exported so page.tsx's nextAction
// computation can build the exact matching href instead of duplicating the
// literal string.
export const WORKERS_SECTION_ID = "daily-activity-workers";
// Unit 10G.56, Task 5/9: same purpose as WORKERS_SECTION_ID above, for the
// "View Materials" quick link in the new Status Summary/Next Action guidance
// to jump straight to the existing Materials mini-section below it.
export const MATERIALS_SECTION_ID = "daily-activity-materials";

// Daily Activity Status Color Cards Unit 10G.55, Task 1/2/6.
//
// One soft, professional solid background per operational state, keyed off
// the exact same `priorityBucket` that already drives this page's sort
// order and Next Action ladder (app/(dashboard)/maintenance/daily-activity/
// page.tsx) — the established single source of truth for "the one most
// important thing about this card right now," so card color, list sort
// order, and the Next Action panel can never disagree about which state a
// card is in. A card that happens to satisfy two criteria at once (e.g.
// materials still pending while a worker is already actively working it)
// colors for whichever one that same ladder already ranks first — Working
// still outranks Materials Pending here exactly as it already did for
// sorting before this unit, so a green "someone's already on it" card
// showing up under the Materials Pending filter is accurate, not a bug.
//
// Each entry pairs a bg-*-50 (soft) with a full-strength left border and a
// -800/-700 label text color in the SAME hue — the left border and colored
// text are the color-blind-safe second signal Task 6 asks for ("red/green
// is not the only signal"), and every -50 background stays light enough
// that this file's existing gray/near-black text colors (asset/issue/
// created lines) keep their contrast unchanged.
type PriorityCardStyle = { bg: string; hoverBg: string; borderLeft: string; label: string };
const PRIORITY_CARD_STYLE: Record<PriorityBucket, PriorityCardStyle> = {
  working:            { bg: "bg-green-50",  hoverBg: "hover:bg-green-100",  borderLeft: "border-l-[#16A34A]", label: "text-green-800" },
  paused:             { bg: "bg-amber-50",  hoverBg: "hover:bg-amber-100",  borderLeft: "border-l-[#F59E0B]", label: "text-amber-800" },
  materials:          { bg: "bg-red-50",    hoverBg: "hover:bg-red-100",    borderLeft: "border-l-[#DC2626]", label: "text-red-800" },
  // "Ready for Closure" — soft blue/green (teal), distinct from both pure
  // green (Working) and pure blue (the neutral/default state below).
  closure:            { bg: "bg-teal-50",   hoverBg: "hover:bg-teal-100",   borderLeft: "border-l-[#0D9488]", label: "text-teal-800" },
  // "Waiting Manager Approval" — yellow, distinct enough from Paused's
  // amber/orange once paired with its own left border and label text.
  "waiting-approval": { bg: "bg-yellow-50", hoverBg: "hover:bg-yellow-100", borderLeft: "border-l-[#EAB308]", label: "text-yellow-800" },
  "assigned-idle":    { bg: "bg-slate-50",  hoverBg: "hover:bg-slate-100",  borderLeft: "border-l-[#94A3B8]", label: "text-slate-700" },
  // "Needs Assignment" / default — white with a light blue accent, same
  // neutral treatment this page has always used for "nothing urgent yet."
  unassigned:         { bg: "bg-white",     hoverBg: "hover:bg-blue-50",    borderLeft: "border-l-[#93C5FD]", label: "text-blue-700" },
  closed:             { bg: "bg-gray-50",   hoverBg: "hover:bg-gray-100",   borderLeft: "border-l-[#64748B]", label: "text-slate-700" },
};

// Job Card Card UI Polish Unit 10G.55A, Task 3/4: one small, already-
// available lucide-react icon per state, paired with the action line — no
// new dependency, just icons this project already ships. Chosen to be
// visually distinct from each other and from the unrelated AlertTriangle
// already used elsewhere on this row for "unusual active session".
const PRIORITY_ICON: Record<PriorityBucket, LucideIcon> = {
  working: PlayCircle,
  paused: PauseCircle,
  materials: PackageX,
  closure: CheckCircle2,
  "waiting-approval": Hourglass,
  "assigned-idle": Clock,
  unassigned: Users,
  closed: Archive,
};

const chipToneClass: Record<DailyActivityChip["tone"], string> = {
  green: "border-green-200 bg-green-50 text-green-700",
  amber: "border-amber-200 bg-amber-50 text-amber-700",
  red: "border-red-200 bg-red-50 text-red-700",
  blue: "border-blue-200 bg-blue-50 text-blue-700",
  gray: "border-gray-200 bg-gray-50 text-gray-700",
};

// A tiny status badge for the list row header line — StatusBadge itself is
// a bit tall (px-2.5 py-1) for a row this short, so the list row uses this
// smaller sibling instead; the panel header keeps the full-size StatusBadge.
function TinyStatusBadge({ label, tone }: DailyActivityChip) {
  return (
    <span className={`inline-flex shrink-0 items-center rounded border px-1 py-0.5 text-[9px] font-bold leading-none ${chipToneClass[tone]}`}>
      {label}
    </span>
  );
}

// Daily Activity New Job Card Visibility and Timestamp Polish Unit 10F.5,
// Task 2: always blue, never red — a "new" Job Card is informational, not a
// problem. `animate-pulse` is Tailwind's built-in calm opacity fade (not a
// blink), applied only to this small badge, never the whole card; it stops
// being rendered at all once isNewJobCard turns false (60 minutes, Task 2),
// which is what actually "stops" it — the CSS animation itself doesn't need
// its own timer.
function NewBadge() {
  return (
    <span className="inline-flex shrink-0 animate-pulse items-center rounded border border-blue-300 bg-blue-100 px-1 py-0.5 text-[9px] font-black leading-none text-blue-700">
      NEW
    </span>
  );
}

// ── Left list row (Task 1/2/3) ──────────────────────────────────────────────

export function DailyActivityListRow({
  card,
  isSelected,
  onSelect,
}: {
  card: DailyActivityCardData;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const style = PRIORITY_CARD_STYLE[card.priorityBucket];
  const ActionIcon = PRIORITY_ICON[card.priorityBucket];

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={isSelected}
      // Job Card Card UI Polish Unit 10G.55A, Task 2/5: rounded-lg (was -md)
      // + a full subtle border all around (not just the ring) + a resting
      // shadow-sm read as a real card, not a flat colored rectangle; the
      // left accent border stays the strong, full-color one from Unit
      // 10G.55. Selected keeps this exact background/border (never flips to
      // plain white/blue) and layers a thicker blue ring + deeper shadow on
      // top — obvious regardless of which state color the card already is.
      // Hover (not selected) is a one-step-darker same-hue shade plus a
      // slightly deeper shadow, never a flat gray swap.
      className={`block w-full min-w-0 rounded-lg border border-black/5 border-l-4 p-2.5 text-left shadow-sm transition ${style.bg} ${style.borderLeft} ${
        isSelected ? "shadow-md ring-2 ring-[#2563EB]" : `hover:shadow-md ${style.hoverBg}`
      }`}
    >
      {/* Top row — Job Card number (bold, left) + main status badge (right),
          neatly aligned (Task 1/6). min-w-0 + flex-1 + truncate on the
          number is what actually lets it shrink/truncate before the badge
          ever does on a narrow screen (Task 7) — the badge itself is
          shrink-0 so it never gets squeezed into overflow or wrapping. */}
      <div className="flex min-w-0 items-center justify-between gap-1.5">
        <span className="min-w-0 flex-1 truncate text-[13px] font-black leading-tight text-[#111827]">
          {card.workOrderNumber ?? "Job Card"}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {card.isUnusualActiveSession ? <AlertTriangle className="h-3 w-3 text-amber-600" aria-hidden="true" /> : null}
          {card.isNewJobCard ? <NewBadge /> : null}
          <TinyStatusBadge label={card.displayStatus} tone={card.displayStatusTone} />
        </div>
      </div>

      {/* Second row — asset code/name (Task 1/6: readable but secondary; at
          most one line, never wraps). */}
      <p className="mt-1 truncate text-[11px] text-[#6B7280]">{card.assetLabel ?? "No asset linked"}</p>

      {/* Third row — complaint/problem, one line max (Task 1/6/7). */}
      <p className="mt-0.5 line-clamp-1 text-[11px] text-[#374151]">
        <span className="font-semibold text-[#4B5563]">Issue: </span>
        {card.issue}
      </p>

      {/* Needs My Action — one short line naming what this viewer should do
          next (only when there is something they can do). */}
      {card.myActionMessage ? (
        <p className="mt-1 flex min-w-0 items-center gap-1 text-[11px] font-bold text-[#B91C1C]">
          <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">{card.myActionMessage}</span>
        </p>
      ) : null}

      {/* Bottom action row — Task 1/2/3/4: the one clear, icon-paired,
          color-matched action/status line (card.priorityLabel — computed
          once in page.tsx from the same priorityBucket the card's
          background/border already use, so text, icon, and color can never
          disagree). A hairline top rule gives it its own "footer band"
          instead of just being one more paragraph in the stack — this is
          deliberately the strongest text on the card after the Job Card
          number (Task 6), and the ONLY extra "badge-strength" signal here —
          Task 2's "avoid too many badges." Truncates rather than wraps so a
          long sentence (e.g. "Worker paused - resume or finish work") can
          never cause horizontal overflow on a narrow screen (Task 7). */}
      <div className={`mt-1.5 flex min-w-0 items-center gap-1.5 border-t border-black/10 pt-1.5 ${style.label}`}>
        <ActionIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate text-xs font-extrabold">{card.priorityLabel}</span>
      </div>

      {/* Footer — created date/time, small and muted (Task 1/6). */}
      <p className="mt-1 truncate text-[11px] font-semibold text-[#4B5563]">
        <span className="font-bold text-[#374151]">Entered into System:</span> {card.createdLabel}
      </p>
    </button>
  );
}

// ── Status Summary + Next Action guidance (No-Confusion Material + Status
//    Panel Unit 10G.56) ───────────────────────────────────────────────────
//
// Everything below is derived purely from fields already on `card` — no new
// data, no re-query, nothing parsed from rendered text. Task 12: only the
// plain words the business asked for (Job Card, Materials, Workers,
// Finished, Waiting for Manager approval, Ready for closure, Not ready) —
// never "work_order", "session", "workflow instance", or a raw status code.

type SummaryTone = "green" | "amber" | "red" | "blue" | "gray";
const SUMMARY_TONE_CLASS: Record<SummaryTone, string> = {
  green: "border-green-200 bg-green-50 text-green-800",
  amber: "border-amber-200 bg-amber-50 text-amber-800",
  red: "border-red-200 bg-red-50 text-red-800",
  blue: "border-blue-200 bg-blue-50 text-blue-800",
  gray: "border-gray-200 bg-gray-50 text-gray-700",
};

// Task 5/6/9 — when `href` is given, the whole row IS the "View Materials"/
// "View Workers" action (a plain same-page anchor scroll to the existing
// mini-section below, via MATERIALS_SECTION_ID/WORKERS_SECTION_ID — no new
// modal, no duplicate material/worker logic). The trailing chevron is the
// only extra affordance; the row's own icon/value/detail are unchanged
// either way, so clicking to "view" never looks different from just reading it.
function StatusSummaryRow({
  icon: Icon,
  label,
  value,
  detail,
  tone,
  href,
  linkLabel,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  detail?: string | null;
  tone: SummaryTone;
  href?: string;
  linkLabel?: string;
}) {
  const inner = (
    <>
      <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-[9px] font-black uppercase leading-none tracking-wide opacity-70">{label}</p>
        <p className="mt-0.5 truncate text-xs font-black leading-tight">{value}</p>
        {detail ? <p className="mt-0.5 truncate text-[10px] font-semibold leading-tight opacity-80">{detail}</p> : null}
      </div>
      {href ? <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-50" aria-hidden="true" /> : null}
    </>
  );
  const className = `flex min-w-0 items-start gap-2 rounded-md border px-2.5 py-2 ${SUMMARY_TONE_CLASS[tone]}`;

  if (href) {
    return (
      <Link href={href} aria-label={linkLabel} className={`${className} transition hover:opacity-90`}>
        {inner}
      </Link>
    );
  }
  return <div className={className}>{inner}</div>;
}

// Task 2 — reuses card.materialsChip (the exact same value the existing
// Materials mini-section badge already shows) collapsed to the 3 plain
// states the business asked for, and card.materialsTotals (the same
// quantity-based Required/Issued/Remaining sum the mini-section already
// shows) for the count line — never recalculated, never a new guess.
function summarizeMaterials(card: DailyActivityCardData) {
  const state: "none" | "pending" | "completed" =
    card.materialsChip.label === "No Materials" ? "none" : card.materialsChip.label === "Materials Completed" ? "completed" : "pending";
  // "No materials required" only once that is actually confirmed — an empty
  // list on its own is "No materials added".
  const manualCount = card.manualRequirementCount ?? 0;
  const value =
    state === "none"
      ? card.requirements.materials === "not_required"
        ? "No materials required"
        : manualCount > 0
          ? "Manual entries only"
          : "No materials added"
      : state === "completed"
        ? "Materials Completed"
        : "Materials Pending";
  // required_qty/issued_qty/remaining_qty are true quantities (e.g. "10
  // bolts"), not a line count (lib/work-orders/material-fulfillment.ts) —
  // Task 2's quantity-based wording applies.
  const detail =
    card.materialsTotals.required > 0
      ? `Required ${card.materialsTotals.required} items · Issued ${card.materialsTotals.issued} · Remaining ${card.materialsTotals.remaining}`
      : state === "none" && manualCount > 0
        ? `${manualCount} manual ${manualCount === 1 ? "entry" : "entries"} — not from Inventory`
        : null;
  const icon = state === "pending" ? PackageX : PackageSearch;
  return { state, value, detail, tone: card.materialsChip.tone as SummaryTone, icon };
}

// Task 3 — counts derived from the exact same laborSummary.workers rows the
// Workers section below already renders, via the same deriveSimpleWorkerState
// the real server-side closure guard uses. Only Not Started/Working/Paused/
// Finished ever surface — no session/technical wording.
function summarizeWorkers(card: DailyActivityCardData) {
  const rows = countedWorkers(card.laborSummary.workers).map((w) => ({ state: deriveSimpleWorkerState(w.assignment_status, w.status), manual: (w.manual_minutes ?? 0) > 0 }));
  const states = rows.map((r) => r.state);
  const total = states.length;
  const working = states.filter((s) => s === "Working").length;
  const paused = states.filter((s) => s === "Paused").length;
  // Manual Time Recorded: hours saved, timer not used, not yet marked
  // finished — "Not Finished", not "not started".
  const manualNotFinished = rows.filter((r) => r.state === "Not Started" && r.manual).length;
  const notStarted = rows.filter((r) => r.state === "Not Started" && !r.manual).length;
  const finished = states.filter((s) => s === "Finished").length;

  let value: string;
  let icon: LucideIcon;
  if (total === 0) {
    value = card.requirements.workers === "not_required" ? "No workers required" : "No workers assigned";
    icon = card.requirements.workers === "not_required" ? CheckCircle2 : Users;
  } else if (working > 0) {
    value = `${working} worker${working > 1 ? "s" : ""} working`;
    icon = PlayCircle;
  } else if (paused > 0) {
    value = `${paused} worker${paused > 1 ? "s" : ""} paused`;
    icon = PauseCircle;
  } else if (notStarted > 0) {
    value = notStarted === total ? "Work not started" : `${notStarted} worker${notStarted > 1 ? "s" : ""} not started`;
    icon = Clock;
  } else if (manualNotFinished > 0) {
    value = `${manualNotFinished} worker${manualNotFinished > 1 ? "s" : ""} — manual time recorded`;
    icon = Clock;
  } else {
    value = "All workers finished";
    icon = CheckCircle2;
  }
  const detail =
    total > 0
      ? `Total ${total} · Finished ${finished} · Working ${working} · Paused ${paused} · Not started ${notStarted}${manualNotFinished ? ` · Manual, not finished ${manualNotFinished}` : ""}`
      : null;
  // card.workTimeChip.tone is the exact same tone the existing list-row/
  // panel already use for this Job Card's work-time state — reused rather
  // than a second, possibly-disagreeing color opinion.
  return { total, working, paused, notStarted, manualNotFinished, finished, value, detail, tone: card.workTimeChip.tone as SummaryTone, icon };
}

// Task 1 (#3) — plain wording for card.closureChip.label, the exact same
// value the existing Closure mini-section badge already shows.
function summarizeClosure(card: DailyActivityCardData) {
  const label = card.closureChip.label;
  const value =
    label === "Closed" ? "Closed" : label === "Requested" ? "Waiting for Manager approval" : label === "Ready" ? "Ready for closure" : "Not ready for closure";
  const icon = label === "Closed" ? CheckCircle2 : label === "Requested" ? Hourglass : label === "Ready" ? CheckCircle2 : Clock;
  return { value, tone: card.closureChip.tone as SummaryTone, icon };
}

type GuidanceButton = "materials" | "workers" | "closure";
type Guidance = { message: string; button: GuidanceButton | null; urgent: boolean };

// Task 4 — the exact 8-case priority ladder and wording, in order. Every
// condition reads an already-computed field (card.status, the materials/
// worker summaries above) — no new server logic, no re-derivation of
// anything the real backend closure guard (Unit 10G.53) doesn't already
// decide. Task 7's button-per-state table is this same ladder's `button`
// field — message and button can never point at different states because
// they come from the same branch.
function computeGuidance(
  card: DailyActivityCardData,
  materials: ReturnType<typeof summarizeMaterials>,
  workers: ReturnType<typeof summarizeWorkers>
): Guidance {
  if (card.status === "Closure Requested") {
    // A viewer who can actually review/approve gets the reviewer wording
    // (and the Review Closure & Approve button below); everyone else keeps
    // the existing "submitted, waiting" wording.
    return {
      message: card.showReviewClosure
        ? "Waiting for Manager approval. Review the closure details before approving."
        : "Waiting for Manager approval. This Job Card has been submitted for closure approval.",
      button: null,
      urgent: false,
    };
  }
  if (card.status === "Closed") {
    return { message: "Job Card closed.", button: null, urgent: false };
  }
  if (materials.state === "pending") {
    return { message: card.requestNote ?? card.materialAlert ?? "Materials are pending. Complete them before closure.", button: "materials", urgent: true };
  }
  if (workers.working > 0) {
    return { message: "Worker is currently working. Finish work before requesting closure.", button: "workers", urgent: false };
  }
  if (workers.paused > 0) {
    return { message: "Worker is paused. Resume or Finish Work before requesting closure.", button: "workers", urgent: false };
  }
  if (workers.notStarted > 0) {
    return { message: "Workers assigned. Start work when the team begins.", button: "workers", urgent: false };
  }
  if (workers.manualNotFinished > 0) {
    return { message: "Manual time is recorded. Mark Work Finished for the worker before requesting closure.", button: "workers", urgent: false };
  }
  // Empty worker / material lists are never "done": add them or confirm Not
  // Required (the rows under this message carry those buttons).
  const missingWorkers = card.requirements.workers === "missing";
  const missingMaterials = card.requirements.materials === "missing";
  if (missingWorkers || missingMaterials) {
    if (missingWorkers && !missingMaterials) {
      return { message: "No workers assigned. Assign workers or confirm that they are not required.", button: null, urgent: false };
    }
    const what = missingWorkers ? "workers or materials" : "materials";
    return {
      message: `No ${what} on this Job Card yet. Add them, or confirm they are not required, before requesting closure.`,
      button: null,
      urgent: false,
    };
  }
  if (card.closureChip.label === "Ready") {
    return { message: card.closureReturn ? "The corrections are complete. Submit this Job Card for closure again." : "Ready for closure. Submit to Manager for approval.", button: "closure", urgent: false };
  }
  return { message: "Review the Job Card details before requesting closure.", button: null, urgent: false };
}

// ── Right selected-card control panel (Task 6/7/8/9) ────────────────────────

export function DailyActivitySelectedPanel({
  card,
  canPrint,
  onProcessMaterials,
  onRequestClosure,
  onEditAssignment,
}: {
  card: DailyActivityCardData;
  canPrint: boolean;
  // Unified Material Processing Flow Unit 10G.23: opens the one Process
  // Materials modal for THIS card — only ever called when
  // card.showProcessMaterials says so (see the button rendering below).
  onProcessMaterials: () => void;
  // Daily Activity Closure Request Modal with Attachments Unit 10F.6, Task
  // 1: opens the closure request modal for THIS card instead of navigating
  // to the Job Card detail page's Closure tab — only ever called when
  // card.showRequestClosure says so (see the button rendering below).
  onRequestClosure: () => void;
  // Opens Edit Assignment over this page; never navigates.
  onEditAssignment: () => void;
}) {
  const detailHref = card.detailHref;
  // Every assigned worker gets a row with time controls — the Supervisor
  // first (no separate read-only Supervisor line). Readiness elsewhere keeps
  // countedWorkers (an overseeing Supervisor never holds up closure).
  const teamWorkers = supervisorsFirst(card.laborSummary.workers);
  const hasTeam = card.laborSummary.workers.length > 0;
  // Task 6/12 — never repeat the same click as both the panel's one primary
  // Next Action button AND a mini-section/empty-state secondary button
  // (same "one main action" rule Unit 9B's card established).
  const materialsActionIsPrimary = card.nextAction.buttonLabel === card.materialsActionLabel;
  const materialsOnClick = card.showProcessMaterials ? onProcessMaterials : null;
  const requestClosureIsPrimary = card.nextAction.buttonLabel === "Request Closure";
  // Missing workers / materials rows (Assign Workers / Add Materials / Not
  // Required) live in the Next Action box — the only place those buttons
  // show, so they are never repeated below.
  const isOpen = card.status !== "Closure Requested" && card.status !== "Closed";
  const missingWorkers = card.requirements.workers === "missing";
  const missingMaterials = card.requirements.materials === "missing";
  const notRequiredBtnClass =
    "inline-flex min-h-8 items-center justify-center rounded-md border border-[#D1D5DB] bg-white px-3.5 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50";
  // Unit 10G.56 — Status Summary + Next Action guidance, computed once per
  // render from data already on `card` (see the functions above this
  // component). materialsOnClick (above) is the same Process Materials
  // modal opener the Materials mini-section already uses — not duplicated.
  const materialsSummary = summarizeMaterials(card);
  const workersSummary = summarizeWorkers(card);
  const closureSummary = summarizeClosure(card);
  const guidance = computeGuidance(card, materialsSummary, workersSummary);
  // Edit Materials: this Job Card's Materials tab. One button, beside Process
  // Materials wherever that is; an empty card has Add Materials instead, and a
  // returned request's Correct Job Card already opens the same tab.
  const editMaterialsHref = isOpen && !missingMaterials && card.materialsActionHref !== card.requirements.addMaterialsHref ? card.requirements.addMaterialsHref : null;
  const editMaterialsInNextAction = editMaterialsHref !== null && guidance.button === "materials";
  // Each message about the materials is said once: not again when Next Action has it.
  const saidInNextAction = (text: string | null | undefined) => text === guidance.message;
  const guidanceBtnClass = `inline-flex min-h-8 items-center justify-center gap-1 rounded-md px-3.5 py-1.5 text-xs font-bold text-white transition ${
    guidance.urgent ? "bg-[#ED1C24] hover:bg-[#c8181e]" : "bg-[#2563EB] hover:bg-blue-700"
  }`;

  return (
    <section className="rounded-lg border border-[#DDE2EA] bg-white p-3 shadow-sm sm:p-4">
      {/* Task 6 — small "Selected Job Card" label above the header. */}
      <p className="text-[10px] font-black uppercase tracking-wide text-[#9CA3AF]">Selected Job Card</p>

      {/* Header */}
      <div className="mt-1 flex flex-wrap items-start justify-between gap-2 border-b border-[#EEF2F6] pb-2.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={detailHref} className="text-base font-black text-[#111827] hover:text-[#ED1C24] hover:underline">
              {card.workOrderNumber ?? "Job Card"}
            </Link>
            <StatusBadge label={card.displayStatus} tone={card.displayStatusTone} />
            {/* Task 6 — reinforces "this is the new Job Card I just
                selected," the same badge/condition as the list row. */}
            {card.isNewJobCard ? <NewBadge /> : null}
            {card.isUnusualActiveSession ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-black text-amber-800">
                <AlertTriangle className="h-3 w-3" aria-hidden="true" /> Active work session
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs font-semibold text-[#4B5563]">{card.statusDescription}</p>
          <p className="mt-1 text-sm text-[#374151]">{card.issue}</p>
          {/* Task 6 — "Entered into System: Today, 1:55 PM" in the selected panel header. */}
          <p className="mt-0.5 text-xs text-[#6B7280]">
            {card.assetLabel ?? "No asset linked"} · Entered into System: {card.createdLabel}
            {card.workTeam ? ` · ${card.workTeam}` : ""}
          </p>
        </div>
      </div>

      {/* Job Card Time Details — same calculation as the detail page, print
          and Closure Review (job-card-timing.ts), Kuwait time. */}
      {card.timing ? (
        <div className="mt-2.5">
          <JobCardTimeDetails timing={card.timing} />
        </div>
      ) : null}
      {/* Date of order and the Job Card Start / End Date typed by Data Entry. */}
      <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[#6B7280]">
        <div className="flex gap-1">
          <dt>Date of order:</dt>
          <dd className="font-semibold text-[#111827]">{card.requestDates.dateOfOrder}</dd>
        </div>
        {card.dates ? (
          <div className="flex gap-1">
            <dt>Work Started:</dt>
            <dd className="font-semibold text-[#111827]">{jobCardDateText(card.dates.workStart)}</dd>
          </div>
        ) : null}
        <div className="flex gap-1">
          <dt>Job Card Open Date:</dt>
          <dd className={`font-semibold ${card.requestDates.start === NOT_ENTERED ? "text-[#9CA3AF]" : "text-[#111827]"}`}>{card.requestDates.start}</dd>
        </div>
        <div className="flex gap-1">
          <dt>Job Card Closed Date:</dt>
          <dd className={`font-semibold ${card.requestDates.end === NOT_ENTERED ? "text-[#9CA3AF]" : "text-[#111827]"}`}>{card.requestDates.end}</dd>
        </div>
      </dl>
      {card.closureReturn ? (
        // The Manager's Return for Correction remarks — what to fix before
        // requesting closure again.
        <div role="status" className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <p className="font-bold">
            Closure returned for correction{card.closureReturn.byName ? ` by ${card.closureReturn.byName}` : ""} on{" "}
            {formatKuwaitDateTime(card.closureReturn.at)}
          </p>
          {card.closureReturn.remarks ? <p className="mt-0.5 whitespace-pre-line">{card.closureReturn.remarks}</p> : null}
          {card.canEditJobCard ? (
            <Link
              href={(missingMaterials || card.requestNote ? card.requirements.addMaterialsHref : null) ?? card.editHref}
              className="mt-2 inline-flex min-h-11 items-center gap-1 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white hover:bg-[#c8181e]"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Correct Job Card
            </Link>
          ) : null}
        </div>
      ) : null}
      {card.timeSummary && card.timeSummary.pendingManualEntries + card.timeSummary.pendingCorrections > 0 ? (
        <p role="status" className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">
          Older worker time waiting for the Manager&apos;s decision: {card.timeSummary.pendingManualEntries} manual{" "}
          {card.timeSummary.pendingManualEntries === 1 ? "entry" : "entries"}, {card.timeSummary.pendingCorrections}{" "}
          {card.timeSummary.pendingCorrections === 1 ? "correction" : "corrections"}. It is not counted until approved, and closure waits for it.
          {card.isManager ? (
            <Link href={`${detailHref}?tab=assignment`} className="ml-1 underline">
              Review in Job Card
            </Link>
          ) : null}
        </p>
      ) : null}

      {/* No-Confusion Material + Status Panel Unit 10G.56, Task 1/8 — Status
          Summary: 3 compact rows answering "materials completed or
          pending," "workers not started/working/paused/finished," and "is
          closure allowed" at a glance, before the user reads anything else.
          Each row's color reuses the exact tone the matching mini-section
          badge below already carries (materialsChip/workTimeChip/
          closureChip) — never a second, possibly-disagreeing opinion. */}
      <div className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-3">
        <StatusSummaryRow
          icon={materialsSummary.icon}
          label="Materials"
          value={materialsSummary.value}
          detail={materialsSummary.detail}
          tone={materialsSummary.tone}
          href={`#${MATERIALS_SECTION_ID}`}
          linkLabel="View Materials"
        />
        <StatusSummaryRow
          icon={workersSummary.icon}
          label="Workers"
          value={workersSummary.value}
          detail={workersSummary.detail}
          tone={workersSummary.tone}
          href={`#${WORKERS_SECTION_ID}`}
          linkLabel="View Workers"
        />
        <StatusSummaryRow icon={closureSummary.icon} label="Closure" value={closureSummary.value} tone={closureSummary.tone} />
      </div>

      {/* Task 4/7 — Next Action: the one clear instruction (exact wording
          per state), plus only the buttons that make sense right now —
          the contextual action the ladder above points at (if any), always
          followed/preceded by "Open Job Card" exactly as each of the
          task's own worked examples order them, plus Print once this Job
          Card is Closure Requested/Closed and the viewer already has print
          permission. Red accent stays reserved for the one genuinely
          urgent case (materials pending). */}
      <div className={`mt-2 rounded-md border-l-4 p-2.5 ${guidance.urgent ? "border-[#ED1C24] bg-red-50/50" : "border-[#2563EB] bg-blue-50/40"}`}>
        <p className={`text-[10px] font-black uppercase tracking-wide ${guidance.urgent ? "text-[#B91C1C]" : "text-[#1D4ED8]"}`}>
          Next Action
        </p>
        <p className="mt-0.5 text-sm font-semibold text-[#111827]">{guidance.message}</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {guidance.button === "materials" ? (
            // Task 5 — same Process Materials modal / materialsActionHref
            // the Materials mini-section below already uses; no duplicate
            // material-processing logic.
            materialsOnClick ? (
              <button type="button" onClick={materialsOnClick} className={guidanceBtnClass}>
                <PackageSearch className="h-3.5 w-3.5" aria-hidden="true" /> {card.materialsActionLabel}
              </button>
            ) : (
              <Link href={card.materialsActionHref} className={guidanceBtnClass}>
                <PackageSearch className="h-3.5 w-3.5" aria-hidden="true" /> {card.materialsActionLabel}
              </Link>
            )
          ) : null}
          {editMaterialsInNextAction ? (
            <Link
              href={editMaterialsHref}
              className="inline-flex min-h-8 items-center justify-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-3.5 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Edit Materials
            </Link>
          ) : null}
          {guidance.button === "workers" ? (
            // Task 6 — a plain scroll link to the existing Workers section
            // below; no new modal, no change to worker timer actions.
            <Link href={`#${WORKERS_SECTION_ID}`} className={guidanceBtnClass}>
              <Users className="h-3.5 w-3.5" aria-hidden="true" /> View Workers
            </Link>
          ) : null}
          {guidance.button === "closure" && card.showRequestClosure ? (
            // Task 7 — only rendered when card.showRequestClosure already
            // says this Job Card is actually ready AND this viewer has
            // permission — same gate/action the Closure mini-section below
            // already uses.
            <button type="button" onClick={onRequestClosure} className={guidanceBtnClass}>
              {card.closureReturn ? "Submit for Closure Again" : "Request Closure"}
            </button>
          ) : null}
          {card.showReviewClosure ? (
            // Opens the existing ClosureReviewModal (same component and
            // approve action as the dashboard and Job Card detail page) and
            // router.refresh()es this page after approval — no closure
            // logic lives here. key resets its open state if the selected
            // Job Card changes.
            <ReviewApproveClosureButton
              key={card.id}
              workOrderId={card.id}
              label="Review Closure & Approve"
              loadErrorMessage="Closure review could not be loaded. Please try again or open the Job Card."
              className={guidanceBtnClass}
            />
          ) : null}
          <Link
            href={detailHref}
            className="inline-flex min-h-8 items-center justify-center rounded-md border border-[#E5E7EB] bg-white px-3.5 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
          >
            Open Job Card
          </Link>
          {card.canEditJobCard ? (
            <Link
              href={card.editHref}
              className="inline-flex min-h-8 items-center justify-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-3.5 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Edit Job Card
            </Link>
          ) : null}
          {(card.status === "Closure Requested" || card.status === "Closed") && canPrint ? (
            <Link
              href={`${detailHref}/print`}
              className="inline-flex min-h-8 items-center justify-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-3.5 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
            >
              <Printer className="h-3.5 w-3.5" aria-hidden="true" /> Print
            </Link>
          ) : null}
        </div>
        {/* Workers / materials still missing: the existing Assign Workers
            and Job Card Materials Request flows, or Not Required. Only
            while the Job Card is open (not requested / closed). */}
        {isOpen && (missingWorkers || missingMaterials) ? (
          <div className="mt-2.5 space-y-2 border-t border-black/5 pt-2">
            {missingWorkers ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-auto text-xs font-bold text-[#111827]">No workers assigned</span>
                {card.showAssignWorkers ? (
                  <button type="button" onClick={onEditAssignment} className={guidanceBtnClass}>
                    <Users className="h-3.5 w-3.5" aria-hidden="true" /> Assign Workers
                  </button>
                ) : null}
                {card.requirements.canConfirmNotRequired ? (
                  <NotRequiredButton workOrderId={card.id} requirement="workers" className={notRequiredBtnClass} />
                ) : null}
              </div>
            ) : null}
            {missingMaterials ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-auto text-xs font-bold text-[#111827]">No materials added</span>
                {card.requirements.addMaterialsHref ? (
                  <Link href={card.requirements.addMaterialsHref} className={guidanceBtnClass}>
                    <PackageSearch className="h-3.5 w-3.5" aria-hidden="true" /> Add Materials
                  </Link>
                ) : card.requirements.requestMaterialsHref ? (
                  <Link href={card.requirements.requestMaterialsHref} className={notRequiredBtnClass}>
                    Request Materials for This Job
                  </Link>
                ) : null}
                {card.requirements.canConfirmNotRequired ? (
                  <NotRequiredButton workOrderId={card.id} requirement="materials" className={notRequiredBtnClass} />
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Worker Hours — combined time, kept apart from Elapsed Time
          above. No variance badge here (the Job Card detail page has it);
          hidden when there are no workers and no estimate. */}
      {teamWorkers.length > 0 || card.estimatedHours !== null ? (
        <div className="mt-3">
          <WorkerHoursSummary estimatedHours={card.estimatedHours} actualHours={card.laborSummary.total_hours} />
        </div>
      ) : null}

      {/* Worker control section — full WorkerSessionRow controls, but only
          ever for THIS one selected Job Card (Task 8). */}
      <div id={WORKERS_SECTION_ID} className="mt-3 scroll-mt-3">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <p className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Workers</p>
          {card.canEditTeam && hasTeam ? (
            <button
              type="button"
              onClick={onEditAssignment}
              className="inline-flex min-h-8 items-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-3 py-1 text-xs font-bold text-[#111827] transition hover:border-[#ED1C24] hover:text-[#ED1C24]"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Edit Team
            </button>
          ) : null}
        </div>
        {teamWorkers.length === 0 ? (
          card.requirements.workersConfirmation ? (
            <NotRequiredNote label="No Workers Required" confirmation={card.requirements.workersConfirmation} />
          ) : (
            // Assign Workers / Not Required are in the Next Action box above.
            <div className="flex flex-col items-center gap-1.5 rounded-md border border-dashed border-[#E5E7EB] bg-[#F9FAFB] py-4 text-center">
              <p className="text-xs text-[#6B7280]">No workers assigned yet.</p>
            </div>
          )
        ) : (
          <div className="space-y-1.5">
            {teamWorkers.length > 1 ? (
              <p className="text-[10px] font-semibold text-[#6B7280]">Worker timers are tracked individually.</p>
            ) : null}
            {teamWorkers.map((w) => (
              <WorkerSessionRow
                key={w.worker_assignment_id}
                workOrderId={card.id}
                worker={w}
                canManageSessions={card.canManageSessions}
                isManager={card.isManager}
                canViewCosts={card.canViewCosts}
                todayHours={w.today_hours}
                jobCardNumber={card.workOrderNumber}
                canRequestManualTime={card.canRequestManualTime && card.canManageSessions}
                pendingManualEntries={card.timeSummary?.pendingByAssignment[w.worker_assignment_id] ?? []}
                manualMinutes={card.timeSummary?.manualMinutesByAssignment[w.worker_assignment_id] ?? 0}
                hoursReview={card.timeSummary?.hoursReviewByAssignment?.[w.worker_assignment_id]}
                canRequestCorrection={card.canRequestManualTime && card.canManageSessions}
                closureRequested={card.status === "Closure Requested"}
              />
            ))}
          </div>
        )}
      </div>

      {/* Materials mini-section (Task 9) — one compact card. id/scroll-mt
          added in Unit 10G.56 purely so the new guidance area's "View
          Materials" link can scroll here — content/logic unchanged. */}
      <div id={MATERIALS_SECTION_ID} className="mt-2.5 scroll-mt-3 rounded-md border border-[#EEF2F6] p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Materials</p>
          <StatusBadge label={card.materialsChip.label} tone={card.materialsChip.tone} />
        </div>
        {card.requirements.materialsConfirmation ? (
          <div className="mt-1.5">
            <NotRequiredNote label="No Materials Required" confirmation={card.requirements.materialsConfirmation} />
          </div>
        ) : null}
        {card.materialsTotals.required > 0 ? (
          <p className="mt-1 text-xs text-[#4B5563]">
            Required {card.materialsTotals.required} · Issued {card.materialsTotals.issued} · Remaining {card.materialsTotals.remaining}
          </p>
        ) : null}
        {/* Unit 10G.14, Task 4 — per-line status, so a mixed Job Card (one
            material already in stock, another new/unavailable) reads
            clearly instead of only the summed totals above implying every
            line is in the same state. */}
        {card.fulfillment.length > 0 ? (
          <ul className="mt-1.5 space-y-1 border-t border-[#F3F4F6] pt-1.5">
            {card.fulfillment.map((f) => (
              <li key={f.id} className="text-[11px] text-[#4B5563]">
                <span className="font-semibold text-[#111827]">{f.description}</span>
                <br />
                Required {f.required_qty} {f.unit} · Available {f.available_now} {f.unit} · Issued {f.issued_qty} {f.unit}
                {" · "}
                <span
                  className={
                    f.status === "fulfilled"
                      ? "font-semibold text-green-700"
                      : f.status === "ready_to_issue"
                        ? "font-semibold text-blue-700"
                        : f.status === "partial_available"
                          ? "font-semibold text-amber-700"
                          : "font-semibold text-red-700"
                  }
                >
                  {f.status === "fulfilled"
                    ? "Fully Issued"
                    : f.status === "ready_to_issue"
                      ? "Ready to Issue"
                      : f.status === "partial_available"
                        ? "Partially Available"
                        : "Needs Receiving"}
                </span>
                {stockNeedText(f) ? <span className="block font-bold text-[#B45309]">{stockNeedText(f)}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
        {card.manualLines.length > 0 ? (
          <ul className="mt-1.5 space-y-1 border-t border-[#F3F4F6] pt-1.5" aria-label="Manual materials and outside services">
            {card.manualLines.map((l) => (
              <li key={l.id} className="text-[11px] text-[#4B5563]">
                <span className="font-semibold text-[#111827]">{l.description}</span>
                <br />
                {l.quantity} {l.unit} · Manual entry, not from stock
              </li>
            ))}
          </ul>
        ) : null}
        {card.materialAlert && !saidInNextAction(card.materialAlert) ? <p className="mt-0.5 text-xs font-semibold text-[#B45309]">{card.materialAlert}</p> : null}
        {card.openRequest ? (
          <p className="mt-1 text-xs text-[#111827]">
            Materials Request{" "}
            <Link href={card.openRequest.href} className="font-bold underline hover:text-[#ED1C24]">{card.openRequest.number ?? "open"}</Link>
            {" · "}{card.openRequest.statusLabel}
            {card.openRequest.next && !saidInNextAction(card.openRequest.next) && card.openRequest.next !== card.materialAlert ? <span className="block text-[#4B5563]">Next: {card.openRequest.next}</span> : null}
          </p>
        ) : null}
        {/* While materials are missing, Add Materials is in the Next Action box. */}
        {editMaterialsHref && !editMaterialsInNextAction ? (
          <div className="mt-1.5">
            <Link href={editMaterialsHref} className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1 text-xs font-bold text-[#111827] transition hover:bg-gray-50">
              <PackageSearch className="h-3.5 w-3.5" aria-hidden="true" /> {card.requirements.materialsConfirmation ? "Add Materials" : "Edit Materials"}
            </Link>
          </div>
        ) : null}
        {isOpen && card.requirements.requestMaterialsHref && card.materialsActionLabel !== REQUEST_FOR_JOB_LABEL && !(missingMaterials && !card.requirements.addMaterialsHref) ? (
          <p className="mt-1.5 text-xs text-[#4B5563]">
            Not in stock?{" "}
            <Link href={card.requirements.requestMaterialsHref} className="font-bold text-[#111827] underline hover:text-[#ED1C24]">{REQUEST_FOR_JOB_LABEL}</Link>
          </p>
        ) : null}
        {!materialsActionIsPrimary ? (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {materialsOnClick ? (
              // Unified Material Processing Flow Unit 10G.23 — Process
              // Materials opens the one modal in place instead of
              // navigating away.
              <button
                type="button"
                onClick={materialsOnClick}
                className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
              >
                <PackageSearch className="h-3.5 w-3.5" aria-hidden="true" /> {card.materialsActionLabel}
              </button>
            ) : (
              <Link
                href={card.materialsActionHref}
                className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
              >
                <PackageSearch className="h-3.5 w-3.5" aria-hidden="true" /> {card.materialsActionLabel}
              </Link>
            )}
          </div>
        ) : null}
      </div>

      {/* Closure mini-section (Task 9) — one compact card. */}
      <div className="mt-2 rounded-md border border-[#EEF2F6] p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[10px] font-black uppercase tracking-wide text-[#6B7280]">Closure</p>
          <StatusBadge label={card.closureChip.label} tone={card.closureChip.tone} />
        </div>
        {card.closureChip.label === "Not Ready" && card.closureReasons.length > 0 ? (
          <p className="mt-1 text-xs text-[#6B7280]">{card.closureReasons.join(" · ")}</p>
        ) : null}
        {card.closureChip.label === "Ready" ? <p className="mt-1 text-xs font-semibold text-[#16A34A]">Ready for closure request.</p> : null}
        {card.showRequestClosure && !requestClosureIsPrimary ? (
          <div className="mt-1.5">
            {/* Unit 10F.6, Task 1 — opens the closure modal instead of
                navigating to the Job Card detail page's Closure tab. */}
            <button
              type="button"
              onClick={onRequestClosure}
              className="inline-flex min-h-7 items-center rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
            >
              {card.closureReturn ? "Submit for Closure Again" : "Request Closure"}
            </button>
          </div>
        ) : null}
      </div>

      {/* Footer actions */}
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[#EEF2F6] pt-2.5">
        <Link
          href={detailHref}
          className="inline-flex min-h-8 items-center justify-center rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
        >
          Open Full Job Card
        </Link>
        <Link
          href={`${detailHref}#parts`}
          className="inline-flex min-h-8 items-center justify-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
        >
          <PackageSearch className="h-3.5 w-3.5" aria-hidden="true" /> View Materials
        </Link>
        {canPrint ? (
          <Link
            href={`${detailHref}/print`}
            className="inline-flex min-h-8 items-center justify-center gap-1 rounded-md border border-[#E5E7EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#111827] transition hover:bg-gray-50"
          >
            <Printer className="h-3.5 w-3.5" aria-hidden="true" /> Print
          </Link>
        ) : null}
      </div>
    </section>
  );
}
