// Service Contracts & Warranty: record type and form rules.
// Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseServiceContractForm } from "@/lib/assets/service-contract-form";
import {
  defaultDocumentType,
  parseRecordType,
  readRecordType,
  readRecordTypeFilter,
  RECORD_WORDING,
} from "@/lib/assets/service-contract-record";
import { attachmentRequest } from "@/lib/files/upload-contract";

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

const valid = {
  record_type: "service_contract",
  asset_id: "6f1f0b6e-1d2a-4c55-9e4b-6a3b8a9e0c11",
  contract_title: "Annual Maintenance Agreement",
  service_company: "Gulf Services Co.",
  start_date: "2026-01-01",
  end_date: "2026-12-31",
};

describe("Record type", () => {
  it("reads existing rows safely: anything but an exact 'warranty' is a service contract", () => {
    assert.equal(readRecordType("service_contract"), "service_contract");
    assert.equal(readRecordType("warranty"), "warranty");
    assert.equal(readRecordType(null), "service_contract");
    assert.equal(readRecordType("Warranty"), "service_contract");
  });

  it("a submitted type must be one of the two", () => {
    assert.equal(parseRecordType("warranty"), "warranty");
    assert.equal(parseRecordType(""), null);
    assert.equal(parseRecordType("contract"), null);
  });

  it("filter values fall back to All", () => {
    assert.equal(readRecordTypeFilter("warranty"), "warranty");
    assert.equal(readRecordTypeFilter("service_contract"), "service_contract");
    assert.equal(readRecordTypeFilter("bogus"), "all");
    assert.equal(readRecordTypeFilter(undefined), "all");
  });

  it("warranty wording and the first attachment category follow the type", () => {
    assert.equal(RECORD_WORDING.warranty.provider, "Warranty provider");
    assert.equal(RECORD_WORDING.warranty.startDate, "Warranty start date");
    assert.equal(RECORD_WORDING.warranty.endDate, "Warranty end date");
    assert.equal(RECORD_WORDING.service_contract.provider, "Service company");
    assert.equal(defaultDocumentType("warranty"), "Warranty Certificate");
    assert.equal(defaultDocumentType("service_contract"), "Contract Document");
  });
});

describe("Service Contract / Warranty form", () => {
  it("accepts the original required fields and keeps optional ones empty", () => {
    const result = parseServiceContractForm(form(valid));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.record_type, "service_contract");
    assert.equal(result.value.contract_number, null);
    assert.equal(result.value.renewal_date, null);
    assert.equal(result.value.service_frequency, "One-time");
    assert.equal(result.value.start_date.toISOString(), "2026-01-01T00:00:00.000Z");
  });

  it("requires a record type", () => {
    const result = parseServiceContractForm(form({ ...valid, record_type: "" }));
    assert.deepEqual(result, { ok: false, field: "record_type", error: "Record type is required." });
  });

  it("uses warranty wording in its messages", () => {
    const result = parseServiceContractForm(form({ ...valid, record_type: "warranty", service_company: "" }));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.field, "service_company");
    assert.equal(result.error, "Warranty provider is required.");
  });

  it("keeps the end-not-before-start rule", () => {
    const result = parseServiceContractForm(form({ ...valid, end_date: "2025-12-31" }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.field, "end_date");
    assert.equal(parseServiceContractForm(form({ ...valid, end_date: "2026-01-01" })).ok, true, "same day is allowed");
  });

  it("refuses impossible dates instead of shifting them", () => {
    const result = parseServiceContractForm(form({ ...valid, start_date: "2026-02-30" }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.field, "start_date");
    const renewal = parseServiceContractForm(form({ ...valid, renewal_date: "31/12/2026" }));
    assert.equal(renewal.ok, false);
    if (!renewal.ok) assert.equal(renewal.field, "renewal_date");
  });
});

describe("Upload request kinds", () => {
  const base = {
    id: "0b6a1c1e-0f3e-4a5b-8c1d-2e3f4a5b6c7d",
    batch: "1b6a1c1e-0f3e-4a5b-8c1d-2e3f4a5b6c7d",
    parent: "2b6a1c1e-0f3e-4a5b-8c1d-2e3f4a5b6c7d",
    name: "warranty.pdf",
    category: "Warranty Certificate",
  };
  it("accepts the two contract kinds", () => {
    assert.equal(attachmentRequest.safeParse({ ...base, kind: "contract" }).success, true);
    assert.equal(attachmentRequest.safeParse({ ...base, kind: "new-contract" }).success, true);
    assert.equal(attachmentRequest.safeParse({ ...base, kind: "warranty" }).success, false);
  });
  it("still refuses path characters in file names", () => {
    assert.equal(attachmentRequest.safeParse({ ...base, kind: "contract", name: "../evil.pdf" }).success, false);
  });
});
