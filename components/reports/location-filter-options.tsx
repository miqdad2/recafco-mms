import { ANY_SITE, NO_LOCATION, NO_LOCATION_LABEL, locationFilterLabel, type LocationOptions } from "@/lib/assets/current-location";

/** The options of a Current Location <select>. */
export function LocationFilterOptions({ options, selected }: { options: LocationOptions; selected: string }) {
  const known = !selected || [ANY_SITE, NO_LOCATION].includes(selected) || [...options.sites, ...options.others].some((o) => o.value === selected);
  return (
    <>
      <option value="">All Locations</option>
      <option value={ANY_SITE}>At Any Site</option>
      {!known && <option value={selected}>{locationFilterLabel(selected, options)}</option>}
      {options.sites.length > 0 && (
        <optgroup label="Sites and projects">
          {options.sites.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </optgroup>
      )}
      {options.others.length > 0 && (
        <optgroup label="Departments and other locations">
          {options.others.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </optgroup>
      )}
      <option value={NO_LOCATION}>{NO_LOCATION_LABEL}</option>
    </>
  );
}
