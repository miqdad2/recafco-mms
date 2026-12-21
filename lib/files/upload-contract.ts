import { z } from "zod";

export const attachmentRequest = z.object({
  id: z.string().uuid(),
  batch: z.string().uuid(),
  parent: z.string().uuid(),
  kind: z.enum(["job", "materials", "asset", "purchase", "new-job", "new-materials", "receipt", "contract", "new-contract"]),
  name: z.string().min(1).max(255).refine(name => !/[\\/]/.test(name) && !name.includes("\0")),
  category: z.string().trim().min(2).max(80),
  remarks: z.string().max(2000).default(""),
}).strict();

export type AttachmentRequest = z.infer<typeof attachmentRequest>;
export type UploadKind = AttachmentRequest["kind"];
export const CREATION_WINDOW_MS = 30 * 60 * 1000;

export class UploadProblem extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function isRecentCreation(created: Date, now = Date.now()) {
  const elapsed = now - created.getTime();
  return elapsed >= 0 && elapsed <= CREATION_WINDOW_MS;
}
