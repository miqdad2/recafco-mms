// Manager Working Hours — pure rules shared by the Manager's Edit Hours /
// Add Hours dialog and the server (lib/backend/work-orders/manager-work-hours.ts).
//
// The Manager sets a worker's effective hours directly as hours + minutes.
// A period's recorded start / stop are never changed or invented here; only
// its effective duration (the duration_minutes every total, cost and report
// adds up) is set. Kuwait time (UTC+03:00, no daylight saving).

/** The most hours one worker can be credited per calendar day (configurable here). */
export const MANAGER_MAX_HOURS_PER_DAY = 24;

/** Short, plain warning when dates overlap other Job Cards' hours (never a refusal). */
export const OVERLAP_WARNING = "This worker also has hours recorded on other Job Cards during these dates. Please verify the total.";

/** Stored as the period's / history row's reason: Managers do not have to type one. */
export const MANAGER_ADJUSTMENT_NOTE = "Manager Adjustment";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WHOLE_RE = /^\d{1,4}$/;

export type HoursMinutesResult = { ok: true; minutes: number } | { ok: false; message: string };

/**
 * Hours and Minutes fields → whole minutes. Empty fields count as 0. Hours:
 * a whole number from 0; minutes: a whole number from 0 to 59.
 */
export function hoursMinutesToMinutes(hours: string, minutes: string): HoursMinutesResult {
  const h = hours.trim() === "" ? "0" : hours.trim();
  const m = minutes.trim() === "" ? "0" : minutes.trim();
  if (!WHOLE_RE.test(h)) return { ok: false, message: "Hours must be a whole number, 0 or more." };
  if (!WHOLE_RE.test(m) || Number(m) > 59) return { ok: false, message: "Minutes must be a whole number from 0 to 59." };
  return { ok: true, minutes: Number(h) * 60 + Number(m) };
}

export function splitMinutes(total: number): { hours: number; minutes: number } {
  const t = Math.max(0, Math.round(total));
  return { hours: Math.floor(t / 60), minutes: t % 60 };
}

export function kuwaitDay(instant: Date): string {
  return new Date(instant.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
}

/** Calendar days (Kuwait) a recorded period touches, at least 1. */
export function kuwaitDaysSpanned(start: Date, end: Date | null): number {
  const a = Date.parse(`${kuwaitDay(start)}T00:00:00Z`);
  const b = Date.parse(`${kuwaitDay(end && end > start ? end : start)}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000) + 1;
}

/** Most minutes a period may be credited: the per-day limit × the days it touches. */
export function maxMinutesForPeriod(start: Date, end: Date | null): number {
  return kuwaitDaysSpanned(start, end) * MANAGER_MAX_HOURS_PER_DAY * 60;
}

export function checkPeriodMinutes(minutes: number, maxMinutes: number): string | null {
  if (!Number.isInteger(minutes) || minutes < 0) return "Hours cannot be negative.";
  if (minutes > maxMinutes) {
    const hours = maxMinutes / 60;
    return `That is more than ${hours} hours for ${hours === MANAGER_MAX_HOURS_PER_DAY ? "one day" : "these days"}. Check the hours.`;
  }
  return null;
}

/** A new period the Manager adds: one Kuwait date (not in the future) and at least 1 minute. */
export function checkAddedPeriod(date: string, minutes: number, now: Date): string | null {
  if (!ISO_DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00+03:00`)) || kuwaitDay(new Date(`${date}T00:00:00+03:00`)) !== date) {
    return "Choose the date the work was done.";
  }
  if (date > kuwaitDay(now)) return "The date cannot be in the future.";
  if (minutes < 1) return "Enter the hours worked (more than 0).";
  return checkPeriodMinutes(minutes, MANAGER_MAX_HOURS_PER_DAY * 60);
}

/** Start and stored end of an added date (time unknown): 00:00 to 23:59, never after now. */
export function addedPeriodBounds(date: string, now: Date): { start: Date; end: Date } {
  const start = new Date(`${date}T00:00:00+03:00`);
  const lastMinute = new Date(start.getTime() + 24 * 3600_000 - 60_000);
  const end = lastMinute.getTime() > now.getTime() ? now : lastMinute;
  return { start, end: end > start ? end : start };
}
