"use server";

import { revalidatePath } from "next/cache";

import { requireUser } from "@/lib/auth/context";
import { applyCorrection, previewCorrection } from "@/lib/backend/store/inventory-corrections";
import { isInventorySuperAdmin } from "@/lib/backend/store/material-master";
import { AppError } from "@/lib/errors/app-error";
import { errorToLogInput, logSystemError } from "@/lib/errors/logging";
import { searchOfflineInventoryMaterials } from "@/lib/store/offline-inventory-data";

// Correct Inventory: Super Admin only. Each action signs in here; the service
// checks the role again, from the database, inside the saving transaction.

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

async function run<T>(source: string, operation: (context: Awaited<ReturnType<typeof requireUser>>) => Promise<T>): Promise<Result<T>> {
  const context = await requireUser();
  try {
    return { ok: true, data: await operation(context) };
  } catch (error) {
    if (error instanceof AppError) return { ok: false, error: error.safeMessage };
    await logSystemError(errorToLogInput(error, source, context.userId));
    return { ok: false, error: "Something went wrong. Refresh the page to see whether the correction was saved before trying again." };
  }
}

export async function previewInventoryCorrectionAction(input: unknown) {
  return run("previewInventoryCorrectionAction", (context) => previewCorrection(context, input));
}

export async function applyInventoryCorrectionAction(input: unknown, save: { submissionId: string; token: string; acknowledged: boolean }) {
  const result = await run("applyInventoryCorrectionAction", (context) =>
    applyCorrection(context, input, { submissionId: String(save?.submissionId ?? ""), token: String(save?.token ?? ""), acknowledged: save?.acknowledged === true })
  );
  if (result.ok && result.data.status === "saved") {
    // Balances, costs and quantities appear on many pages.
    for (const path of ["/store", "/maintenance", "/reports", "/dashboard"]) revalidatePath(path, "layout");
  }
  return result;
}

export type CombineCandidate = { key: string; name: string; unit: string; itemCode: string | null; balance: number };

/** Search for the record to keep. Never suggested from the name alone. */
export async function searchCombineCandidatesAction(query: string): Promise<CombineCandidate[]> {
  const context = await requireUser();
  if (!isInventorySuperAdmin(context)) return [];
  const rows = await searchOfflineInventoryMaterials({ query: String(query ?? "").slice(0, 120), limit: 10 });
  return rows.filter((r) => r.part_id === null).map((r) => ({ key: r.key, name: r.display_name, unit: r.unit, itemCode: r.item_code, balance: r.balance }));
}
