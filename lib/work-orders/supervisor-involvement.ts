// Supervisor's Involvement (migration 20261226000000_supervisor_involvement).
//
// Client-safe. A Supervisor on a Job Card either only supervises the team
// ("supervision_only") or personally works on the job ("worked"). The value is
// stored on the Supervisor's work_order_worker_assignments row; NULL means it
// was never stated (every assignment made before this field) and keeps the old
// behaviour, which is never re-interpreted from zero recorded hours.
//
// Working time and labour cost always come from the existing work periods
// (work_order_work_sessions, frozen hourly_rate_snapshot) — this module never
// calculates a duration or an amount of its own.

import { formatDurationMinutes } from "@/lib/format/kuwait-time";

export const SUPERVISOR_INVOLVEMENTS = ["supervision_only", "worked"] as const;
export type SupervisorInvolvement = (typeof SUPERVISOR_INVOLVEMENTS)[number];

export const SUPERVISION_ONLY_LABEL = "Supervision Only";
export const WORKED_LABEL = "Worked on this Job Card";
export const WORKED_NO_TIME_LABEL = "Worked — time not recorded yet";

export const SUPERVISION_ONLY_HELP = "Include the Supervisor's name without recording working hours.";
export const WORKED_HELP = "Record the time the Supervisor personally worked on this job.";

/** Recording time for a Supervision Only Supervisor is refused with this text. */
export const SUPERVISION_ONLY_NO_TIME =
  "This Supervisor is marked Supervision Only, so no working time is recorded for them. If they personally worked on this Job Card, change Supervisor's Involvement to Worked on this Job Card first.";

/** Changing to Supervision Only is refused while work is recorded. */
export const SUPERVISION_ONLY_HAS_TIME =
  "This Supervisor already has working time recorded on this Job Card, so they cannot be marked Supervision Only. Correct the recorded time first (View Sessions → Edit Hours, or ask the Maintenance Manager), then change the involvement.";

export function parseSupervisorInvolvement(value: unknown): SupervisorInvolvement | null {
  const v = String(value ?? "").trim();
  return (SUPERVISOR_INVOLVEMENTS as readonly string[]).includes(v) ? (v as SupervisorInvolvement) : null;
}

export function isSupervisionOnly(row: { worker_role: string; supervisor_involvement?: string | null }): boolean {
  return row.worker_role === "Supervisor" && row.supervisor_involvement === "supervision_only";
}

/**
 * The short label shown next to a Supervisor wherever the team is listed
 * (Job Card, Edit Job Card, Daily Activity, Closure Review, print), or null.
 * "Worked — time not recorded yet" lets the Manager tell a working Supervisor
 * with missing time apart from a Supervision Only one.
 */
export function supervisorInvolvementLabel(row: { worker_role: string; supervisor_involvement?: string | null; total_minutes: number }): string | null {
  if (row.worker_role !== "Supervisor") return null;
  if (row.supervisor_involvement === "supervision_only" && row.total_minutes === 0) return SUPERVISION_ONLY_LABEL;
  if (row.supervisor_involvement === "worked" && row.total_minutes === 0) return WORKED_NO_TIME_LABEL;
  return null;
}

export type SupervisorTimeCheck =
  | { ok: true; minutes: null }
  | { ok: true; minutes: number; actualHours: string; text: string }
  | { ok: false; message: string };

/**
 * Hours + minutes typed for the Supervisor → whole minutes, plus the decimal
 * "Actual Hours Worked" text the existing manual-entry validation
 * (checkManualHoursEntry) takes. Both blank (or 0 h 0 min) = not known yet,
 * to be recorded later. Two decimals of an hour always round back to the same
 * whole minute (error < 0.3 min).
 */
export function checkSupervisorTime(hoursText: string, minutesText: string): SupervisorTimeCheck {
  const h = hoursText.trim();
  const m = minutesText.trim();
  if (!h && !m) return { ok: true, minutes: null };
  if (h && !/^\d{1,3}$/.test(h)) return { ok: false, message: "Enter the hours as a whole number, for example 0 or 2." };
  if (m && !/^\d{1,2}$/.test(m)) return { ok: false, message: "Enter the minutes as a whole number from 0 to 59." };
  const hours = h ? Number(h) : 0;
  const minutes = m ? Number(m) : 0;
  if (minutes > 59) return { ok: false, message: "Enter the minutes as a whole number from 0 to 59." };
  const total = hours * 60 + minutes;
  if (total === 0) return { ok: true, minutes: null };
  const actualHours = String(Number((total / 60).toFixed(2)));
  return { ok: true, minutes: total, actualHours, text: formatDurationMinutes(total) };
}
