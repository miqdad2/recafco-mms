import { AssetFormDialog } from "@/components/assets/asset-form-dialog";
import { EMPTY_ASSET_VALUES, assetFormValues } from "@/lib/assets/asset-form-rules";
import type { CurrentUserContext } from "@/lib/auth/context";
import { getAssetTypeChoices } from "@/lib/backend/assets/asset-types";
import { documentManagedExpiryFields } from "@/lib/backend/assets/documents";
import { prisma } from "@/lib/db/prisma";
import { canAddAssetType, canMoveAssets, canSetAssetStatus } from "@/lib/security/permissions";

/**
 * Add Asset / Edit Asset over the current page. The page has checked
 * canEditAssetDetails; `assetId` null means a new asset.
 */
export async function AssetFormLoader({ context, assetId, presetType = null, closeHref, showViewAsset = true }: {
  context: CurrentUserContext;
  assetId: string | null;
  presetType?: string | null;
  closeHref: string;
  showViewAsset?: boolean;
}) {
  const [types, asset, managed, activeMovement] = await Promise.all([
    getAssetTypeChoices(prisma),
    assetId ? prisma.assets.findFirst({ where: { id: assetId, deleted_at: null } }) : null,
    assetId ? documentManagedExpiryFields(prisma, assetId) : null,
    assetId ? prisma.asset_movements.findFirst({ where: { asset_id: assetId, status: "ACTIVE" }, select: { id: true } }) : null,
  ]);
  if (assetId && !asset) return null;

  const known = presetType !== null && [...types.inUse, ...types.other].includes(presetType);

  return (
    <AssetFormDialog
      key={assetId ?? "new"}
      asset={asset ? { id: asset.id, code: asset.asset_code, version: asset.updated_at.toISOString() } : null}
      initial={asset ? assetFormValues(asset) : { ...EMPTY_ASSET_VALUES, category: known ? presetType : "" }}
      assetTypes={types}
      canAddAssetType={canAddAssetType(context)}
      statusLocked={!canSetAssetStatus(context)}
      locationLocked={Boolean(activeMovement) && !canMoveAssets(context)}
      expiryManagedByDocument={managed?.registration ?? false}
      closeHref={closeHref}
      showViewAsset={showViewAsset}
    />
  );
}
