// Total Estimated Worker Hours — the one rule every screen and the print use.
//
// Client-safe (no "server-only", no Prisma): plain numbers in, plain result out.
//
// Decision (2026-12-23, "Option A"): the combined estimate is DERIVED from the
// individual worker estimates — the sum of each on-team worker's own
// estimate (Supervisor, Technicians, Helpers / Labor, each assignment once;
// removed assignments are never passed in: callers read only
// ON_TEAM_ASSIGNMENT_STATUSES, as getWorkOrderLaborSummary does).
// work_orders.estimated_labor_hours (the saved figure) is only a fallback for
// Job Cards with no usable worker estimate (older cards, Freelancer /
// External Company work).
//
// Historical protection: a Closed Job Card keeps showing the figure it was
// closed with (the saved one, when there is one), exactly as before — its
// issued reports never change. When that saved figure differs from today's
// worker sum, `historicalDifference` says so and screens show both, labelled.
// Nothing here writes to the database.

export type EstimatedTotalSource = "workers" | "saved" | "none";

export type EstimatedTotal = {
  /** The figure to show as "Total Estimated Worker Hours" (null = not recorded). */
  hours: number | null;
  source: EstimatedTotalSource;
  /** work_orders.estimated_labor_hours, unchanged. */
  savedHours: number | null;
  /** Sum of the on-team workers' own estimates (null when none has one). */
  workerSumHours: number | null;
  /**
   * Closed Job Card whose saved figure (shown) differs from the worker sum:
   * the saved figure is kept as the historical value; screens may show the
   * worker sum beside it, clearly labelled.
   */
  historicalDifference: boolean;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export function sumWorkerEstimatedHours(workerEstimates: Array<number | null | undefined>): number | null {
  const entered = workerEstimates.filter((h): h is number => typeof h === "number" && Number.isFinite(h) && h >= 0);
  if (entered.length === 0) return null;
  return round2(entered.reduce((sum, h) => sum + h, 0));
}

export function deriveEstimatedTotalHours(input: {
  savedHours: number | null;
  /** One entry per on-team assignment (active / finished), null when not estimated. */
  workerEstimates: Array<number | null | undefined>;
  /** Job Card status — "Closed" keeps its historical (saved) figure. */
  status: string | null | undefined;
}): EstimatedTotal {
  const savedHours = input.savedHours !== null && Number.isFinite(input.savedHours) ? input.savedHours : null;
  const workerSumHours = sumWorkerEstimatedHours(input.workerEstimates);

  if (input.status === "Closed" && savedHours !== null) {
    return {
      hours: savedHours,
      source: "saved",
      savedHours,
      workerSumHours,
      historicalDifference: workerSumHours !== null && Math.abs(workerSumHours - savedHours) > 0.005,
    };
  }
  if (workerSumHours !== null) {
    return { hours: workerSumHours, source: "workers", savedHours, workerSumHours, historicalDifference: false };
  }
  if (savedHours !== null) {
    return { hours: savedHours, source: "saved", savedHours, workerSumHours, historicalDifference: false };
  }
  return { hours: null, source: "none", savedHours, workerSumHours, historicalDifference: false };
}

/** Short note shown under a historical (Closed) figure that differs from the worker sum. */
export function historicalEstimateNote(total: EstimatedTotal): string | null {
  if (!total.historicalDifference || total.workerSumHours === null) return null;
  return `Saved when closed. Worker estimates add up to ${total.workerSumHours} h.`;
}
