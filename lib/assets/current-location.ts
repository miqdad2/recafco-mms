// Where an asset is now (client-safe, pure).
//
// An asset with an ACTIVE site movement — the same assignment Assets &
// Equipment counts as "At Site" — is at that site, whatever its own Location
// text says. Any other asset is at its Location text, else its department,
// else it has no location. Maintenance Division is a different thing and is
// never read here.

export type RegisteredSite = { id: string; name: string; is_active: boolean };
export type SiteAssignment = { asset_location_id: string | null; to_location: string };

/**
 * The site a movement belongs to: its linked Site Location; for an older
 * movement with only typed text, the Site Location of the same name; else a
 * text-only site named as typed. Shared with the Site Location Assets report.
 */
export function createSiteResolver(sites: Array<{ id: string; name: string }>) {
  const byId = new Map(sites.map((s) => [s.id, s]));
  const byName = new Map(sites.map((s) => [s.name.toLowerCase(), s]));
  return (m: SiteAssignment): { key: string; label: string } => {
    const typed = m.to_location.trim();
    const site = (m.asset_location_id ? byId.get(m.asset_location_id) : undefined) ?? byName.get(typed.toLowerCase());
    return site ? { key: site.id, label: site.name } : { key: `text:${typed.toLowerCase()}`, label: typed };
  };
}

export type CurrentLocation = { key: string; label: string; kind: "site" | "other" | "none" };

export const ANY_SITE = "any-site";
export const NO_LOCATION = "none";
export const NO_LOCATION_LABEL = "No Location";

export function currentLocationOf(
  asset: { location: string | null; departmentName: string | null; assignment: SiteAssignment | null },
  siteOf: ReturnType<typeof createSiteResolver>
): CurrentLocation {
  if (asset.assignment) {
    const site = siteOf(asset.assignment);
    return { key: `site:${site.key}`, label: site.label, kind: "site" };
  }
  const text = (asset.location?.trim() || asset.departmentName?.trim() || "").replace(/\s+/g, " ");
  return text ? { key: `other:${text.toLowerCase()}`, label: text, kind: "other" } : { key: NO_LOCATION, label: NO_LOCATION_LABEL, kind: "none" };
}

/** `filter` is "" (all), ANY_SITE, NO_LOCATION or a CurrentLocation key. */
export function matchesLocation(filter: string, location: CurrentLocation): boolean {
  if (!filter) return true;
  return filter === ANY_SITE ? location.kind === "site" : location.key === filter;
}

export type LocationOption = { value: string; label: string };
export type LocationOptions = { sites: LocationOption[]; others: LocationOption[] };

/** Every active registered site, any other site an asset is at now, then the other locations in use. */
export function buildLocationOptions(sites: RegisteredSite[], locations: CurrentLocation[]): LocationOptions {
  const siteLabels = new Map(sites.filter((s) => s.is_active).map((s) => [`site:${s.id}`, s.name]));
  const inactive = new Set(sites.filter((s) => !s.is_active).map((s) => `site:${s.id}`));
  // One option per spelling-insensitive name, shown in its most used spelling.
  const spellings = new Map<string, Map<string, number>>();
  for (const l of locations) {
    if (l.kind === "site" && !siteLabels.has(l.key)) siteLabels.set(l.key, inactive.has(l.key) ? `${l.label} (inactive)` : l.label);
    if (l.kind === "other") {
      const counts = spellings.get(l.key) ?? new Map<string, number>();
      counts.set(l.label, (counts.get(l.label) ?? 0) + 1);
      spellings.set(l.key, counts);
    }
  }
  const byLabel = (a: LocationOption, b: LocationOption) => a.label.localeCompare(b.label);
  return {
    sites: [...siteLabels].map(([value, label]) => ({ value, label })).sort(byLabel),
    others: [...spellings].map(([value, counts]) => ({ value, label: [...counts].sort((a, b) => b[1] - a[1])[0][0] })).sort(byLabel),
  };
}

export function locationFilterLabel(filter: string, options: LocationOptions): string {
  if (!filter) return "All Locations";
  if (filter === ANY_SITE) return "At Any Site";
  if (filter === NO_LOCATION) return NO_LOCATION_LABEL;
  return [...options.sites, ...options.others].find((o) => o.value === filter)?.label ?? "Location no longer in use";
}
