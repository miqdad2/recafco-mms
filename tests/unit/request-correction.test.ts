// Return Request for Correction — wording and rules. Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { askManagerToReturn, checkReturnReason, openRequestStep, returnBlockedReason, sameRequestLines, shortRequestNumber } from "@/lib/parts-requests/request-correction";
import { canTransition } from "@/lib/workflows/status-rules";

const N = "REC/STORE/PR/0071";
const clean = { received: 0, movements: 0, purchaseNumber: null };

describe("Return Request for Correction", () => {
  it("tells Data Entry the exact next step", () => {
    assert.equal(shortRequestNumber(N), "PR/0071");
    assert.equal(askManagerToReturn(N, "Approved"), "Request PR/0071 is approved. Ask your Manager to return it for correction.");
  });

  it("may be returned only while nothing was received, issued or purchased", () => {
    for (const s of ["Requested", "Approved", "Waiting Stock"]) assert.equal(returnBlockedReason(N, s, clean), null, s);
    assert.match(returnBlockedReason(N, "Partially Issued", clean)!, /received or issued/);
    assert.match(returnBlockedReason(N, "Approved", { ...clean, received: 1 })!, /received or issued/);
    assert.match(returnBlockedReason(N, "Approved", { ...clean, movements: 1 })!, /received or issued/);
    assert.match(returnBlockedReason(N, "Approved", { ...clean, purchaseNumber: "PUR/1" })!, /PUR\/1/);
    assert.match(returnBlockedReason(N, "Issued", clean)!, /already completed/);
  });

  it("status rules: back to Requested from Approved / Waiting Stock, never from Partially Issued / Issued", () => {
    assert.ok(canTransition("parts_request", "Approved", "Requested"));
    assert.ok(canTransition("parts_request", "Waiting Stock", "Requested"));
    assert.ok(!canTransition("parts_request", "Partially Issued", "Requested"));
    assert.ok(!canTransition("parts_request", "Issued", "Requested"));
  });

  it("needs a real reason", () => {
    assert.ok(checkReturnReason("  no "));
    assert.equal(checkReturnReason("Material is in stock"), null);
    assert.ok(checkReturnReason("x".repeat(1001)));
  });

  it("compares name, unit and quantity: 4 LITER is not 4 PCS", () => {
    const a = [{ description: "Oil", unit: "LITER", quantity: 4 }];
    assert.ok(sameRequestLines(a, [{ description: "oil ", unit: "liter", quantity: 4 }]));
    assert.ok(!sameRequestLines(a, [{ description: "Oil", unit: "PCS", quantity: 4 }]));
    assert.ok(!sameRequestLines(a, [{ description: "Oil", unit: "LITER", quantity: 3 }]));
    assert.ok(!sameRequestLines(a, []));
  });

  it("next step: stock on hand is never sent to Receive", () => {
    const base = { status: "Approved", returned: false, corrected: false, coveredByStock: false, jobCardLinesOpen: false, jobCardStockOnHand: false };
    assert.equal(openRequestStep({ ...base, coveredByStock: true }), "return");
    assert.equal(openRequestStep({ ...base, coveredByStock: true, jobCardLinesOpen: true, jobCardStockOnHand: true }), "process");
    assert.equal(openRequestStep(base), "receive");
    assert.equal(openRequestStep({ ...base, status: "Requested", returned: true }), "correct");
    assert.equal(openRequestStep({ ...base, status: "Requested", returned: true, corrected: true }), "approve");
  });
});
