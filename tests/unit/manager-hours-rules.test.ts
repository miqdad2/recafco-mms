// Manager Working Hours: hours/minutes parsing, per-day limit, added dates.
// Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addedPeriodBounds,
  checkAddedPeriod,
  checkPeriodMinutes,
  hoursMinutesToMinutes,
  kuwaitDaysSpanned,
  MANAGER_MAX_HOURS_PER_DAY,
  maxMinutesForPeriod,
  splitMinutes,
} from "@/lib/work-orders/manager-hours-rules";

describe("hoursMinutesToMinutes", () => {
  it("adds hours and minutes; empty fields are 0", () => {
    assert.deepEqual(hoursMinutesToMinutes("2", "30"), { ok: true, minutes: 150 });
    assert.deepEqual(hoursMinutesToMinutes("", "45"), { ok: true, minutes: 45 });
    assert.deepEqual(hoursMinutesToMinutes("0", ""), { ok: true, minutes: 0 });
    assert.deepEqual(hoursMinutesToMinutes(" 7 ", " 5 "), { ok: true, minutes: 425 });
  });
  it("refuses negative, decimal or out-of-range values", () => {
    for (const [h, m] of [["-1", "0"], ["2.5", "0"], ["2", "60"], ["2", "-5"], ["abc", "0"], ["2", "1.5"]]) {
      assert.equal(hoursMinutesToMinutes(h, m).ok, false, `${h}:${m}`);
    }
  });
  it("splitMinutes is the inverse", () => {
    assert.deepEqual(splitMinutes(150), { hours: 2, minutes: 30 });
    assert.deepEqual(splitMinutes(0), { hours: 0, minutes: 0 });
  });
});

describe("per-day limit", () => {
  const d = (iso: string) => new Date(iso);
  it("counts Kuwait calendar days a period touches", () => {
    assert.equal(kuwaitDaysSpanned(d("2026-12-20T05:00:00Z"), d("2026-12-20T05:00:00Z")), 1, "0-minute period");
    assert.equal(kuwaitDaysSpanned(d("2026-12-20T05:00:00Z"), null), 1);
    // 20 Dec 23:00 → 21 Dec 01:00 Kuwait = two days
    assert.equal(kuwaitDaysSpanned(d("2026-12-20T20:00:00Z"), d("2026-12-20T22:00:00Z")), 2);
    assert.equal(kuwaitDaysSpanned(d("2026-12-17T21:00:00Z"), d("2026-12-20T20:59:00Z")), 3);
  });
  it("allows up to the limit per day touched", () => {
    const one = maxMinutesForPeriod(d("2026-12-20T05:00:00Z"), d("2026-12-20T05:00:00Z"));
    assert.equal(one, MANAGER_MAX_HOURS_PER_DAY * 60);
    assert.equal(checkPeriodMinutes(one, one), null);
    assert.match(checkPeriodMinutes(one + 1, one) ?? "", /more than 24 hours for one day/);
    assert.match(checkPeriodMinutes(-1, one) ?? "", /negative/);
    assert.equal(checkPeriodMinutes(0, one), null, "0 is allowed (a correction to nothing)");
  });
});

describe("added period", () => {
  const now = new Date("2026-12-22T09:00:00Z"); // 12:00 Kuwait
  it("needs a real, non-future date and more than 0 minutes", () => {
    assert.equal(checkAddedPeriod("2026-12-21", 150, now), null);
    assert.match(checkAddedPeriod("2026-12-23", 60, now) ?? "", /future/);
    assert.match(checkAddedPeriod("2026-02-30", 60, now) ?? "", /date/);
    assert.match(checkAddedPeriod("2026-12-21", 0, now) ?? "", /more than 0/);
    assert.match(checkAddedPeriod("2026-12-21", 25 * 60, now) ?? "", /more than 24 hours/);
  });
  it("spans the whole date, never after now", () => {
    const past = addedPeriodBounds("2026-12-21", now);
    assert.equal(past.start.toISOString(), "2026-12-20T21:00:00.000Z");
    assert.equal(past.end.toISOString(), "2026-12-21T20:59:00.000Z");
    const today = addedPeriodBounds("2026-12-22", now);
    assert.equal(today.end.toISOString(), now.toISOString());
  });
});
