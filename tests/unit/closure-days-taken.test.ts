// Closure Review "Closure requested after entry": Kuwait calendar days.
// Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { daysTakenLabel } from "@/lib/work-orders/closure-days-taken";

describe("Closure requested after entry", () => {
  it("is Same day for two times on one Kuwait day that fall on different UTC days", () => {
    // 14 Dec 01:00 and 23:30 Kuwait = 13 Dec 22:00Z and 14 Dec 20:30Z.
    assert.equal(daysTakenLabel(new Date("2026-12-13T22:00:00.000Z"), new Date("2026-12-14T20:30:00.000Z")), "Same day");
  });

  it("is not Same day across Kuwait midnight, even when the UTC date is the same", () => {
    // 14 Dec 20:00Z = 23:00 Kuwait; 14 Dec 21:30Z = 00:30 on 15 Dec Kuwait.
    assert.equal(daysTakenLabel(new Date("2026-12-14T20:00:00.000Z"), new Date("2026-12-14T21:30:00.000Z")), "1 hour");
  });

  it("counts whole days and hours from entry to closure request", () => {
    assert.equal(daysTakenLabel(new Date("2026-12-09T05:00:00.000Z"), new Date("2026-12-14T05:00:00.000Z")), "5 days");
    assert.equal(daysTakenLabel(new Date("2026-12-09T05:00:00.000Z"), new Date("2026-12-12T09:20:00.000Z")), "3 days 4 hours");
  });

  it("never goes negative: a request time before entry counts as 0 hours", () => {
    assert.equal(daysTakenLabel(new Date("2026-12-14T09:00:00.000Z"), new Date("2026-12-13T09:00:00.000Z")), "0 hours");
  });
});
