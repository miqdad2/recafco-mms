import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { chooseAsset, findAssets, type JobCardAssetChoice } from "@/lib/work-orders/job-card-asset";

const asset = (id: string, a: Partial<JobCardAssetChoice> = {}): JobCardAssetChoice => ({
  id, code: `AST-${id}`, name: "JCB Mini Loader", make: "", category: "Bobcat", serial: "", plate: "", chassis: "", fileNo: "", atSite: false,
  location: "", ownLocations: a.location ? [a.location] : [], ...a,
});
const old = asset("6", { plate: "21099", location: "spare" });
const other = asset("7", { plate: "33121", serial: "SN 7", category: "Loader", location: "Site 1604", atSite: true, ownLocations: ["Site 1604", "Workshop"], chassis: "CH-77-X", fileNo: "61461" });
const bare = asset("8", { chassis: "CH-8" });
// The Job Card's own copy differs from the asset today.
const saved = { assetId: "6", category: "Old type", serial: "S-old", plate: "21099 old", location: "Spare" };

describe("chooseAsset", () => {
  it("another asset fills every copied field and the location of its site", () => {
    assert.deepEqual(chooseAsset(saved, saved, old, other), { draft: { assetId: "7", category: "Loader", serial: "SN 7", plate: "33121", location: "Site 1604" }, choice: null });
  });
  it("no plate, serial or location: cleared, never the previous asset's; chassis is not a serial", () => {
    assert.deepEqual(chooseAsset(saved, saved, old, bare).draft, { assetId: "8", category: "Bobcat", serial: "", plate: "", location: "" });
  });
  it("a typed location is kept and the asset's is offered, unless they are the same or there is none", () => {
    const typed = { ...saved, location: "Bay 2" };
    const r = chooseAsset(typed, typed, old, other);
    assert.equal(r.draft.location, "Bay 2");
    assert.deepEqual(r.choice, { own: "Bay 2", asset: "Site 1604" });
    assert.equal(chooseAsset({ ...typed, location: "site  1604" }, typed, old, other).choice, null);
    assert.deepEqual([chooseAsset(typed, typed, old, bare).draft.location, chooseAsset(typed, typed, old, bare).choice], ["Bay 2", null]);
  });
  it("an empty location is filled; a location of the asset's register entry counts as its own", () => {
    assert.equal(chooseAsset({ ...saved, location: " " }, saved, old, other).draft.location, "Site 1604");
    assert.equal(chooseAsset({ ...saved, assetId: "7", location: "workshop" }, saved, other, bare).draft.location, "");
  });
  it("back to the saved asset: what the Job Card had, not today's asset record", () => {
    assert.deepEqual(chooseAsset(chooseAsset(saved, saved, old, other).draft, saved, other, old), { draft: saved, choice: null });
  });
  it("no asset: identifiers and the asset's location go, a typed location stays", () => {
    assert.deepEqual(chooseAsset(saved, saved, old, null).draft, { assetId: "", category: "", serial: "", plate: "", location: "" });
    assert.equal(chooseAsset({ ...saved, location: "Bay 2" }, saved, old, null).draft.location, "Bay 2");
  });
});

describe("findAssets", () => {
  const all = [old, other, bare];
  const ids = (q: string) => findAssets(all, q).map((a) => a.id);
  it("finds by code, name, plate, serial, chassis and file number", () => {
    assert.deepEqual(ids("ast-7"), ["7"]);
    assert.deepEqual(ids("mini jcb"), ["6", "7", "8"]);
    assert.deepEqual([ids("21099"), ids("sn 7"), ids("ch77x"), ids("61461")], [["6"], ["7"], ["7"], ["7"]]);
    assert.deepEqual(ids("jcb 33121"), ["7"]);
    assert.deepEqual(ids("zzz"), []);
    assert.equal(ids(" ").length, 3);
  });
});
