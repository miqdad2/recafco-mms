// Upload policy: the one place upload limits and file types are defined.
//
// Plain data and pure functions only (no "server-only", no Node APIs) so the
// browser can use the same numbers to warn early. The server stays
// authoritative: every upload path re-checks with these rules (and the
// content check in lib/files/validation.ts) before anything is stored.
//
// Two kinds of upload, deliberately separate:
//   - ordinary attachments (photos and documents kept on a Job Card,
//     Materials Request, asset or purchase request), and
//   - Excel import files, which are read once and never stored.

export const BYTES_PER_MB = 1024 * 1024;

/** File types an ordinary attachment may have (browser-declared MIME type). */
export const ATTACHMENT_MIME_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

/** `accept` attribute for ordinary attachment file inputs. */
export const ATTACHMENT_ACCEPT = ".pdf,.jpg,.jpeg,.png,.webp,.xls,.xlsx,.doc,.docx";

export const ATTACHMENT_TYPES_LABEL = "PDF, JPG, PNG, WEBP, XLS, XLSX, DOC, or DOCX";

export const UNSUPPORTED_ATTACHMENT_MESSAGE = `Unsupported file type. Use ${ATTACHMENT_TYPES_LABEL}.`;

export const ATTACHMENT_POLICY = {
  /**
   * Hard ceiling for one file. Admin Settings (app_settings.max_upload_size_mb)
   * chooses the per-file limit, but never above this.
   */
  maxFileBytesCeiling: 100 * BYTES_PER_MB,
  /**
   * Per-file limit used when Admin Settings has no usable value or cannot be
   * read. Equal to the limit in force before this policy existed.
   */
  defaultMaxFileBytes: 10 * BYTES_PER_MB,
  largeFileThreshold: 25 * BYTES_PER_MB,
  /** Files in one upload section / batch (not a lifetime limit per record). */
  maxFilesPerBatch: 20,
  /** Total size of one batch. */
  maxBatchBytes: 500 * BYTES_PER_MB,
} as const;

/** Highest value Admin Settings accepts for "max upload size (MB)". */
export const MAX_UPLOAD_SIZE_SETTING_MB = ATTACHMENT_POLICY.maxFileBytesCeiling / BYTES_PER_MB;

/** Excel import files (asset import, Item Code import, Opening Stock import). */
export const IMPORT_FILE_POLICY = {
  maxFileBytes: 10 * BYTES_PER_MB,
  accept: ".xlsx",
} as const;

export const IMPORT_FILE_TOO_LARGE_MESSAGE = `File is too large. Maximum size is ${IMPORT_FILE_POLICY.maxFileBytes / BYTES_PER_MB} MB.`;

/** "10 MB", "24.5 MB". */
export function formatMegabytes(bytes: number): string {
  return `${Number((bytes / BYTES_PER_MB).toFixed(1))} MB`;
}

/**
 * Per-file limit in bytes from the Admin Settings value (megabytes). A value
 * that is missing, not a number or below 1 falls back to the default; a value
 * above the ceiling is capped, so a stored setting can never raise the limit
 * past the policy.
 */
export function effectiveMaxFileBytes(settingMb: unknown): number {
  const mb = typeof settingMb === "number" ? settingMb : Number(settingMb);
  if (settingMb === null || settingMb === undefined || !Number.isFinite(mb) || mb < 1) {
    return ATTACHMENT_POLICY.defaultMaxFileBytes;
  }
  return Math.min(Math.floor(mb * BYTES_PER_MB), ATTACHMENT_POLICY.maxFileBytesCeiling);
}

type FileFacts = { size: number; type: string };

/**
 * Size and declared-type check for one ordinary attachment. Returns a message
 * for the user, or null. The content check (extension + file signature) is
 * separate: checkFileContent in lib/files/validation.ts.
 */
export function checkAttachmentFile(
  file: FileFacts,
  options: { maxFileBytes: number; allowedTypes?: ReadonlySet<string> | readonly string[] }
): string | null {
  const allowed = options.allowedTypes
    ? new Set<string>(options.allowedTypes as Iterable<string>)
    : new Set<string>(ATTACHMENT_MIME_TYPES);
  const maxFileBytes = Math.min(options.maxFileBytes, ATTACHMENT_POLICY.maxFileBytesCeiling);

  if (!file.size) return "Select a file before uploading.";
  if (file.size > maxFileBytes) {
    return `File is too large. Maximum size is ${formatMegabytes(maxFileBytes)}.`;
  }
  if (!allowed.has(file.type)) return UNSUPPORTED_ATTACHMENT_MESSAGE;
  return null;
}

/** Count and total-size check for one batch of ordinary attachments. */
export function checkAttachmentBatch(files: readonly { size: number }[]): string | null {
  if (files.length > ATTACHMENT_POLICY.maxFilesPerBatch) {
    return `Too many files: ${files.length}. You can add up to ${ATTACHMENT_POLICY.maxFilesPerBatch} files at a time.`;
  }
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > ATTACHMENT_POLICY.maxBatchBytes) {
    return `The files are ${formatMegabytes(total)} together. The limit is ${formatMegabytes(ATTACHMENT_POLICY.maxBatchBytes)} at a time.`;
  }
  return null;
}
