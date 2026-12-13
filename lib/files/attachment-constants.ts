// Shared between client wizard components and server actions — plain data only.

// File rows in the current single-request wizards (New Job Card, Materials
// Request). Stays 5 while those files travel inside one request (60 MB
// limit); the policy batch limit (lib/files/upload-policy.ts, 20 files /
// 200 MB) applies once files are uploaded one by one.
export const MAX_ATTACHMENT_ROWS = 5;

export { ATTACHMENT_ACCEPT as ATTACHMENT_FILE_ACCEPT } from "@/lib/files/upload-policy";

export const JOB_CARD_ATTACHMENT_CATEGORIES = [
  "Problem Photo",
  "Before Repair Photo",
  "After Repair Photo",
  "Technician Work Photo",
  "Inspection Report",
  "Service Report",
  "Quotation",
  "Invoice",
  "Other Document",
] as const;

export const PARTS_REQUEST_ATTACHMENT_CATEGORIES = [
  "Request Document",
  "Material Photo",
  "Received Material Photo",
  "Delivery Note",
  "Invoice",
  "Supplier Document",
  "Other Document",
] as const;
