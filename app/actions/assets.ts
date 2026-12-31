"use server";

import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { ASSET_FORM_FIELDS, type AssetFieldErrors, type AssetFormValues } from "@/lib/assets/asset-form-rules";
import { requireUser } from "@/lib/auth/context";
import { addAssetType, type AddAssetTypeResult } from "@/lib/backend/assets/asset-types";
import { AssetSaveProblem, saveAsset, type SavedAsset } from "@/lib/backend/assets/save-asset";
import { notifyWorkflowEvent } from "@/lib/backend/notifications/safe-notifications";
import { errorToLogInput, logSystemError } from "@/lib/errors/logging";

export type SaveAssetResult =
  | { ok: true; asset: SavedAsset }
  | { ok: false; error: string; fieldErrors: AssetFieldErrors };

const uuid = z.string().uuid();

// "+ Add New Asset Type" inside the asset form.
export async function addAssetTypeAction(name: string): Promise<AddAssetTypeResult> {
  const context = await requireUser();
  try {
    const result = await addAssetType(context, typeof name === "string" ? name : "");
    if (result.ok) {
      revalidatePath("/assets", "layout");
      revalidatePath("/admin/settings/asset-categories");
    }
    return result;
  } catch (error) {
    await logSystemError(errorToLogInput(error, "assets.addAssetTypeAction", context.userId));
    return { ok: false, error: "The asset type could not be saved. Try again." };
  }
}

// Add Asset / Edit Asset (one form, one action). Rights, validation and the
// restricted fields are all checked in saveAsset.
export async function saveAssetAction(formData: FormData): Promise<SaveAssetResult> {
  const context = await requireUser();
  const text = (key: string) => {
    const value = formData.get(key);
    return typeof value === "string" ? value : null;
  };
  const id = text("id");
  const submissionId = text("submission_id");
  if ((id && !uuid.safeParse(id).success) || (!id && !uuid.safeParse(submissionId).success)) {
    return { ok: false, error: "This form is out of date. Close it and open it again.", fieldErrors: {} };
  }

  const values: Partial<AssetFormValues> = {};
  for (const field of ASSET_FORM_FIELDS) {
    const value = text(field);
    if (value !== null) values[field] = value;
  }

  let asset: SavedAsset;
  try {
    asset = await saveAsset(context, { id, version: text("version"), submissionId, values });
  } catch (error) {
    if (error instanceof AssetSaveProblem) return { ok: false, error: error.message, fieldErrors: error.fieldErrors };
    await logSystemError(errorToLogInput(error, "assets.saveAssetAction", context.userId, { isEdit: Boolean(id) }));
    const duplicate = error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
    return {
      ok: false,
      error: duplicate ? "Another asset was added at the same moment. Press the button again." : "The asset could not be saved. Your entries are still here; try again.",
      fieldErrors: {},
    };
  }

  if (asset.created || asset.changed.length) {
    // Quiet awareness ping, as before; a failure never undoes the save.
    await notifyWorkflowEvent({
      eventKey: "asset.updated",
      entityType: "asset",
      entityId: asset.id,
      actorId: context.userId,
      recipientRoles: ["super_admin", "maintenance_manager"],
      metadata: { asset_code: asset.assetCode },
    });
    revalidatePath("/assets", "layout");
    revalidatePath("/dashboard");
    revalidatePath("/maintenance/work-orders");
  }
  return { ok: true, asset };
}
