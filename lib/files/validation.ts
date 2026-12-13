import {
  ATTACHMENT_MIME_TYPES,
  ATTACHMENT_POLICY,
  checkAttachmentFile,
  UNSUPPORTED_ATTACHMENT_MESSAGE,
} from "@/lib/files/upload-policy";

export const PRIVATE_FILE_BUCKETS = ["work-order-files", "asset-files", "purchase-files"] as const;

export type PrivateFileBucket = (typeof PRIVATE_FILE_BUCKETS)[number];

/** Per-file limit used when Admin Settings cannot be read (lib/files/upload-policy.ts). */
export const MAX_PRIVATE_FILE_SIZE: number = ATTACHMENT_POLICY.defaultMaxFileBytes;

export const ALLOWED_PRIVATE_FILE_TYPES: ReadonlySet<string> = new Set<string>(ATTACHMENT_MIME_TYPES);

export function validatePrivateFile(file: File) {
  return validatePrivateFileWithOptions(file, {
    maxSizeBytes: MAX_PRIVATE_FILE_SIZE,
    allowedTypes: ALLOWED_PRIVATE_FILE_TYPES
  });
}

/**
 * Size and declared type of an ordinary attachment. The limit passed in is
 * never allowed above the policy ceiling (100 MB).
 */
export function validatePrivateFileWithOptions(
  file: File,
  options: { maxSizeBytes: number; allowedTypes: ReadonlySet<string> | readonly string[] }
) {
  return checkAttachmentFile(file, { maxFileBytes: options.maxSizeBytes, allowedTypes: options.allowedTypes });
}

// File content check — the browser-declared type is only a claim. The file
// name must end in an extension of that type and the first bytes must be
// that format's signature, so a renamed program or web page is refused.
// Legacy .doc / .xls are OLE files; Office also saves them as ZIP (docx /
// xlsx renamed) and Word as RTF, all of which open normally.
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const RTF = [0x7b, 0x5c, 0x72, 0x74, 0x66]; // "{\rtf"

const CONTENT_RULES: Record<string, { extensions: string[]; matches: (b: Uint8Array) => boolean; label: string }> = {
  "application/pdf": { extensions: [".pdf"], matches: (b) => indexOfBytes(b, [0x25, 0x50, 0x44, 0x46, 0x2d], 1024) >= 0, label: "PDF" },
  "image/jpeg": { extensions: [".jpg", ".jpeg"], matches: (b) => startsWith(b, [0xff, 0xd8, 0xff]), label: "JPG photo" },
  "image/png": { extensions: [".png"], matches: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), label: "PNG image" },
  "image/webp": { extensions: [".webp"], matches: (b) => startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b.subarray(8), [0x57, 0x45, 0x42, 0x50]), label: "WEBP image" },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { extensions: [".xlsx"], matches: (b) => startsWith(b, ZIP), label: "Excel file" },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { extensions: [".docx"], matches: (b) => startsWith(b, ZIP), label: "Word file" },
  "application/vnd.ms-excel": { extensions: [".xls"], matches: (b) => startsWith(b, OLE) || startsWith(b, ZIP), label: "Excel file" },
  "application/msword": { extensions: [".doc"], matches: (b) => startsWith(b, OLE) || startsWith(b, ZIP) || startsWith(b, RTF), label: "Word file" },
};

function startsWith(bytes: Uint8Array, signature: number[]) {
  return bytes.length >= signature.length && signature.every((value, i) => bytes[i] === value);
}

function indexOfBytes(bytes: Uint8Array, signature: number[], within: number) {
  const end = Math.min(bytes.length - signature.length, within);
  for (let i = 0; i <= end; i++) if (startsWith(bytes.subarray(i), signature)) return i;
  return -1;
}

/**
 * Checks that the file really is the type it claims to be (extension and
 * content). Returns a message for the user, or null when it is fine. Call
 * after validatePrivateFileWithOptions (which checks size and allowed type).
 */
export async function checkFileContent(file: File): Promise<string | null> {
  const rule = CONTENT_RULES[file.type];
  if (!rule) return UNSUPPORTED_ATTACHMENT_MESSAGE;
  const extension = file.name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
  const head = new Uint8Array(await file.slice(0, 2048).arrayBuffer());
  if (!rule.extensions.includes(extension) || !rule.matches(head)) {
    return `This file is not a real ${rule.label} (its name or contents do not match). Please attach the original file.`;
  }
  return null;
}

export function safeStorageName(name: string) {
  const cleanName = name.replace(/[^a-zA-Z0-9.\-_]/g, "-").replace(/-+/g, "-");
  return cleanName || "upload.bin";
}

/** Longest stored file-name part (keeps full paths well inside Windows limits). */
export const MAX_STORED_NAME_LENGTH = 80;

/**
 * The name a new upload is stored under: `{timestamp}-{random}-{safe name}`.
 * `randomHex` must be at least 16 hex characters from a CSPRNG (the caller
 * supplies it, so this stays usable in the browser bundle and in tests). The
 * safe name is cut to MAX_STORED_NAME_LENGTH, keeping its extension, which the
 * download route uses to choose the content type. The original file name is
 * kept only in the database row.
 */
export function buildStoredFileName(originalName: string, randomHex: string, now: number = Date.now()) {
  if (!/^[0-9a-f]{16,}$/.test(randomHex)) throw new Error("A random storage token is required.");
  let safe = safeStorageName(originalName);
  if (safe.length > MAX_STORED_NAME_LENGTH) {
    const extension = safe.match(/\.[a-zA-Z0-9]{1,10}$/)?.[0] ?? "";
    safe = safe.slice(0, MAX_STORED_NAME_LENGTH - extension.length) + extension;
  }
  return `${now}-${randomHex}-${safe}`;
}

/**
 * Some upload forms pair a normal file input with a camera-capture input under
 * the same `name` (either/or — only one is ever actually filled by the user).
 * `FormData.get()` only returns the first entry, which may be the empty one if
 * the unused input happens to come first in the DOM. This scans every entry
 * for that name and returns the first one that actually has content.
 */
export function pickUploadedFile(formData: FormData, name: string): File | null {
  for (const entry of formData.getAll(name)) {
    if (entry instanceof File && entry.size > 0) return entry;
  }
  return null;
}
