// The purchase document's figures. Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { exactLineTotal, exactUnitCost, proportionalTotal, resolvePurchaseCost, type PurchaseFigures } from "@/lib/materials/purchase-cost";
import { resolveReceiptCost } from "@/lib/materials/receipt-amount";
import { knownUnitCostOf } from "@/lib/store/known-cost";

const figures = (f: Partial<PurchaseFigures>): PurchaseFigures => ({ quantity: "", unitPrice: "", printedTotal: "", choice: null, conversion: "", ...f });
const cost = (f: Partial<PurchaseFigures>) => {
  const r = resolvePurchaseCost(figures(f));
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.cost;
};
const refusedField = (f: Partial<PurchaseFigures>) => {
  const r = resolvePurchaseCost(figures(f));
  return r.ok ? null : r.field;
};

describe("Purchase cost", () => {
  it("both examples: the difference must be decided, then the chosen amount gives the unit cost", () => {
    for (const [quantity, unitPrice, printedTotal, calculated, printedCost] of [
      ["624", "1.154", "720.000", 720.096, 1.153846],
      ["416", "0.986", "410.000", 410.176, 0.985577],
    ] as const) {
      const open = resolvePurchaseCost(figures({ quantity, unitPrice, printedTotal }));
      assert.ok(!open.ok && open.field === "choice");
      assert.deepEqual(open.amounts, { calculated, printed: Number(printedTotal) });
      const printed = cost({ quantity, unitPrice, printedTotal, choice: "printed" });
      assert.deepEqual([printed.confirmedTotal, printed.unitCost, printed.unitPrice, printed.calculatedTotal], [Number(printedTotal), printedCost, Number(unitPrice), calculated]);
      const kept = cost({ quantity, unitPrice, printedTotal, choice: "calculated" });
      assert.deepEqual([kept.confirmedTotal, kept.unitCost, kept.printedTotal], [calculated, Number(unitPrice), Number(printedTotal)]);
    }
  });

  it("equal totals need no choice; a total alone gives the unit cost; nothing entered gives no cost", () => {
    assert.equal(cost({ quantity: "2", unitPrice: "45", printedTotal: "90.000" }).confirmedTotal, 90);
    assert.equal(cost({ quantity: "3", printedTotal: "10" }).unitCost, 3.333333);
    assert.deepEqual([cost({}).unitCost, cost({}).confirmedTotal, cost({ quantity: "5" }).unitCost], [null, null, null]);
  });

  it("the cost is per stock unit", () => {
    assert.equal(cost({ quantity: "3", unitPrice: "240.032", printedTotal: "720", choice: "printed", conversion: "208" }).unitCost, 1.153846);
    assert.equal(cost({ quantity: "2", unitPrice: "45", conversion: "200" }).unitCost, 0.225);
  });

  it("a price per stock unit: the total covers every stock unit, and either amount gives a cost per stock unit", () => {
    const coolant = { quantity: "3", unitPrice: "1.154", printedTotal: "720", conversion: "208", priceBasis: "stock_unit" as const };
    const open = resolvePurchaseCost(figures(coolant));
    assert.ok(!open.ok);
    assert.deepEqual(open.amounts, { calculated: 720.096, printed: 720 });
    assert.deepEqual([cost({ ...coolant, choice: "printed" }).confirmedTotal, cost({ ...coolant, choice: "printed" }).unitCost], [720, 1.153846]);
    assert.deepEqual([cost({ ...coolant, choice: "calculated" }).confirmedTotal, cost({ ...coolant, choice: "calculated" }).unitCost], [720.096, 1.154]);
  });

  it("decimals are exact, where floating point is not", () => {
    assert.equal(exactLineTotal(1.005, 1), 1.005);
    assert.equal(exactLineTotal(0.5, 1.001), 0.501, "0.5005 rounds half up");
    assert.equal(exactUnitCost(720, 624, null), 1.153846);
    assert.equal(proportionalTotal(720, 400, 624), 461.538);
  });

  it("invalid figures name the field", () => {
    assert.equal(refusedField({ quantity: "0" }), "quantity");
    assert.equal(refusedField({ quantity: "1.234" }), "quantity");
    assert.equal(refusedField({ printedTotal: "10" }), "quantity");
    assert.equal(refusedField({ quantity: "1", unitPrice: "0" }), "unitPrice");
    assert.equal(refusedField({ quantity: "1", unitPrice: "-2" }), "unitPrice");
    assert.equal(refusedField({ quantity: "1", printedTotal: "abc" }), "printedTotal");
    assert.equal(refusedField({ quantity: "1", unitPrice: "1", conversion: "0" }), "conversion");
  });

  it("a partial delivery uses its share of the order total, only when confirmed", () => {
    const base = { receivedQuantity: 400, conversion: null, unitPrice: 1.154, order: { quantity: 624, total: 720 }, confirmPartial: true };
    assert.equal(resolveReceiptCost(base).ok, false);
    const r = resolveReceiptCost({ ...base, choice: "calculated" });
    assert.ok(r.ok);
    assert.deepEqual([r.totalCost, r.unitCost], [461.538, 1.153846]);
    const full = resolveReceiptCost({ ...base, receivedQuantity: 624 });
    assert.ok(full.ok);
    assert.deepEqual([full.totalCost, full.confirmed], [720, null]);
  });

  it("known cost: a priced receipt first, then an estimate; zero or nothing leaves the price blank", () => {
    assert.deepEqual(knownUnitCostOf(1.5, 9), { unitCost: 1.5, kind: "confirmed" });
    assert.deepEqual(knownUnitCostOf(null, 9), { unitCost: 9, kind: "estimated" });
    assert.deepEqual([knownUnitCostOf(0, 9), knownUnitCostOf(null, 0), knownUnitCostOf(null, null)], [null, null, null]);
  });
});
