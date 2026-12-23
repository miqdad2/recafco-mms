// Worker Hours Manager Review — shared (client-safe) shapes and helpers.
// The rules (who may review, exact-row acknowledgement) live in
// lib/backend/work-orders/work-time-corrections.ts.

/** One worker's Data Entry changes waiting for the Manager (latest first). */
export type HoursReviewBadge = {
  count: number;
  latestMinutes: number;
  // Hours before the latest change (null for a new manual entry).
  latestPreviousMinutes: number | null;
  latestKind: "manual_entry" | "correction";
  latestByName: string;
  latestAt: string;
};

type ReviewableRow = {
  kind: "correction" | "manual_entry" | "manager_adjustment";
  workerAssignmentId: string;
  needsReview: boolean;
  correctedMinutes: number;
  originalMinutes: number | null;
  requestedByName: string;
  requestedAt: string;
};

/** Badges per worker assignment from a Job Card's correction rows (any order). */
export function hoursReviewBadges(rows: ReviewableRow[]): Record<string, HoursReviewBadge> {
  const out: Record<string, HoursReviewBadge> = {};
  const awaiting = rows
    .filter((r) => r.needsReview && r.kind !== "manager_adjustment" && r.workerAssignmentId)
    .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  for (const r of awaiting) {
    const badge = out[r.workerAssignmentId];
    if (badge) {
      badge.count += 1;
      continue;
    }
    out[r.workerAssignmentId] = {
      count: 1,
      latestMinutes: r.correctedMinutes,
      latestPreviousMinutes: r.kind === "manual_entry" ? null : r.originalMinutes,
      latestKind: r.kind === "manual_entry" ? "manual_entry" : "correction",
      latestByName: r.requestedByName,
      latestAt: r.requestedAt,
    };
  }
  return out;
}

export function hoursReviewVerb(kind: HoursReviewBadge["latestKind"]): string {
  return kind === "manual_entry" ? "entered" : "changed";
}

// Stored in the required reason column when no one wrote a reason (Data
// Entry no longer has a Reason / Remarks field; the Manager's is optional).
// They describe the action — never shown as someone's own words.
export const DATA_ENTRY_SYSTEM_REASONS = {
  manualEntry: "Working hours entered by Maintenance Data Entry.",
  manualChange: "Working hours changed by Maintenance Data Entry.",
  timerCorrection: "Timer work time corrected by Maintenance Data Entry.",
} as const;

export const MANAGER_CHANGE_NO_REASON = "Changed by the Maintenance Manager (no reason entered)";

const SYSTEM_REASONS: readonly string[] = [...Object.values(DATA_ENTRY_SYSTEM_REASONS), MANAGER_CHANGE_NO_REASON];

/** The reason someone actually wrote, or null for a stored system text. */
export function enteredReasonText(reason: string | null | undefined): string | null {
  const r = (reason ?? "").trim();
  return r === "" || SYSTEM_REASONS.includes(r) ? null : r;
}
