// Service Contracts & Warranty (client-safe, pure).
//
// One table (service_contracts) holds both record types; record_type only
// changes the wording, never the workflow. Rows saved before warranties
// existed have record_type = 'service_contract' through the column default,
// and anything unrecognised is read as a service contract.

export const MODULE_TITLE = "Service Contracts & Warranty";
export const MODULE_DESCRIPTION = "Manage service agreements, equipment warranties, expiry dates, and renewal schedules.";

export const RECORD_TYPES = ["service_contract", "warranty"] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

export type RecordTypeFilter = "all" | RecordType;

/** A stored or submitted value, read safely: only an exact "warranty" is a warranty. */
export function readRecordType(value: unknown): RecordType {
  return value === "warranty" ? "warranty" : "service_contract";
}

/** A submitted value that must be one of the two types; null when missing or unknown. */
export function parseRecordType(value: unknown): RecordType | null {
  return typeof value === "string" && (RECORD_TYPES as readonly string[]).includes(value) ? (value as RecordType) : null;
}

export function readRecordTypeFilter(value: unknown): RecordTypeFilter {
  return value === "service_contract" || value === "warranty" ? value : "all";
}

type Wording = {
  typeLabel: string;
  title: string;
  titlePlaceholder: string;
  number: string;
  provider: string;
  startDate: string;
  endDate: string;
  scope: string;
  scopePlaceholder: string;
};

export const RECORD_WORDING: Record<RecordType, Wording> = {
  service_contract: {
    typeLabel: "Service Contract",
    title: "Contract title",
    titlePlaceholder: "e.g. Annual Maintenance Agreement",
    number: "Contract number",
    provider: "Service company",
    startDate: "Start date",
    endDate: "End date",
    scope: "Scope of service",
    scopePlaceholder: "What is covered under this contract?",
  },
  warranty: {
    typeLabel: "Warranty",
    title: "Warranty title",
    titlePlaceholder: "e.g. Manufacturer Warranty — Engine",
    number: "Warranty / certificate number",
    provider: "Warranty provider",
    startDate: "Warranty start date",
    endDate: "Warranty end date",
    scope: "Warranty coverage",
    scopePlaceholder: "What does this warranty cover?",
  },
};

export const RECORD_FILTER_OPTIONS: { value: RecordTypeFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "service_contract", label: "Service Contracts" },
  { value: "warranty", label: "Warranty" },
];

/** Attachment categories offered when uploading; stored as document_type. */
export const CONTRACT_DOCUMENT_TYPES = ["Contract Document", "Warranty Certificate", "Invoice", "Photo", "Other Document"] as const;

export function defaultDocumentType(type: RecordType): (typeof CONTRACT_DOCUMENT_TYPES)[number] {
  return type === "warranty" ? "Warranty Certificate" : "Contract Document";
}

export const ATTACHMENTS_HELP = "Attach service contracts, warranty certificates, invoices, photos, or other related documents.";
