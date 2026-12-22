"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireUser } from "@/lib/auth/context";
import { safeErrorMessage } from "@/lib/errors/error-handler";
import { setWorkerHoursByManager } from "@/lib/backend/work-orders/manager-work-hours";
import { formatDurationMinutes } from "@/lib/format/kuwait-time";
import { OVERLAP_WARNING } from "@/lib/work-orders/manager-hours-rules";

// Manager Working Hours — thin transport; rules and permissions live in
// lib/backend/work-orders/manager-work-hours.ts (Manager / Super Admin only,
// enforced there).

export type ManagerHoursActionResult =
  | { ok: true; message: string; warning: string | null }
  | { ok: false; error: string };

const minutes = z.number().int().min(0).max(100_000);
const input = z.object({
  workerAssignmentId: z.string().uuid(),
  submissionId: z.string().uuid(),
  expectedTotalMinutes: minutes,
  changes: z.array(z.object({ sessionId: z.string().uuid(), minutes, expectedMinutes: minutes })).max(200),
  add: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), minutes }).nullable(),
});

export async function saveManagerWorkerHoursAction(raw: unknown): Promise<ManagerHoursActionResult> {
  const context = await requireUser();
  const parsed = input.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Check the hours and minutes, then save again." };
  try {
    const result = await setWorkerHoursByManager(context, parsed.data);
    revalidatePath(`/maintenance/work-orders/${result.workOrderId}`);
    revalidatePath("/maintenance/daily-activity");
    revalidatePath("/maintenance/assignments");
    revalidatePath("/dashboard");
    return {
      ok: true,
      message: result.alreadySaved
        ? "These hours were already saved."
        : `${result.workerName}: ${formatDurationMinutes(result.previousTotalMinutes)} → ${formatDurationMinutes(result.newTotalMinutes)}.`,
      warning: result.overlapJobCards.length ? `${OVERLAP_WARNING} (Job Card ${result.overlapJobCards.join(", ")})` : null,
    };
  } catch (error) {
    return { ok: false, error: safeErrorMessage(error) };
  }
}
