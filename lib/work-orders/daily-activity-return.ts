// Links between Daily Activity and Edit Job Card (client-safe, pure).
//
// Edit Job Card opened from Daily Activity goes back to the same Job Card with
// the same filters, after Save Changes and after Cancel. The filters travel as
// plain values; the address itself is always built here, never taken from the
// URL or the form, so a changed value can only change a filter.

import { parseDailyActivityStatusFilter } from "@/lib/work-orders/daily-activity-status";

const FILTER_KEYS = ["q", "status", "team", "materials"] as const;
export type DailyActivityFilters = Partial<Record<(typeof FILTER_KEYS)[number], string>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FROM_DAILY_ACTIVITY = "daily-activity";

/** The known filters out of search params or posted form values. */
export function readDailyActivityFilters(get: (key: string) => unknown): DailyActivityFilters {
  const filters: DailyActivityFilters = {};
  for (const key of FILTER_KEYS) {
    const value = get(key);
    if (typeof value !== "string" || !value.trim()) continue;
    filters[key] = key === "status" ? parseDailyActivityStatusFilter(value) : value.trim().slice(0, 80);
  }
  return filters;
}

/** Daily Activity with these filters and this Job Card selected. */
export function dailyActivityCardHref(filters: DailyActivityFilters, cardId: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams();
  for (const key of FILTER_KEYS) if (filters[key]) params.set(key, filters[key]!);
  if (UUID.test(cardId)) params.set("card", cardId);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return `/maintenance/daily-activity?${params.toString()}`;
}

/** The Job Card's own Materials editor. */
export function jobCardMaterialsHref(cardId: string): string {
  return `/maintenance/work-orders/${cardId}/edit?tab=materials`;
}

/** Edit Job Card opened from Daily Activity (tab omitted: the first section). */
export function editFromDailyActivityHref(cardId: string, filters: DailyActivityFilters, tab?: "materials" | "attachments"): string {
  const params = new URLSearchParams();
  if (tab) params.set("tab", tab);
  params.set("from", FROM_DAILY_ACTIVITY);
  for (const key of FILTER_KEYS) if (filters[key]) params.set(key, filters[key]!);
  return `/maintenance/work-orders/${cardId}/edit?${params.toString()}`;
}
