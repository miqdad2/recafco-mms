// Asset Document Renewal — client-safe rules (no database): document types,
// the status shown for a document, Kuwait calendar-day arithmetic and the
// expiry reminder schedule. Server code: lib/backend/assets/documents.ts and
// lib/backend/assets/expiry-reminders.ts.

export const DOCUMENT_CATEGORIES = [
  "vehicle_registration",
  "vehicle_insurance",
  "inspection_certificate",
  "operating_permit",
  "equipment_certificate",
  "photo",
  "other",
] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

type CategoryRule = {
  label: string;
  // Expiry is tracked for this type (an expiry date or "No Expiry").
  tracksExpiry: boolean;
  // An expiry date is mandatory (Daftar).
  requiresExpiry: boolean;
  // The asset date this document keeps up to date (one current document).
  assetField: "registration_expiry_date" | "insurance_expiry_date" | null;
};

export const DOCUMENT_CATEGORY_RULES: Record<DocumentCategory, CategoryRule> = {
  vehicle_registration: { label: "Vehicle Registration (Daftar)", tracksExpiry: true, requiresExpiry: true, assetField: "registration_expiry_date" },
  // Insurance keeps the asset's insurance date in step, so it needs one too.
  vehicle_insurance: { label: "Vehicle Insurance", tracksExpiry: true, requiresExpiry: true, assetField: "insurance_expiry_date" },
  inspection_certificate: { label: "Inspection Certificate", tracksExpiry: true, requiresExpiry: false, assetField: null },
  operating_permit: { label: "Operating Permit", tracksExpiry: true, requiresExpiry: false, assetField: null },
  equipment_certificate: { label: "Equipment Certificate", tracksExpiry: true, requiresExpiry: false, assetField: null },
  photo: { label: "Vehicle or Equipment Photo", tracksExpiry: false, requiresExpiry: false, assetField: null },
  other: { label: "Other Document", tracksExpiry: true, requiresExpiry: false, assetField: null },
};

export function isDocumentCategory(value: unknown): value is DocumentCategory {
  return typeof value === "string" && (DOCUMENT_CATEGORIES as readonly string[]).includes(value);
}

/**
 * The category an older upload (before document details existed) most likely
 * is, from its free-text document_type — used for display and as the default
 * when it is renewed. Never stored by itself.
 */
export function legacyCategoryOf(documentType: string): DocumentCategory {
  const t = documentType.trim().toLowerCase();
  if (t.startsWith("registration") || t.includes("daftar")) return "vehicle_registration";
  if (t.startsWith("insurance")) return "vehicle_insurance";
  if (t.startsWith("inspection")) return "inspection_certificate";
  if (t.startsWith("photo")) return "photo";
  if (t.startsWith("permit") || t.includes("operating permit")) return "operating_permit";
  if (t.includes("certificate")) return "equipment_certificate";
  return "other";
}

// ── Kuwait calendar days ─────────────────────────────────────────────────────

