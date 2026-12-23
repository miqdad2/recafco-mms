// Optional unit price on a stock issue. Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ISSUE_UNIT_PRICE_LABEL, issueTotalCost, parseIssueUnitPrice } from "@/lib/store/issue-price";

describe("Optional issue unit price", () => {
  it("blank means 'use the automatic price' (null), never 0", () => {
    assert.deepEqual(parseIssueUnitPrice(""), { ok: true, value: null });
    assert.deepEqual(parseIssueUnitPrice("   "), { ok: true, value: null });
    assert.deepEqual(parseIssueUnitPrice(undefined), { ok: true, value: null });
  });

  it("a typed 0 is a genuine zero-cost issue", () => {
    assert.deepEqual(parseIssueUnitPrice("0"), { ok: true, value: 0 });
  });

  it("KWD with up to 3 decimals (fils); thousands separators allowed", () => {
    assert.deepEqual(parseIssueUnitPrice("2.5"), { ok: true, value: 2.5 });
    assert.deepEqual(parseIssueUnitPrice("2.500"), { ok: true, value: 2.5 });
    assert.deepEqual(parseIssueUnitPrice("1,250.125"), { ok: true, value: 1250.125 });
  });

  it("refuses negatives, more than 3 decimals, text and huge numbers", () => {
    for (const bad of ["-1", "2.5005", "abc", "1e3", "1000000"]) {
      assert.equal(parseIssueUnitPrice(bad).ok, false, bad);
    }
  });

  it("total = quantity × unit price, rounded to 3 decimals", () => {
    assert.equal(issueTotalCost(3, 2.125), 6.375);
    assert.equal(issueTotalCost(1, 1 / 3), 0.333);
    assert.equal(issueTotalCost(4, 0), 0);
  });

  it("uses the agreed plain label", () => {
    assert.equal(ISSUE_UNIT_PRICE_LABEL, "Unit Price (KWD) — Optional");
  });
});
