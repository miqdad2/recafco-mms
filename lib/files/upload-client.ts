import { FILE_TOO_LARGE, UPLOAD_FAILED } from "./attachment-selection";
import { ATTACHMENT_POLICY } from "./upload-policy";
import type { AttachmentRequest, UploadKind } from "./upload-contract";
import { newSubmissionId } from "@/lib/work-orders/job-card-create-result";

export type PendingFile = { id: string; name: string; size: number; category: string; remarks: string; file?: File };
export type UploadBatch = { kind: UploadKind; parent: string; batch: string; label: string; files: PendingFile[] };
export type UploadRow = PendingFile & {
  state: "Waiting" | "Uploading" | "Uploaded" | "Failed" | "Skipped";
  percent?: number;
  error?: string;
};

export function uploadId() {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("Open this page in a browser with secure random numbers.");
  }
  return newSubmissionId();
}

export function pendingFile(file: File, category: string, remarks = ""): PendingFile {
  return { file, category, remarks, id: uploadId(), name: file.name, size: file.size };
}

// Remove the entire attachment section before the parent request is encoded.
// The original inputs remain mounted for validation errors and Back / Next.
export function detachFiles(data: FormData, prefix: string) {
  const files: PendingFile[] = [];
  for (const [name, value] of data) {
    if (!name.startsWith(prefix + "_file_") || !(value instanceof File) || !value.size) continue;
    const index = name.slice((prefix + "_file_").length);
    files.push(pendingFile(value, String(data.get(prefix + "_category_" + index) || "Other Document"),
      String(data.get(prefix + "_remarks_" + index) ?? "")));
  }
  for (const name of Array.from(data.keys())) if (name.startsWith(prefix + "_")) data.delete(name);
  return files;
}

export function sendAttachment(batch: UploadBatch, item: PendingFile, signal: AbortSignal, progress: (n: number) => void) {
  return new Promise<void>((resolve, reject) => {
    if (!item.file || signal.aborted) return reject(new Error("Select the original file to continue."));
    const { parent, kind } = batch;
    const { id, name, category, remarks } = item;
    const metadata: AttachmentRequest = { parent, kind, batch: batch.batch, id, name, category, remarks };
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/attachments");
    xhr.responseType = "json";
    xhr.timeout = 390000;
    xhr.setRequestHeader("X-Attachment", encodeURIComponent(JSON.stringify(metadata)));
    xhr.setRequestHeader("Content-Type", item.file.type);
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total) progress(Math.floor(event.loaded * 100 / event.total));
    };
    xhr.onload = () => {
      if (xhr.status === 200 && xhr.response?.ok === true && xhr.response.id === id) resolve();
      else reject(new Error(xhr.status === 413 ? FILE_TOO_LARGE : UPLOAD_FAILED));
    };
    xhr.onabort = xhr.onerror = xhr.ontimeout = () => reject(new Error(UPLOAD_FAILED));
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort, { once: true });
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    xhr.send(item.file);
  });
}

// FIFO across panels. Large files take both slots to prevent starvation.
let active = 0;
const pending: { slots: number; signal: AbortSignal; transfer: () => Promise<void> }[] = [];
function drain() {
  while (pending.length) {
    const item = pending[0];
    if (item.signal.aborted) { pending.shift(); continue; }
    if (active + item.slots > 2) return;
    pending.shift();
    active += item.slots;
    void item.transfer().finally(() => {
      active -= item.slots;
      drain();
    });
  }
}
export function scheduleTransfer(signal: AbortSignal, transfer: () => Promise<void>, size = 0) {
  pending.push({ signal, transfer, slots: size > ATTACHMENT_POLICY.largeFileThreshold ? 2 : 1 });
  drain();
}
