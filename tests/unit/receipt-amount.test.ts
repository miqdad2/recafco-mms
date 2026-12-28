// Invoice line amount at receipt. Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { calculatedLineAmount, resolveReceiptCost } from "@/lib/materials/receipt-amount";

const premix = { receivedQuantity: 624, conversion: null, unitPrice: 1.154, invoiceAmount: 720 };
const engineOil = { receivedQuantity: 416, conversion: null, unitPrice: 0.986, invoiceAmount: 410 };

describe("Receipt amount against the invoice", () => {
  it("calculates both PO examples to 3 decimals", () => {
    assert.equal(calculatedLineAmount(624, 1.154), 720.096);
    assert.equal(calculatedLineAmount(416, 0.986), 410.176);
  });

  it("a difference is refused until an amount is chosen", () => {
    for (const line of [premix, engineOil]) {
      const r = resolveReceiptCost(line);
      assert.equal(r.ok, false);
      assert.match(r.ok ? "" : r.error, /Check the invoice/);
    }
  });

  it("invoice amount: exact total, unit cost derived from it", () => {
    for (const line of [premix, engineOil]) {
      const r = resolveReceiptCost({ ...line, choice: "invoice" });
      assert.ok(r.ok);
      assert.equal(r.totalCost, line.invoiceAmount);
      assert.equal(r.unitCost?.toFixed(6), (line.invoiceAmount / line.receivedQuantity).toFixed(6));
      assert.equal(r.confirmed?.choice, "invoice");
    }
  });

  it("calculated amount: the unit price is kept", () => {
    const r = resolveReceiptCost({ ...premix, choice: "calculated" });
    assert.ok(r.ok);
    assert.equal(r.unitCost, 1.154);
    assert.equal(r.totalCost?.toFixed(3), "720.096");
    assert.equal(r.confirmed?.difference, -0.096);
  });

  it("no amount entered, or the same amount: exactly the earlier result", () => {
    const plain = resolveReceiptCost({ receivedQuantity: 2, conversion: 200, unitPrice: 45 });
    assert.deepEqual(plain, { ok: true, unitCost: 0.225, totalCost: 90, confirmed: null });
    assert.deepEqual(resolveReceiptCost({ receivedQuantity: 2, conversion: 200, unitPrice: 45, invoiceAmount: 90 }), plain);
    assert.deepEqual(resolveReceiptCost({ receivedQuantity: 5, conversion: null, unitPrice: null }), { ok: true, unitCost: null, totalCost: null, confirmed: null });
  });

  it("a conversion divides the confirmed total by stock units", () => {
    const r = resolveReceiptCost({ receivedQuantity: 3, conversion: 208, unitPrice: 240.032, invoiceAmount: 720, choice: "invoice" });
    assert.ok(r.ok);
    assert.equal(r.unitCost?.toFixed(6), "1.153846");
  });

  it("an amount without a unit price, or not a number, is refused", () => {
    assert.equal(resolveReceiptCost({ receivedQuantity: 5, conversion: null, unitPrice: null, invoiceAmount: 10, choice: "invoice" }).ok, false);
    assert.equal(resolveReceiptCost({ receivedQuantity: 5, conversion: null, unitPrice: 2, invoiceAmount: Number.NaN }).ok, false);
    assert.equal(resolveReceiptCost({ receivedQuantity: 5, conversion: null, unitPrice: 2, invoiceAmount: -1 }).ok, false);
  });
});
