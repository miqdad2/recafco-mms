// Default password 123, the new-password rule and login email rules.
// Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_PASSWORD } from "@/lib/auth/default-password";
import { emailShortName, loginEmailProblem, normalizeLoginEmail } from "@/lib/auth/login-identifier";
import { newPasswordProblem } from "@/lib/auth/password-policy";

describe("default password", () => {
  it("is 123 (business requirement)", () => {
    assert.equal(DEFAULT_PASSWORD, "123");
  });

  it("can never be kept as the new password, with or without spaces", () => {
    assert.match(newPasswordProblem("123") ?? "", /default password/);
    assert.match(newPasswordProblem(" 123 ") ?? "", /default password/);
  });
});

describe("new password rule", () => {
  it("refuses short or guessable values", () => {
    for (const weak of ["1234567", "12345678", "87654321", "abcdefgh", "11111111", "aaaaaaaa", "password", "Recafco123", "recafco@123", "123123"]) {
      assert.ok(newPasswordProblem(weak), `should refuse ${weak}`);
    }
  });

  it("refuses the account's own sign-in names", () => {
    assert.ok(newPasswordProblem("dataentry", ["dataentry@recafco.com", "REC00125"]));
    assert.ok(newPasswordProblem("rec00125", ["dataentry@recafco.com", "REC00125"]));
    assert.ok(newPasswordProblem("Dataentry@recafco.com", ["dataentry@recafco.com"]));
  });

  it("accepts an ordinary password", () => {
    assert.equal(newPasswordProblem("Shift-B 2027", ["dataentry@recafco.com", "REC00125"]), null);
    assert.equal(newPasswordProblem("blue camel 42"), null);
  });
});

describe("login email rule (Edit Profile / Create User)", () => {
  it("normalizes case and spaces at the ends", () => {
    assert.equal(normalizeLoginEmail("  Ahmed.Ali@RECAFCO.com "), "ahmed.ali@recafco.com");
    assert.equal(emailShortName("ahmed.ali@recafco.com"), "ahmed.ali");
    assert.equal(emailShortName("ahmed.ali"), "ahmed.ali");
  });

  it("accepts a full email or a plain user name", () => {
    assert.equal(loginEmailProblem("ahmed.ali@recafco.com"), null);
    assert.equal(loginEmailProblem("superadmin@recafco.local"), null);
    assert.equal(loginEmailProblem("ahmed.ali"), null);
  });

  it("refuses empty, spaced or malformed values", () => {
    for (const bad of ["", "ahmed ali@recafco.com", "ahmed@", "@recafco.com", "a@b@c.com", "ahmed@recafco", "ahmed!"]) {
      assert.ok(loginEmailProblem(bad), `should refuse "${bad}"`);
    }
  });
});
