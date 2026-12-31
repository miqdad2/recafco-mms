import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assetCodeToken, assetTypeProfile, formatAssetDate, isCalendarDate, normalAssetTypeName, setNoteField, validateAssetValues } from "@/lib/assets/asset-form-rules";
import { EMPTY_REGISTER_STATE, assetPageHref, readRegisterState, registerHref } from "@/lib/assets/register-state";

describe("asset form rules", () => {
  it("keeps the other imported notes when File No. or Colour changes", () => {
    const notes = "Excel Sr#: 1 | Excel Asset Type: Cars | File #: 61461 | Colour: Grey | Month: 3";
    assert.equal(setNoteField(notes, "colour", "White"), "Excel Sr#: 1 | Excel Asset Type: Cars | File #: 61461 | Colour: White | Month: 3");
    assert.equal(setNoteField(notes, "file_number", ""), "Excel Sr#: 1 | Excel Asset Type: Cars | Colour: Grey | Month: 3");
    assert.equal(setNoteField(notes, "colour", "Grey"), notes);
    assert.equal(setNoteField(null, "file_number", "77"), "File #: 77");
    assert.equal(setNoteField("File #: 77", "file_number", ""), null);
  });

  it("shows calendar dates without a day shift and refuses impossible ones", () => {
    assert.equal(formatAssetDate("2026-12-30"), "30 Dec 2026");
    assert.equal(formatAssetDate("2027-01-01"), "1 Jan 2027");
    assert.equal(isCalendarDate("2026-02-31"), false);
    assert.equal(isCalendarDate("30/12/2026"), false);
    assert.equal(formatAssetDate(""), "");
  });

  it("requires a type and a name; everything else is optional", () => {
    assert.deepEqual(Object.keys(validateAssetValues({ category: "", asset_name: "A", status: "Active" })).sort(), ["asset_name", "category"]);
    assert.deepEqual(validateAssetValues({ category: "Car", asset_name: "Toyota", registration_expiry_date: "", status: "Active" }), {});
    assert.ok(validateAssetValues({ asset_name: "x".repeat(161) }).asset_name);
    assert.ok(validateAssetValues({ status: "Sold" }).status);
  });

  it("asks a generator for a specification and a car for a year", () => {
    assert.equal(assetTypeProfile("Generator").equipment, true);
    assert.equal(assetTypeProfile("Generator").modelPlaceholder, "e.g. 320 KVA");
    for (const type of ["Car", "Crane", "Bobcat", "Needs Review", ""]) assert.equal(assetTypeProfile(type).equipment, false);
    assert.equal(assetTypeProfile("Car").modelPlaceholder, "e.g. 2022");
    // A type staff added: no plate needed, and no invented example.
    assert.deepEqual([assetTypeProfile("Air Dryer").equipment, assetTypeProfile("Air Dryer").namePlaceholder], [true, "e.g. Make - Air Dryer"]);
  });

  it("gives a new type one tidy name and its own asset code", () => {
    for (const typed of ["Air Dryer", "  air   dryer ", "AIR DRYER", "air\tdryer", "air\u200B dryer"]) assert.equal(normalAssetTypeName(typed), "Air Dryer");
    assert.equal(normalAssetTypeName("HVAC"), "HVAC");
    assert.equal(normalAssetTypeName("CNC machine"), "CNC Machine");
    assert.deepEqual(["Generator", "Air Dryer", "مجفف"].map(assetCodeToken), ["GEN", "AIRDRYER", "ASSET"]);
  });
});

describe("register state in the address", () => {
  it("keeps type, search and filters on every link and back again", () => {
    const state = { type: "Half Lorry", q: "a&b", status: "Active", movement: "deployed" };
    const href = assetPageHref("id-1", state, { tab: "history", edit_asset: null });
    assert.ok(href.startsWith("/assets/id-1?"));
    assert.deepEqual(readRegisterState(new URL(href, "http://x").searchParams), state);
    assert.equal(registerHref(EMPTY_REGISTER_STATE), "/assets");
    assert.equal(registerHref({ ...EMPTY_REGISTER_STATE, q: "left over" }), "/assets");
  });
});
