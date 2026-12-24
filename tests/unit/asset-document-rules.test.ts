// Asset Document Renewal — pure rules: statuses, validation, Kuwait calendar
// days and the reminder schedule (lib/assets/document-rules.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkDocumentDetails,
  daysBetweenKeys,
  documentStatus,
  dueReminderKey,
  kuwaitDateKey,
  legacyCategoryOf,
  reminderText,
  type AssetDocumentDetails,
} from "@/lib/assets/document-rules";
import { getExpiryStatus } from "@/lib/assets/vehicle-status";

const base: AssetDocumentDetails = { category: "vehicle_registration", name: "", number: "", renewalDate: "", expiryDate: "2027-06-30", noExpiry: false, remindersEnabled: true, notes: "" };
const today = "2026-12-24";

describe("asset document rules", () => {
  it("Kuwait calendar day: 23:59 Kuwait is still today, 00:00 Kuwait is tomorrow", () => {
    assert.equal(kuwaitDateKey(new Date("2026-12-24T20:59:59Z")), "2026-12-24");
    assert.equal(kuwaitDateKey(new Date("2026-12-24T21:00:00Z")), "2026-12-25");
    assert.equal(daysBetweenKeys("2026-12-24", "2027-01-23"), 30);
    assert.equal(daysBetweenKeys("2026-12-24", "2026-12-23"), -1);
  });

  it("statuses", () => {
    const s = (expiryDate: string | null, noExpiry = false, category: AssetDocumentDetails["category"] = "inspection_certificate") =>
      documentStatus({ category, expiryDate, noExpiry }, today).status;
    assert.equal(s("2027-03-01"), "Valid");
    assert.equal(s("2027-01-23"), "Expiring Soon", "30 days");
    assert.equal(s("2026-12-25"), "Expiring Soon");
    assert.equal(s("2026-12-24"), "Expires Today");
    assert.equal(s("2026-12-23"), "Expired");
    assert.equal(s(null, true), "No Expiry");
    assert.equal(s(null, false, "photo"), "No Expiry");
    assert.equal(s(null, false), "Expiry Not Entered");
  });

  it("validation: Daftar needs an expiry; expiry not before renewal; no future renewal; real dates; no expiry vs date", () => {
    assert.equal(checkDocumentDetails(base, today), null);
    assert.match(checkDocumentDetails({ ...base, expiryDate: "" }, today)!, /expiry date shown on the registration/);
    assert.match(checkDocumentDetails({ ...base, category: "vehicle_insurance", expiryDate: "" }, today)!, /expiry date shown on the vehicle insurance/);
    assert.match(checkDocumentDetails({ ...base, renewalDate: "2027-07-01" }, "2027-07-02")!, /cannot be earlier than the renewal date/);
    assert.match(checkDocumentDetails({ ...base, renewalDate: "2026-12-25" }, today)!, /cannot be in the future/);
    assert.match(checkDocumentDetails({ ...base, expiryDate: "2027-02-30" }, today)!, /valid expiry date/);
    assert.match(checkDocumentDetails({ ...base, category: "inspection_certificate", expiryDate: "", noExpiry: false }, today)!, /or tick No Expiry/);
    assert.equal(checkDocumentDetails({ ...base, category: "inspection_certificate", expiryDate: "", noExpiry: true }, today), null);
    assert.match(checkDocumentDetails({ ...base, category: "inspection_certificate", noExpiry: true }, today)!, /not both/);
    assert.equal(checkDocumentDetails({ ...base, category: "photo", expiryDate: "", noExpiry: true }, today), null);
    assert.match(checkDocumentDetails({ ...base, category: "other", expiryDate: "", noExpiry: true }, today)!, /document name/);
    assert.equal(checkDocumentDetails({ ...base, renewalDate: "2026-12-24", expiryDate: "2026-12-24" }, today), null, "same day allowed");
  });

  it("reminder schedule: 30 / 15 / 7 / 1 / on the day / weekly after; only the latest due threshold", () => {
    assert.equal(dueReminderKey(31), null);
    assert.equal(dueReminderKey(30), "before_30");
    assert.equal(dueReminderKey(16), "before_30");
    assert.equal(dueReminderKey(15), "before_15");
    assert.equal(dueReminderKey(8), "before_15");
    assert.equal(dueReminderKey(7), "before_7");
    assert.equal(dueReminderKey(2), "before_7");
    assert.equal(dueReminderKey(1), "before_1");
    assert.equal(dueReminderKey(0), "expires_today");
    assert.equal(dueReminderKey(-1), "expired_week_0");
    assert.equal(dueReminderKey(-7), "expired_week_0");
    assert.equal(dueReminderKey(-8), "expired_week_1");
    assert.equal(dueReminderKey(-100), "expired_week_14", "a long-missed expiry gives one current reminder");
    assert.equal(reminderText(1), "expires tomorrow");
    assert.equal(reminderText(-3), "expired 3 days ago");
  });

  it("older uploads: category read from the free-text type, never stored", () => {
    assert.equal(legacyCategoryOf("Registration"), "vehicle_registration");
    assert.equal(legacyCategoryOf("Insurance"), "vehicle_insurance");
    assert.equal(legacyCategoryOf("Inspection"), "inspection_certificate");
    assert.equal(legacyCategoryOf("Photo"), "photo");
    assert.equal(legacyCategoryOf("Warranty"), "other");
  });

  it("vehicle expiry status uses Kuwait days and keeps its labels", () => {
    const todayKw = kuwaitDateKey(new Date());
    const plus = (n: number) => new Date(Date.parse(`${todayKw}T00:00:00Z`) + n * 86_400_000);
    assert.deepEqual(getExpiryStatus(plus(0)), { status: "Expiring Soon", daysRemaining: 0, tone: "amber" });
    assert.equal(getExpiryStatus(plus(-1)).status, "Expired");
    assert.equal(getExpiryStatus(plus(31)).status, "Valid");
    assert.equal(getExpiryStatus(null).status, "Missing");
  });
});
