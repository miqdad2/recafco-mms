// Asset Repair History filters (client-safe): one meaning on the screen report
// and the print preview, so the same filters always select the same Job Cards.
// No dates means all dates; nothing here ever falls back to This Month.

import { isDateRangePreset, resolveDateRange, type DateRangePreset } from "@/lib/reports/date-range";

export type AssetHistoryRange = DateRangePreset | "all";

export type AssetHistoryFilters = {
  assetId: string;
  assetType: string;
  division: string;
  location: string;
  status: string;
  /** yyyy-mm-dd, or "" for no limit on that side. */
  from: string;
  to: string;
  range: AssetHistoryRange;
};

type Params = Record<string, string | string[] | undefined>;

export function parseAssetHistoryFilters(params: Params): AssetHistoryFilters {
  const text = (key: string) => {
    const v = params[key];
    return (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
  };
  const day = (key: string) => {
    const v = text(key);
    const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00.000Z`) : null;
    return d && !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) ? v : "";
  };
  const preset = text("range");
  let from = "";
  let to = "";
  let range: AssetHistoryRange = "all";
  if (preset !== "custom" && isDateRangePreset(preset)) {
    ({ from, to } = resolveDateRange(preset));
    range = preset;
  } else if (preset !== "all") {
    // The screen report sends dateFrom / dateTo, the print preview from / to.
    from = day("dateFrom") || day("from");
    to = day("dateTo") || day("to");
    range = from || to ? "custom" : "all";
  }
  const id = text("assetId");
  return {
    assetId: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id : "",
    assetType: text("assetType"),
    division: text("division"),
    location: text("location"),
    status: text("status"),
    from,
    to,
    range,
  };
}

function query(filters: AssetHistoryFilters, dates: Array<[string, string]>): string {
  const { assetId, assetType, division, location, status } = filters;
  const p = new URLSearchParams();
  for (const [k, v] of [...Object.entries({ location, assetType, assetId, division, status }), ...dates]) if (v) p.set(k, v);
  return p.size > 0 ? `?${p}` : "";
}

export function assetHistoryScreenHref(filters: AssetHistoryFilters): string {
  return `/reports/asset-history${query(filters, [["dateFrom", filters.from], ["dateTo", filters.to]])}`;
}

export function assetHistoryPrintHref(filters: AssetHistoryFilters): string {
  const all = !filters.from && !filters.to;
  return `/reports/asset-history/print${query(filters, [["range", all ? "all" : "custom"], ["from", filters.from], ["to", filters.to]])}`;
}
