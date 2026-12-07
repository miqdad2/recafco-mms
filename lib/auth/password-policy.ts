// Rules for a password a user chooses for themselves (client-safe, pure).
// Kept deliberately small: a minimum length plus refusal of the values most
// likely to be guessed for an internal account. The default password given by
// Create User / Reset Password can never be kept.

import { DEFAULT_PASSWORD } from "@/lib/auth/default-password";

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export const PASSWORD_RULES_TEXT =
  "At least 8 characters, not the default password 123. Not a simple sequence or repeated character (such as 12345678), and not your email name or Employee ID.";

const COMMON = new Set([
  "password", "password1", "password12", "password123", "passw0rd", "p@ssw0rd", "p@ssword",
  "recafco", "recafco1", "recafco12", "recafco123", "recafco@123", "recafco2026", "recafco2027",
  "welcome1", "welcome123", "qwertyui", "qwerty123", "asdfghjk", "iloveyou", "letmein1", "admin123", "changeme",
  "kuwait123", "abcd1234", "abc12345", "1q2w3e4r", "zaq12wsx"
]);

function isSequence(value: string): boolean {
  const s = value.toLowerCase();
  if (s.length < 2) return false;
  const step = s.charCodeAt(1) - s.charCodeAt(0);
  if (step !== 1 && step !== -1) return false;
  for (let i = 2; i < s.length; i++) if (s.charCodeAt(i) - s.charCodeAt(i - 1) !== step) return false;
  return /^[0-9]+$|^[a-z]+$/.test(s);
}

/**
 * Problem with a new password, or null when it is acceptable. `identifiers`
 * are the account's sign-in names (email, email short name, Employee ID);
 * the password may not equal any of them.
 */
export function newPasswordProblem(password: string, identifiers: Array<string | null | undefined> = []): string | null {
  if (password.trim() === DEFAULT_PASSWORD) return "You cannot keep the default password. Choose your own.";
  if (password.length < PASSWORD_MIN_LENGTH) return `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
  if (password.length > PASSWORD_MAX_LENGTH) return `Use at most ${PASSWORD_MAX_LENGTH} characters.`;
  const lower = password.toLowerCase();
  if (/^(.)\1+$/.test(password)) return "Do not repeat one character.";
  if (isSequence(password)) return "Do not use a simple sequence such as 12345678.";
  if (COMMON.has(lower)) return "This password is too common. Choose another.";
  for (const id of identifiers) {
    const v = (id ?? "").trim().toLowerCase();
    if (v && (lower === v || lower === v.split("@")[0])) return "Do not use your email name or Employee ID as your password.";
  }
  return null;
}
