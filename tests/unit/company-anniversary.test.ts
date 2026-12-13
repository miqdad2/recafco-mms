// Login page anniversary emblem — the number is derived from the Kuwait
// calendar year, never hardcoded and never the build year.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  COMPANY_FOUNDING_YEAR,
  getAnniversaryYears,
  getKuwaitYear,
  msUntilNextKuwaitYear
} from "@/lib/brand/company-anniversary";

describe("company anniversary", () => {
  it("RECAFCO was founded in 1976", () => {
    assert.equal(COMPANY_FOUNDING_YEAR, 1976);
  });

  it("is 50 in 2026, 51 in 2027, 52 in 2028", () => {
    assert.equal(getAnniversaryYears(new Date("2026-06-15T09:00:00.000Z")), 50);
    assert.equal(getAnniversaryYears(new Date("2027-06-15T09:00:00.000Z")), 51);
    assert.equal(getAnniversaryYears(new Date("2028-06-15T09:00:00.000Z")), 52);
  });

  it("turns over at Kuwait midnight on 1 January, not UTC midnight", () => {
    // Kuwait is UTC+3: 1 Jan 2027 00:00 in Kuwait = 31 Dec 2026 21:00 UTC.
    assert.equal(getKuwaitYear(new Date("2026-12-31T20:59:59.999Z")), 2026);
    assert.equal(getAnniversaryYears(new Date("2026-12-31T20:59:59.999Z")), 50);
    assert.equal(getKuwaitYear(new Date("2026-12-31T21:00:00.000Z")), 2027);
    assert.equal(getAnniversaryYears(new Date("2026-12-31T21:00:00.000Z")), 51);
    // Still 2027 in Kuwait while UTC has not reached the new year.
    assert.equal(getAnniversaryYears(new Date("2026-12-31T23:30:00.000Z")), 51);
  });

  it("stays on the old year until the last moment of 31 December in Kuwait", () => {
    assert.equal(getAnniversaryYears(new Date("2027-12-31T20:59:59.000Z")), 51);
    assert.equal(getAnniversaryYears(new Date("2027-12-31T21:00:00.000Z")), 52);
  });

  it("counts the time left until the next Kuwait New Year", () => {
    assert.equal(msUntilNextKuwaitYear(new Date("2026-12-31T20:59:00.000Z")), 60_000);
    // At the exact turnover the next boundary is a full year away.
    const atTurnover = new Date("2026-12-31T21:00:00.000Z");
    assert.equal(msUntilNextKuwaitYear(atTurnover), 365 * 24 * 60 * 60 * 1000);
    // 2028 is a leap year.
    assert.equal(msUntilNextKuwaitYear(new Date("2027-12-31T21:00:00.000Z")), 366 * 24 * 60 * 60 * 1000);
  });
});
