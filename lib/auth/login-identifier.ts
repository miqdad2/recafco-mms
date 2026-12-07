// Sign-in identifier rules (client-safe, pure).
//
// One field accepts a full email, the part of an email before "@" (the
// existing short name), or an Employee ID (profiles.employee_number). The
// Employee ID normal form must stay identical to the database unique index
// profiles_employee_number_normalized_key:
//   upper(regexp_replace(btrim(employee_number), '\s+', '', 'g'))
// Sign-in compares with that same SQL expression, so stored values that were
// saved before normalization still match.

export const EMPLOYEE_ID_MAX_LENGTH = 40;

// Letters, digits and simple separators. No "@", so an Employee ID can never
// look like an email.
const EMPLOYEE_ID_PATTERN = /^[A-Z0-9][A-Z0-9._/-]*$/;

/** "ab 12" → "AB12", "ab-12" → "AB-12". Whitespace is removed, hyphens kept. */
export function normalizeEmployeeId(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase();
}

/** Problem with an Employee ID already normalized; null when it can be saved. */
export function employeeIdProblem(normalized: string): string | null {
  if (!normalized) return null;
  if (normalized.length > EMPLOYEE_ID_MAX_LENGTH) return `Use at most ${EMPLOYEE_ID_MAX_LENGTH} characters.`;
  if (!EMPLOYEE_ID_PATTERN.test(normalized)) return "Use letters, numbers, hyphens, dots or slashes only (no @ or spaces).";
  return null;
}

export type LoginIdentifier =
  | { kind: "email"; email: string; rateKey: string }
  // No "@": an email short name or an Employee ID.
  | { kind: "name"; shortName: string; employeeId: string; rateKey: string };

/** How the sign-in field is looked up. Null when nothing usable was typed. */
export function parseLoginIdentifier(raw: string): LoginIdentifier | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("@")) {
    const email = trimmed.toLowerCase();
    return { kind: "email", email, rateKey: email };
  }
  const employeeId = normalizeEmployeeId(trimmed);
  return { kind: "name", shortName: trimmed.toLowerCase(), employeeId, rateKey: employeeId.toLowerCase() };
}

/**
 * Login email as saved (lower case, trimmed). Accounts may use a full email
 * or a plain user name without "@" (the Create User form always allowed it).
 */
export function normalizeLoginEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Problem with a normalized login email / user name; null when it can be saved. */
export function loginEmailProblem(email: string): string | null {
  if (!email) return "Enter an email address.";
  if (email.length > 320) return "Use at most 320 characters.";
  if (/\s/.test(email)) return "Spaces are not allowed.";
  if (email.includes("@")) {
    return /^[^@]+@[^@]+\.[^@]+$/.test(email) ? null : "Enter a valid email address.";
  }
  return /^[a-z0-9][a-z0-9._-]*$/.test(email) ? null : "Use letters, numbers, dots, hyphens or underscores.";
}

/** The part of a login email before "@" (the whole value when there is none). */
export function emailShortName(email: string): string {
  return email.toLowerCase().split("@")[0];
}
