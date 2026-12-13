import { ATTACHMENT_POLICY } from "@/lib/files/upload-policy";

export const MAX_ATTACHMENT_ROWS = ATTACHMENT_POLICY.maxFilesPerBatch;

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
