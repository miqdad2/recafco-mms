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

  it("the whole order's total typed for a part of it is refused, whatever was chosen", () => {
    const drum = { receivedQuantity: 1, conversion: 208, unitPrice: 240.032, confirmPartial: true };
    // With a PO total, and with only the calculated one (720.096).
    for (const total of [720, null]) {
      for (const invoiceAmount of [720, 720.096, 715, 900]) {
        for (const choice of [undefined, "invoice", "calculated"] as const) {
          const r = resolveReceiptCost({ ...drum, order: { quantity: 3, total }, invoiceAmount, choice });
          assert.ok(!r.ok && r.wholeOrder === (total ?? 720.096) && /amount for this delivery only: 240\./.test(r.error), JSON.stringify(r));
        }
      }
    }
    // The rest of the order: 480 is right, the first order's 720 is not.
    const rest = { receivedQuantity: 2, conversion: 208, unitPrice: 240.032, order: { quantity: 2, total: 480 }, originalTotal: 720, confirmPartial: true };
    assert.ok(!resolveReceiptCost({ ...rest, invoiceAmount: 720, choice: "invoice" }).ok);
    assert.ok(resolveReceiptCost({ ...rest, invoiceAmount: 480 }).ok);
  });

  it("an amount that only differs from the share can still be confirmed", () => {
    const base = { conversion: null, unitPrice: 2, confirmPartial: true, choice: "invoice" as const };
    for (const [receivedQuantity, invoiceAmount] of [[50, 120], [99, 198.5], [100, 230]] as const) {
      assert.ok(resolveReceiptCost({ ...base, receivedQuantity, order: { quantity: 100, total: null }, invoiceAmount }).ok, `${receivedQuantity} for ${invoiceAmount}`);
    }
  });

  it("an amount without a unit price, or not a number, is refused", () => {
    assert.equal(resolveReceiptCost({ receivedQuantity: 5, conversion: null, unitPrice: null, invoiceAmount: 10, choice: "invoice" }).ok, false);
    assert.equal(resolveReceiptCost({ receivedQuantity: 5, conversion: null, unitPrice: 2, invoiceAmount: Number.NaN }).ok, false);
    assert.equal(resolveReceiptCost({ receivedQuantity: 5, conversion: null, unitPrice: 2, invoiceAmount: -1 }).ok, false);
  });
});
