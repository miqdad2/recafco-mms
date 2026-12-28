import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { correctedAutomaticPrice, stockPricesAsOf, unitCostAt, type PricedStockRow } from "@/lib/work-orders/closed-card-stock-price";

const t = (s: string) => new Date(s);
const closure = t("2026-12-20T10:00:00Z");
const row = (unitCost: number, movementDate: string, createdAt: string, deletedAt: string | null = null, key = "manual:x|pcs"): PricedStockRow => ({
  key,
  unitCost,
  movementDate: t(movementDate),
  createdAt: t(createdAt),
  deletedAt: deletedAt ? t(deletedAt) : null,
});

describe("closed Job Card stock price (as of closure approval)", () => {
  it("uses the latest price recorded by the closure; later receipts never count", () => {
    const rows = [row(2, "2026-12-18", "2026-12-18T08:00:00Z"), row(9, "2026-12-21", "2026-12-21T08:00:00Z")];
    assert.equal(stockPricesAsOf(rows, ["manual:x|pcs"], closure).get("manual:x|pcs"), 2);
  });

  it("a receipt dated before the closure but recorded after it does not count (backdated entry)", () => {
    const rows = [row(7.5, "2026-12-19", "2026-12-22T08:00:00Z")];
    assert.equal(stockPricesAsOf(rows, ["manual:x|pcs"], closure).get("manual:x|pcs"), null, "no price at closure stays unknown");
  });

  it("a receipt deleted after the closure still counts; one deleted before it does not", () => {
    assert.equal(stockPricesAsOf([row(3, "2026-12-18", "2026-12-18T08:00:00Z", "2026-12-21T00:00:00Z")], ["manual:x|pcs"], closure).get("manual:x|pcs"), 3);
    assert.equal(stockPricesAsOf([row(3, "2026-12-18", "2026-12-18T08:00:00Z", "2026-12-19T00:00:00Z")], ["manual:x|pcs"], closure).get("manual:x|pcs"), null);
  });

  it("same order as the live price: movement date, then recording time; other materials ignored", () => {
    const rows = [
      row(4, "2026-12-17", "2026-12-19T08:00:00Z"),
      row(5, "2026-12-18", "2026-12-18T08:00:00Z"),
      row(6, "2026-12-18", "2026-12-18T09:00:00Z"),
      row(99, "2026-12-18", "2026-12-18T10:00:00Z", null, "manual:y|pcs"),
    ];
    const prices = stockPricesAsOf(rows, ["manual:x|pcs", "manual:z|pcs"], closure);
    assert.equal(prices.get("manual:x|pcs"), 6);
    assert.equal(prices.get("manual:z|pcs"), null);
    assert.equal(prices.has("manual:y|pcs"), false);
  });
});

describe("corrected unit costs (Correct Unit Cost / Add Missing Cost)", () => {
  const KEY = "manual:x|pcs";
  const corrected = (now: number, ...c: Array<[string, number | null]>): PricedStockRow => ({
    ...row(now, "2026-12-18", "2026-12-18T08:00:00Z"),
    corrections: c.map(([at, previousUnitCost]) => ({ correctedAt: t(at), previousUnitCost })),
  });
  const atClosure = (...rows: PricedStockRow[]) => stockPricesAsOf(rows, [KEY], closure).get(KEY);

  it("a closed card keeps the cost in force at closure, however often it is corrected later", () => {
    assert.equal(atClosure(corrected(16, ["2026-12-21T00:00:00Z", 1])), 1);
    assert.equal(atClosure(corrected(12, ["2026-12-22T00:00:00Z", 16], ["2026-12-21T00:00:00Z", 1])), 1, "any order");
    assert.equal(atClosure(corrected(12, ["2026-12-19T00:00:00Z", 1], ["2026-12-21T00:00:00Z", 16])), 16, "corrected before and after");
    assert.equal(atClosure(corrected(16, ["2026-12-19T00:00:00Z", 1])), 16);
  });

  it("a cost added after closure stays unknown, or leaves the older known cost in use", () => {
    assert.equal(atClosure(corrected(16, ["2026-12-21T00:00:00Z", null])), null);
    assert.equal(atClosure(corrected(16, ["2026-12-21T00:00:00Z", null]), row(4, "2026-12-10", "2026-12-10T08:00:00Z")), 4);
    assert.equal(unitCostAt(corrected(0, ["2026-12-21T00:00:00Z", null]), t("2026-12-23T00:00:00Z")), 0, "zero is a cost");
  });

  it("an automatic price is pointed out only when its own receipt was corrected since and differs", () => {
    const savedAt = t("2026-12-19T00:00:00Z");
    const flag = (rows: PricedStockRow[], saved: number) => correctedAutomaticPrice(rows, KEY, savedAt, saved);
    assert.equal(flag([corrected(16, ["2026-12-20T00:00:00Z", 1])], 1), 16);
    assert.equal(flag([corrected(1, ["2026-12-20T00:00:00Z", 1], ["2026-12-21T00:00:00Z", 16])], 1), null, "corrected back");
    assert.equal(flag([corrected(16, ["2026-12-18T12:00:00Z", 1])], 1), null, "corrected before the price was saved");
    assert.equal(flag([row(1, "2026-12-18", "2026-12-18T08:00:00Z"), row(9, "2026-12-20", "2026-12-20T08:00:00Z")], 1), null, "a newer receipt is not a correction");
  });
});
