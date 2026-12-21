// Service Contracts & Warranty form rules (client-safe, pure).
//
// The same rules as the original New Service Contract form (required asset,
// title, provider, start and end date; end not before start), plus the
// mandatory Record Type. Values are read from the form's field names, which
// are unchanged.

import { parseRecordType, RECORD_WORDING, type RecordType } from "./service-contract-record";

export type ServiceContractInput = {
  record_type: RecordType;
  asset_id: string;
  contract_title: string;
  contract_number: string | null;
  service_company: string;
  contact_person: string | null;
  phone: string | null;
  email: string | null;
  start_date: Date;
  end_date: Date;
  renewal_date: Date | null;
  service_frequency: string;
  scope_of_service: string | null;
  remarks: string | null;
};

export type ServiceContractField = keyof ServiceContractInput;
export type ServiceContractParse = { ok: true; value: ServiceContractInput } | { ok: false; error: string; field: ServiceContractField };

export const SERVICE_FREQUENCIES = ["One-time", "Monthly", "Quarterly", "Half-yearly", "Yearly", "As needed"] as const;

function text(data: FormData, name: string): string | null {
  const value = String(data.get(name) ?? "").trim();
  return value === "" ? null : value;
}

/** A calendar date typed as YYYY-MM-DD, stored as that day (UTC midnight, as before). */
function calendarDate(value: string | null): Date | null | "invalid" {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "invalid";
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? "invalid" : date;
}

export function parseServiceContractForm(data: FormData): ServiceContractParse {
  const recordType = parseRecordType(String(data.get("record_type") ?? ""));
  if (!recordType) return { ok: false, field: "record_type", error: "Record type is required." };
  const words = RECORD_WORDING[recordType];
  const fail = (field: ServiceContractField, error: string): ServiceContractParse => ({ ok: false, field, error });

  const assetId = text(data, "asset_id");
  const title = text(data, "contract_title");
  const company = text(data, "service_company");
  if (!assetId) return fail("asset_id", "Asset / Equipment is required.");
  if (!title) return fail("contract_title", `${words.title} is required.`);
  if (!company) return fail("service_company", `${words.provider} is required.`);

  const start = calendarDate(text(data, "start_date"));
  const end = calendarDate(text(data, "end_date"));
  const renewal = calendarDate(text(data, "renewal_date"));
  if (!start) return fail("start_date", `${words.startDate} is required.`);
  if (start === "invalid") return fail("start_date", `${words.startDate} is not a valid date.`);
  if (!end) return fail("end_date", `${words.endDate} is required.`);
  if (end === "invalid") return fail("end_date", `${words.endDate} is not a valid date.`);
  if (end < start) return fail("end_date", `${words.endDate} must be on or after ${words.startDate.toLowerCase()}.`);
  if (renewal === "invalid") return fail("renewal_date", "Renewal date is not a valid date.");

  const frequency = text(data, "service_frequency") ?? "One-time";

  return {
    ok: true,
    value: {
      record_type: recordType,
      asset_id: assetId,
      contract_title: title,
      contract_number: text(data, "contract_number"),
      service_company: company,
      contact_person: text(data, "contact_person"),
      phone: text(data, "phone"),
      email: text(data, "email"),
      start_date: start,
      end_date: end,
      renewal_date: renewal,
      service_frequency: frequency,
      scope_of_service: text(data, "scope_of_service"),
      remarks: text(data, "remarks"),
    },
  };
}
