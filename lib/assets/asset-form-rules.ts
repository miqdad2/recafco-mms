import { CODE_TOKEN, NEEDS_REVIEW_LEAF, blankIfPlaceholder, extractNoteField } from "@/lib/assets/asset-excel-mapping";

// Add Asset / Edit Asset — client-safe rules shared by the form and the
// server (lib/backend/assets/save-asset.ts).

export const ASSET_STATUSES = ["Active", "In Use", "Under Maintenance", "Breakdown", "Waiting for Parts", "Out of Service", "Retired"];

export const ASSET_FORM_FIELDS = [
  "category", "asset_name", "model_input", "file_number", "plate_number", "chassis_number",
  "colour", "registration_expiry_date", "location", "assigned_operator_driver", "status", "remarks",
] as const;
export type AssetFormField = (typeof ASSET_FORM_FIELDS)[number];
export type AssetFormValues = Record<AssetFormField, string>;
export type AssetFieldErrors = Partial<Record<AssetFormField, string>>;

export const ASSET_FIELD_LABELS: Record<AssetFormField, string> = {
  category: "Asset Type",
  asset_name: "Make / Asset Name",
  model_input: "Model / Year",
  file_number: "File No.",
  plate_number: "Plate No.",
  chassis_number: "Chassis No.",
  colour: "Colour",
  // "Expires On" is assets.registration_expiry_date: the register sheet's
  // expiry column, and the date a current Daftar document sets.
  registration_expiry_date: "Registration Expires On",
  location: "Department / Location",
  assigned_operator_driver: "Responsible Person / Driver",
  status: "Status",
  remarks: "Remarks",
};

export const EMPTY_ASSET_VALUES: AssetFormValues = {
  category: "", asset_name: "", model_input: "", file_number: "", plate_number: "", chassis_number: "",
  colour: "", registration_expiry_date: "", location: "", assigned_operator_driver: "", status: "Active", remarks: "",
};

export type AssetTypeChoices = { inUse: string[]; other: string[] };

// The same length limit as the category administration.
export const ASSET_TYPE_MAX = 80;

/** "  air   dryer" and "AIR DRYER" → "Air Dryer"; "CNC machine" → "CNC Machine"; "HVAC" stays. */
export function normalAssetTypeName(raw: string): string {
  const text = raw.normalize("NFC").replace(/[\u200B-\u200F\u2060\uFEFF]/g, "").replace(/\s+/g, " ").trim();
  const base = text === text.toUpperCase() && text.split(" ").some((word) => word.length > 4) ? text.toLowerCase() : text;
  return base.split(" ").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

/** The middle of an asset code: "Generator" → GEN, "Air Dryer" → AIRDRYER. */
export function assetCodeToken(category: string): string {
  return CODE_TOKEN[category] ?? (category.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) || "ASSET");
}

// Types that carry a plate and a registration. For every other type, and any
// type staff add, those fields are optional and wait under More details.
const VEHICLE_TYPES = new Set(["car", "pickup", "bus", "truck", "half lorry", "tanker", "trailer", "loader", "bobcat", "forklift", "crane", "excavator", NEEDS_REVIEW_LEAF.toLowerCase()]);

const NAME_EXAMPLES: Record<string, string> = {
  car: "Toyota - Land Cruiser", pickup: "Toyota - Hilux", bus: "Tata - Bus", generator: "Perkins - Generator",
  "welding machine": "Lincoln - Welding Machine", compressor: "Atlas Copco - Compressor", "tower light": "Generac - Tower Light",
};
const SPEC_EXAMPLES: Record<string, string> = { generator: "320 KVA", "welding machine": "400 A", compressor: "185 CFM", "tower light": "4 x 1000 W", manlift: "26 m" };

