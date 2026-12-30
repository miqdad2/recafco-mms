import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asksForMoreThanMissing, missingOf, outstandingOf, quantityReviewProblem, type ReviewLine } from "../../lib/parts-requests/quantity-review";

const line = (over: Partial<ReviewLine> = {}): ReviewLine => ({ itemId: "a", description: "PUMP", unit: "PCS", requested: 4, received: 0, needed: 4, inStock: 1, purchaseUnit: null, conversion: null, ...over });
const check = (l: ReviewLine, quantity: number, reason = "") => quantityReviewProblem([l], new Map([[l.itemId, quantity]]), reason);

describe("quantity check on a Materials Request", () => {
  it("4 needed, 1 in stock: 3 are missing, a request for 4 asks for too much and one for 3 does not", () => {
    assert.equal(missingOf(line()), 3);
    assert.equal(asksForMoreThanMissing([line()]).length, 1);
    assert.equal(asksForMoreThanMissing([line({ requested: 3 })]).length, 0);
  });
  it("partly received: only the rest counts", () => {
    const l = line({ received: 1, needed: 3, inStock: 0 });
    assert.equal(outstandingOf(l), 3);
    assert.equal(asksForMoreThanMissing([l]).length, 0);
  });
  it("bought in whole boxes: 4 missing from a BOX of 9 is one box", () => {
    assert.equal(missingOf(line({ purchaseUnit: "BOX", conversion: 9, inStock: 0 })), 9);
  });
  it("a changed quantity needs a reason; an unchanged one does not", () => {
    assert.equal(check(line(), 4), null);
    assert.match(check(line(), 3) ?? "", /why the quantity changes/);
    assert.equal(check(line(), 3, "One is in stock"), null);
  });
  it("refuses more than the job needs, nothing at all, a wrong number and another item", () => {
    assert.match(check(line(), 5, "One is in stock") ?? "", /needs only 4/);
    assert.match(check(line(), 0, "One is in stock") ?? "", /At least one material/);
    for (const wrong of [-1, NaN, 1.234]) assert.match(check(line(), wrong, "One is in stock") ?? "", /Enter the quantity/);
    assert.match(quantityReviewProblem([line()], new Map([["b", 3]]), "One is in stock") ?? "", /Open it again/);
  });
});
