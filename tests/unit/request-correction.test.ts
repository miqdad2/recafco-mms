// Return Request for Correction — wording and rules. Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { askManagerToReturn, checkReturnReason, editMaterialsNextStep, materialsLockFor, openRequestStatusLabel, openRequestMessage, openRequestStep, returnBlockedReason, sameRequestLines, shortRequestNumber } from "@/lib/parts-requests/request-correction";
import { awaitsApproval } from "@/lib/parts-requests/approval-rule";
import { stockNeedText } from "@/lib/work-orders/stock-need";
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

  it("a shortage request waits for approval; stock on hand can still be issued meanwhile", () => {
    const base = { status: "Requested", returned: false, corrected: false, coveredByStock: false, jobCardLinesOpen: true, jobCardStockOnHand: false, needsApproval: true };
    assert.equal(openRequestStep(base), "await_approval");
    assert.equal(openRequestStep({ ...base, needsApproval: false }), "receive");
    assert.match(openRequestMessage("await_approval", N, "Requested", false), /PR\/0071.*approv/i);
    // The same rule for every request, however it was made; one approval covers all its deliveries.
    assert.ok(awaitsApproval({ status: "Requested", approved_by: null }));
    assert.ok(awaitsApproval({ status: "Partially Issued", approved_by: null }), "received under the old rule, never approved");
    assert.ok(!awaitsApproval({ status: "Partially Issued", approved_by: "manager" }));
    assert.ok(!awaitsApproval({ status: "Approved", approved_by: "manager" }));
    assert.ok(!awaitsApproval({ status: "Issued", approved_by: null }));
  });

  it("says what is in stock and what is missing", () => {
    assert.equal(stockNeedText({ available_now: 1, shortage_qty: 3 }), "1 in stock · 3 needed");
    assert.equal(stockNeedText({ available_now: 0, shortage_qty: 4 }), "0 in stock · 4 needed");
    assert.equal(stockNeedText({ available_now: 9, shortage_qty: 0 }), null);
  });

  it("what an open request allows on the Edit Materials list", () => {
    const none = { received: 0, movements: 0, purchaseNumber: null };
    assert.equal(materialsLockFor("Requested", false, none), "none");
    assert.equal(materialsLockFor("Requested", false, { ...none, movements: 2 }), "none", "issued from the shelf; the request itself did not move");
    assert.equal(materialsLockFor("Requested", true, none), "none");
    assert.equal(materialsLockFor("Requested", false, { ...none, purchaseNumber: "P1" }), "requested");
    assert.equal(materialsLockFor("Approved", false, none), "list");
    assert.equal(materialsLockFor("Waiting Stock", false, none), "list");
    assert.equal(materialsLockFor("Approved", false, { ...none, movements: 1 }), "requested");
    assert.equal(materialsLockFor("Partially Issued", false, { ...none, received: 1, movements: 1 }), "requested");
  });

  it("the exact status, and one next step", () => {
    const base = { status: "Requested", returned: false, needsApproval: false };
    assert.equal(openRequestStatusLabel({ ...base, needsApproval: true }), "Waiting for Manager approval");
    assert.match(openRequestStatusLabel({ ...base, status: "Partially Issued", needsApproval: true }), /^Partly received, .*approval$/);
    assert.equal(openRequestStatusLabel({ ...base, status: "Approved" }), "Approved");
    assert.equal(openRequestStatusLabel({ ...base, returned: true }), "Returned for correction");
    const help = askManagerToReturn(N, "Approved");
    assert.match(editMaterialsNextStep({ lock: "list", returned: false, needsApproval: false, help, canReturn: false }), /^Ask your Manager to return it for correction\./);
    assert.match(editMaterialsNextStep({ lock: "list", returned: false, needsApproval: false, help, canReturn: true }), /return this request for correction/);
  });
});
