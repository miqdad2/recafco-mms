// Sign-in identifier rules: email, email short name or Employee ID.
// Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { employeeIdProblem, normalizeEmployeeId, parseLoginIdentifier } from "@/lib/auth/login-identifier";

describe("Employee ID normal form", () => {
  it("ignores case and spaces, keeps hyphens", () => {
    assert.equal(normalizeEmployeeId("ab 12"), "AB12");
    assert.equal(normalizeEmployeeId("ab12"), "AB12");
    assert.equal(normalizeEmployeeId(" ab-12 "), "AB-12");
    assert.equal(normalizeEmployeeId("rec\t001 25"), "REC00125");
    assert.notEqual(normalizeEmployeeId("ab-12"), normalizeEmployeeId("ab12"), "a hyphen keeps IDs distinct");
  });

  it("accepts letters, numbers and simple separators", () => {
    for (const ok of ["REC00125", "AB-12", "EMP.7", "KW/2026/15", "A"]) assert.equal(employeeIdProblem(ok), null, ok);
    assert.equal(employeeIdProblem(""), null, "empty means none");
  });

  it("refuses @, punctuation, a leading separator and over 40 characters", () => {
    for (const bad of ["AB@12", "A#1", "-AB12", "AB<12>", "X".repeat(41), "AB,12"]) assert.ok(employeeIdProblem(normalizeEmployeeId(bad)), bad);
  });
});

describe("Sign-in field", () => {
  it("treats anything with @ as an email only", () => {
    assert.deepEqual(parseLoginIdentifier("  Employee@RECAFCO.com "), { kind: "email", email: "employee@recafco.com", rateKey: "employee@recafco.com" });
  });

  it("treats a value without @ as a short name or an Employee ID", () => {
    assert.deepEqual(parseLoginIdentifier(" DataEntry "), { kind: "name", shortName: "dataentry", employeeId: "DATAENTRY", rateKey: "dataentry" });
    assert.deepEqual(parseLoginIdentifier("rec 00125"), { kind: "name", shortName: "rec 00125", employeeId: "REC00125", rateKey: "rec00125" });
  });

  it("one rate-limit bucket for every spelling of the same Employee ID", () => {
    assert.equal(parseLoginIdentifier("REC 00125")?.rateKey, parseLoginIdentifier("rec00125")?.rateKey);
  });

  it("nothing typed is not an identifier", () => {
    assert.equal(parseLoginIdentifier("   "), null);
  });
});
