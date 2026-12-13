// RECAFCO anniversary (client-safe: no server-only import).
//
// The login page shows "{n} years of industrial excellence". n is always
// derived from the current Kuwait calendar year — never hardcoded and never
// the build year — so it turns over at Kuwait midnight on 1 January without
// a redeploy. "Since 1976" stays fixed: it is the founding year.

export const COMPANY_FOUNDING_YEAR = 1976;

// Kuwait is UTC+3 all year (no daylight saving) — the same fixed-offset rule
// lib/format/kuwait-time.ts relies on.
const KUWAIT_OFFSET_MS = 3 * 60 * 60 * 1000;

/** The calendar year in Kuwait at `now`, whatever the machine's own time zone. */
export function getKuwaitYear(now: Date = new Date()): number {
  return new Date(now.getTime() + KUWAIT_OFFSET_MS).getUTCFullYear();
}

/** Years since RECAFCO was founded, by the Kuwait calendar year (50 in 2026). */
export function getAnniversaryYears(now: Date = new Date()): number {
  return getKuwaitYear(now) - COMPANY_FOUNDING_YEAR;
}

/** Milliseconds from `now` until 1 January 00:00 of the next Kuwait year. */
export function msUntilNextKuwaitYear(now: Date = new Date()): number {
  const nextYearStart = Date.UTC(getKuwaitYear(now) + 1, 0, 1) - KUWAIT_OFFSET_MS;
  return nextYearStart - now.getTime();
}
