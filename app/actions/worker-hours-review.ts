"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireUser } from "@/lib/auth/context";
import { prisma } from "@/lib/db/prisma";
import { safeErrorMessage } from "@/lib/errors/error-handler";
import {
  getWorkerHoursReview,
  markWorkerHoursReviewed,
  type WorkerHoursReview,
} from "@/lib/backend/work-orders/work-time-corrections";

// Worker Hours Manager Review — thin transport layer; rules (Manager only,
// visibility, exact-row acknowledgement) live in work-time-corrections.ts.

const uuid = z.string().uuid();

export type WorkerHoursReviewResult = { ok: true; review: WorkerHoursReview } | { ok: false; error: string };
export type MarkHoursReviewedResult =
  | { ok: true; reviewedCount: number; alreadyReviewedCount: number; stillPending: number; message: string }
  | { ok: false; error: string };

export async function getWorkerHoursReviewAction(workerAssignmentId: string): Promise<WorkerHoursReviewResult> {
  const context = await requireUser();
  try {
    return { ok: true, review: await getWorkerHoursReview(prisma, context, uuid.parse(workerAssignmentId)) };
  } catch (error) {
    return { ok: false, error: safeErrorMessage(error) };
  }
}

export async function markWorkerHoursReviewedAction(input: { workOrderId: string; correctionIds: string[] }): Promise<MarkHoursReviewedResult> {
  const context = await requireUser();
  try {
    const parsed = z.object({ workOrderId: uuid, correctionIds: z.array(uuid).min(1).max(100) }).parse(input);
    const result = await markWorkerHoursReviewed(context, parsed);
    revalidatePath(`/maintenance/work-orders/${parsed.workOrderId}`);
    revalidatePath("/maintenance/daily-activity");
    revalidatePath("/dashboard");
    const message =
      result.reviewedCount === 0
        ? "These hours were already marked reviewed."
        : `Marked reviewed.${result.stillPending ? ` ${result.stillPending} other ${result.stillPending === 1 ? "change still needs" : "changes still need"} review on this Job Card.` : ""}`;
    return { ok: true, ...result, message };
  } catch (error) {
    return { ok: false, error: safeErrorMessage(error) };
  }
}
