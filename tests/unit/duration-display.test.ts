// Worker time shown as "h min" (Job Card Detail, print): stored minutes in,
// readable text out; decimal hours are never read as minutes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatDecimalHours, formatDurationMinutes, formatSignedDurationMinutes } from "@/lib/format/kuwait-time";

describe("duration display", () => {
  it("minutes → h min", () => {
    assert.equal(formatDurationMinutes(0), "0 min");
    assert.equal(formatDurationMinutes(30), "30 min");
    assert.equal(formatDurationMinutes(60), "1 h");
    assert.equal(formatDurationMinutes(90), "1 h 30 min");
    assert.equal(formatDurationMinutes(135), "2 h 15 min");
    assert.equal(formatDurationMinutes(150), "2 h 30 min");
  });

  it("decimal hours (estimates) → h min, not minutes", () => {
    assert.equal(formatDecimalHours(0.5), "30 min");
    assert.equal(formatDecimalHours(1), "1 h");
    assert.equal(formatDecimalHours(1.5), "1 h 30 min");
    assert.equal(formatDecimalHours(2.25), "2 h 15 min");
    assert.equal(formatDecimalHours(0.33), "20 min", "a 2-decimal 20 min rounds back to 20 min");
  });

  it("signed differences", () => {
    assert.equal(formatSignedDurationMinutes(30), "+30 min");
    assert.equal(formatSignedDurationMinutes(-75), "−1 h 15 min");
    assert.equal(formatSignedDurationMinutes(0), "0 min");
    assert.equal(formatSignedDurationMinutes(-0.2), "0 min");
  });
});