export function assetTypeProfile(category: string) {
  const key = category.trim().toLowerCase();
  const equipment = key !== "" && !VEHICLE_TYPES.has(key);
  return {
    equipment,
    namePlaceholder: `e.g. ${NAME_EXAMPLES[key] ?? (equipment ? `Make - ${category}` : "Toyota - Land Cruiser")}`,
    modelLabel: equipment ? "Model / Specification" : "Model / Year",
    modelPlaceholder: equipment ? (SPEC_EXAMPLES[key] ? `e.g. ${SPEC_EXAMPLES[key]}` : "Model, size or capacity") : "e.g. 2022",
    // resolveModelAndYear: four digits alone are stored as a year.
    modelHint: equipment ? "Include the unit. Four digits alone are saved as a year." : "The model year, for example 2022.",
  };
}

/** A real calendar date in "YYYY-MM-DD" (31 Feb is not one). */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value && date.getUTCFullYear() >= 1900;
}

/** "2026-12-30" → "30 Dec 2026" (a calendar date: no time zone shift). */
export function formatAssetDate(value: string): string {
  if (!isCalendarDate(value)) return "";
  return new Date(`${value}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export function validateAssetValues(values: Partial<AssetFormValues>): AssetFieldErrors {
  const errors: AssetFieldErrors = {};
  const name = values.asset_name?.trim();
  if (name !== undefined) {
    if (name.length < 2) errors.asset_name = "Enter the make or asset name (at least 2 characters).";
    else if (name.length > 160) errors.asset_name = `Use 160 characters or fewer (now ${name.length}).`;
  }
  if (values.category !== undefined && values.category.trim().length < 2) errors.category = "Select an asset type.";
  const date = values.registration_expiry_date?.trim();
  if (date && !isCalendarDate(date)) errors.registration_expiry_date = "Enter a valid date.";
  // File No. and Colour are stored together in one "A: x | B: y" text.
  for (const field of ["file_number", "colour"] as const) {
    if (values[field]?.includes("|")) errors[field] = "The | character cannot be used here.";
  }
  if (values.status !== undefined && !ASSET_STATUSES.includes(values.status)) errors.status = "Select a status.";
  return errors;
}

const NOTE_LABELS = { file_number: "File #", colour: "Colour" } as const;

/**
 * File No. and Colour live inside `notes` ("Excel Sr#: 1 | File #: 61461 |
 * Colour: Grey | …"). Replaces only that part; everything else stays.
 */
export function setNoteField(notes: string | null, field: keyof typeof NOTE_LABELS, value: string): string | null {
  const label = NOTE_LABELS[field];
  if (extractNoteField(notes, label) === value) return notes;
  const parts = (notes ?? "").split("|").map((part) => part.trim()).filter(Boolean);
  const at = parts.findIndex((part) => part.toLowerCase().startsWith(`${label.toLowerCase()}:`));
  if (at >= 0) parts.splice(at, 1, ...(value ? [`${label}: ${value}`] : []));
  else if (value) parts.push(`${label}: ${value}`);
  return parts.length ? parts.join(" | ") : null;
}

type StoredAsset = {
  category: string; asset_name: string; model: string | null; model_year: number | null; notes: string | null;
  plate_number: string | null; chassis_number: string | null; registration_expiry_date: Date | null;
  location: string | null; assigned_operator_driver: string | null; status: string; remarks: string | null;
};

/** What the form shows for a stored asset. */
export function assetFormValues(asset: StoredAsset): AssetFormValues {
  return {
    category: asset.category,
    asset_name: asset.asset_name,
    model_input: asset.model_year ? String(asset.model_year) : asset.model ?? "",
    file_number: extractNoteField(asset.notes, "File #"),
    plate_number: asset.plate_number ?? "",
    chassis_number: asset.chassis_number ?? "",
    colour: extractNoteField(asset.notes, "Colour"),
    registration_expiry_date: asset.registration_expiry_date?.toISOString().slice(0, 10) ?? "",
    location: asset.location ?? "",
    assigned_operator_driver: asset.assigned_operator_driver ?? "",
    status: asset.status,
    remarks: asset.remarks ?? "",
  };
}

/** "N/A" or "-" typed as a model means nothing, as in the Excel import. */
export const normalModelInput = (value: string) => blankIfPlaceholder(value.trim());
