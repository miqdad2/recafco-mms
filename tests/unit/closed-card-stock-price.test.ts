import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stockPricesAsOf, type PricedStockRow } from "@/lib/work-orders/closed-card-stock-price";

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
