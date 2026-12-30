import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ANY_SITE, NO_LOCATION, buildLocationOptions, createSiteResolver, currentLocationOf, locationFilterLabel, matchesLocation } from "@/lib/assets/current-location";
import { assetHistoryPrintHref, assetHistoryScreenHref, parseAssetHistoryFilters } from "@/lib/reports/asset-history-filters";

const sites = [
  { id: "s1", name: "Salmiya", is_active: true },
  { id: "s2", name: "Mutlaa Project", is_active: true },
  { id: "s3", name: "Old Yard", is_active: false },
  { id: "s4", name: "Closed Yard", is_active: false },
];
const siteOf = createSiteResolver(sites);
const at = (location: string | null, assignment: { asset_location_id: string | null; to_location: string } | null = null, departmentName: string | null = null) =>
  currentLocationOf({ location, departmentName, assignment }, siteOf);

describe("Current Location", () => {
  it("an active site assignment wins over the asset's own Location text", () => {
    const generator = at("Factory", { asset_location_id: "s2", to_location: "Mutlaa Project" });
    assert.deepEqual(generator, { key: "site:s2", label: "Mutlaa Project", kind: "site" });
    assert.equal(matchesLocation("site:s2", generator), true);
    assert.equal(matchesLocation(ANY_SITE, generator), true);
    assert.equal(matchesLocation(at("Factory").key, generator), false);
  });
  it("Location text naming a site is not a site assignment", () => {
    const l = at("Salmiya");
    assert.equal(l.kind, "other");
    assert.equal(matchesLocation(ANY_SITE, l), false);
    assert.equal(matchesLocation("site:s1", l), false);
  });
  it("older typed assignments match the registered site of the same name", () => {
    assert.equal(at(null, { asset_location_id: null, to_location: " salmiya " }).key, "site:s1");
    assert.equal(at(null, { asset_location_id: null, to_location: "Jahra" }).key, "site:text:jahra");
  });
  it("falls back to the department, then No Location", () => {
    assert.equal(at("  ", null, "Store Department").label, "Store Department");
    assert.equal(at(null).key, NO_LOCATION);
    assert.equal(matchesLocation(NO_LOCATION, at(null)), true);
  });
  it("lists every active site, other sites in use and each other location once", () => {
    const o = buildLocationOptions(sites, [at("Factory"), at("Factory"), at("FACTORY"), at(null), at("x", { asset_location_id: "s3", to_location: "Old Yard" })]);
    assert.deepEqual(o.sites.map((s) => s.label), ["Mutlaa Project", "Old Yard (inactive)", "Salmiya"]);
    assert.deepEqual(o.others, [{ value: "other:factory", label: "Factory" }]);
    assert.equal(locationFilterLabel("site:s1", o), "Salmiya");
    assert.equal(locationFilterLabel("site:gone", o), "Location no longer in use");
  });
});

describe("Asset Repair History filters", () => {
  const ID = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const through = (params: Record<string, string>) => {
    const screen = parseAssetHistoryFilters(params);
    const print = parseAssetHistoryFilters(Object.fromEntries(new URL(assetHistoryPrintHref(screen), "http://x").searchParams));
    const back = parseAssetHistoryFilters(Object.fromEntries(new URL(assetHistoryScreenHref(print), "http://x").searchParams));
    assert.deepEqual(print, screen);
    assert.deepEqual(back, screen);
    return print;
  };
  it("no dates means all dates on both pages, never This Month", () => {
    assert.deepEqual([parseAssetHistoryFilters({}).range, parseAssetHistoryFilters({}).from], ["all", ""]);
    assert.equal(through({}).range, "all");
    assert.equal(through({ status: "Closed" }).status, "Closed");
  });
  it("every filter survives Print Report and Back", () => {
    const f = through({ assetId: ID, assetType: "Crane & Lift", division: "Not specified", location: "other:a b", status: "In Progress", dateFrom: "2026-11-01", dateTo: "2026-11-30" });
    assert.equal(f.assetId, ID);
    assert.equal(f.assetType, "Crane & Lift");
    assert.deepEqual([f.from, f.to, f.range], ["2026-11-01", "2026-11-30", "custom"]);
  });
  it("a range open on one side stays open", () => {
    assert.deepEqual([through({ dateFrom: "2026-11-01" }).to, through({ dateTo: "2026-11-01" }).from], ["", ""]);
  });
  it("ignores values that are not real dates or ids", () => {
    const f = parseAssetHistoryFilters({ dateFrom: "2026-02-31", dateTo: "x", assetId: "1 or 1=1" });
    assert.deepEqual([f.from, f.to, f.assetId], ["", "", ""]);
  });
  it("a chosen preset is still resolved", () => {
    const f = parseAssetHistoryFilters({ range: "this_year" });
    assert.match(f.from, /-01-01$/);
    assert.equal(f.range, "this_year");
  });
});