/** "YYYY-MM-DD" of an instant in Kuwait (UTC+3, no daylight saving). */
export function kuwaitDateKey(instant: Date): string {
  return new Date(instant.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
}

/** "YYYY-MM-DD" of a stored calendar date (Prisma @db.Date → UTC midnight). */
export function storedDateKey(date: Date | string): string {
  return typeof date === "string" ? date.slice(0, 10) : date.toISOString().slice(0, 10);
}

/** Whole calendar days from `fromKey` to `toKey` (negative when past). */
export function daysBetweenKeys(fromKey: string, toKey: string): number {
  return Math.round((Date.parse(`${toKey}T00:00:00Z`) - Date.parse(`${fromKey}T00:00:00Z`)) / 86_400_000);
}

export const EXPIRING_SOON_DAYS = 30;

export type DocumentStatus = "Valid" | "Expiring Soon" | "Expires Today" | "Expired" | "No Expiry" | "Expiry Not Entered";

export function documentStatus(
  doc: { category: DocumentCategory; expiryDate: string | null; noExpiry: boolean },
  todayKey: string
): { status: DocumentStatus; daysRemaining: number | null } {
  if (doc.expiryDate) {
    const days = daysBetweenKeys(todayKey, doc.expiryDate.slice(0, 10));
    if (days < 0) return { status: "Expired", daysRemaining: days };
    if (days === 0) return { status: "Expires Today", daysRemaining: 0 };
    if (days <= EXPIRING_SOON_DAYS) return { status: "Expiring Soon", daysRemaining: days };
    return { status: "Valid", daysRemaining: days };
  }
  if (doc.noExpiry || !DOCUMENT_CATEGORY_RULES[doc.category].tracksExpiry) return { status: "No Expiry", daysRemaining: null };
  return { status: "Expiry Not Entered", daysRemaining: null };
}

export function documentStatusTone(status: DocumentStatus): "green" | "amber" | "red" | "gray" {
  if (status === "Valid") return "green";
  if (status === "Expiring Soon") return "amber";
  if (status === "Expires Today" || status === "Expired") return "red";
  return "gray";
}

// ── Saving a document ────────────────────────────────────────────────────────

export type AssetDocumentDetails = {
  category: DocumentCategory;
  name: string;
  number: string;
  renewalDate: string; // YYYY-MM-DD or ""
  expiryDate: string; // YYYY-MM-DD or ""
  noExpiry: boolean;
  remindersEnabled: boolean;
  notes: string;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function isRealDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** The first problem with the details, in plain words, or null. Same check in the form and on the server. */
export function checkDocumentDetails(d: AssetDocumentDetails, todayKey: string): string | null {
  const rule = DOCUMENT_CATEGORY_RULES[d.category];
  if (!rule) return "Choose the document type.";
  if (d.category === "other" && d.name.trim() === "") return "Enter the document name.";
  if (d.name.length > 120) return "The document name is too long (120 letters at most).";
  if (d.number.length > 80) return "The document number is too long (80 letters at most).";
  if (d.notes.length > 1000) return "The notes are too long (1,000 letters at most).";
  if (d.renewalDate && !isRealDate(d.renewalDate)) return "Enter a valid renewal date.";
  if (d.expiryDate && !isRealDate(d.expiryDate)) return "Enter a valid expiry date.";
  if (d.renewalDate && daysBetweenKeys(todayKey, d.renewalDate) > 0) return "The renewal date cannot be in the future.";
  if (rule.requiresExpiry && !d.expiryDate) {
    return d.category === "vehicle_registration" ? "Enter the expiry date shown on the registration (Daftar)." : `Enter the expiry date shown on the ${rule.label.toLowerCase()}.`;
  }
  if (d.expiryDate && d.noExpiry) return "Choose either an expiry date or No Expiry, not both.";
  if (rule.tracksExpiry && !rule.requiresExpiry && !d.expiryDate && !d.noExpiry) return "Enter the expiry date, or tick No Expiry.";
  if (d.renewalDate && d.expiryDate && daysBetweenKeys(d.renewalDate, d.expiryDate) < 0) return "The expiry date cannot be earlier than the renewal date.";
  return null;
}

// ── Expiry reminders ─────────────────────────────────────────────────────────

/** Days before expiry that get a reminder (0 = the expiry day itself). */
export const REMINDER_THRESHOLDS = [30, 15, 7, 1, 0] as const;

/**
 * The single reminder due for an expiry `daysRemaining` away, or null.
 * Only the most recent threshold reached counts, so a missed run sends one
 * up-to-date reminder instead of every older one. Expired: one per week.
 */
export function dueReminderKey(daysRemaining: number): string | null {
  if (daysRemaining > REMINDER_THRESHOLDS[0]) return null;
  if (daysRemaining > 0) {
    const t = [...REMINDER_THRESHOLDS].reverse().find((x) => x > 0 && daysRemaining <= x)!;
    return `before_${t}`;
  }
  if (daysRemaining === 0) return "expires_today";
  return `expired_week_${Math.floor((-daysRemaining - 1) / 7)}`;
}

export function reminderText(daysRemaining: number): string {
  if (daysRemaining > 1) return `expires in ${daysRemaining} days`;
  if (daysRemaining === 1) return "expires tomorrow";
  if (daysRemaining === 0) return "expires today";
  const ago = -daysRemaining;
  return `expired ${ago} ${ago === 1 ? "day" : "days"} ago`;
}
