import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { balanceCorrectionAdvice, coverageAfter, parseAmount, reasonProblem } from "@/lib/store/inventory-correction-rules";

const row = (id: string, type: string, day: string, quantity: number) => ({ id, type, day, quantity });

describe("Correct Inventory rules", () => {
  it("an excess receipt may go when the others cover every issue", () => {
    const rows = [row("a", "RECEIVED", "2026-12-28", 15), row("b", "RECEIVED", "2026-12-28", 15), row("i", "ISSUED", "2026-12-28", 15)];
    assert.deepEqual(coverageAfter(rows, "a"), { balance: 0, earlyIssues: [] });
    assert.deepEqual(coverageAfter(rows, "b"), { balance: 0, earlyIssues: [] });
  });
  it("shows a shortage", () => {
    assert.equal(coverageAfter([row("a", "RECEIVED", "2026-12-28", 15), row("i", "ISSUED", "2026-12-28", 15)], "a").balance, -15);
  });
  it("points out an issue dated before the stock that is left, but not one that was early already", () => {
    const rows = [row("a", "RECEIVED", "2026-12-20", 15), row("i", "ISSUED", "2026-12-21", 15), row("b", "RECEIVED", "2026-12-22", 15)];
    assert.deepEqual(coverageAfter(rows, "a"), { balance: 0, earlyIssues: ["i"] });
    assert.deepEqual(coverageAfter(rows, "b"), { balance: 0, earlyIssues: [] });
    assert.deepEqual(coverageAfter([row("i", "ISSUED", "2026-12-01", 5), ...rows, row("c", "RECEIVED", "2026-12-23", 5)], "c").earlyIssues, []);
  });
  it("reads amounts strictly", () => {
    assert.equal(parseAmount("1,250.5", 3), "1250.5");
    for (const bad of ["", "0", "-1", "1.2345", "abc", "1e3"]) assert.equal(parseAmount(bad, 3), null);
    assert.equal(parseAmount("0", 3, true), "0");
  });
  it("needs a real reason", () => {
    assert.ok(reasonProblem("  "));
    assert.equal(reasonProblem("Entered twice"), null);
  });
  it("says what to correct instead of only blocking", () => {
    assert.match(balanceCorrectionAdvice(15, "PCS"), /15 PCS is still in stock.*undo it/);
    assert.match(balanceCorrectionAdvice(-2, "PCS"), /more was issued than received/);
  });
});
