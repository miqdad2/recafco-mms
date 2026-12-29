import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { dailyActivityCardHref, editFromDailyActivityHref, readDailyActivityFilters } from "@/lib/work-orders/daily-activity-return";

const ID = "11111111-2222-3333-4444-555555555555";
const from = (o: Record<string, unknown>) => readDailyActivityFilters((k) => o[k]);

describe("Daily Activity <-> Edit Job Card links", () => {
  it("opens the Materials editor of the same card and carries every filter", () => {
    const href = editFromDailyActivityHref(ID, from({ status: "needs-action", team: "Mechanical", materials: "No Materials", q: "JOB/0036" }), "materials");
    const url = new URL(href, "http://x");
    assert.equal(url.pathname, `/maintenance/work-orders/${ID}/edit`);
    assert.equal(url.searchParams.get("tab"), "materials");
    assert.equal(url.searchParams.get("from"), "daily-activity");
    // Read back by the edit page, then used for Save and Cancel.
    const back = new URL(dailyActivityCardHref(from(Object.fromEntries(url.searchParams)), ID), "http://x");
    assert.equal(back.pathname, "/maintenance/daily-activity");
    assert.deepEqual(Object.fromEntries(back.searchParams), { q: "JOB/0036", status: "needs-action", team: "Mechanical", materials: "No Materials", card: ID });
  });
  it("a plain visit adds no filter, so the role's default list is kept", () => {
    assert.equal(dailyActivityCardHref(from({}), ID), `/maintenance/daily-activity?card=${ID}`);
  });
  it("posted values can never change the address", () => {
    const href = dailyActivityCardHref(from({ q: "https://evil.example/?a=1&card=2#x", status: "//evil", team: ["a"], other: "x" }), "../../login");
    const url = new URL(href, "http://x");
    assert.equal(url.host, "x");
    assert.equal(url.pathname, "/maintenance/daily-activity");
    assert.equal(url.searchParams.get("status"), "all");
    assert.equal(url.searchParams.has("card"), false);
    assert.equal(url.searchParams.has("team"), false);
  });
});
