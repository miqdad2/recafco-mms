import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { NEEDS_REVIEW_LEAF } from "@/lib/assets/asset-excel-mapping";
import { ASSET_TYPE_MAX, normalAssetTypeName, type AssetTypeChoices } from "@/lib/assets/asset-form-rules";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import type { prisma } from "@/lib/db/prisma";
import { canAddAssetType } from "@/lib/security/permissions";

// Asset types are the subcategories of asset_categories; an asset stores the
// name. Renaming, activating and main categories stay in the category
// administration (app/actions/asset-categories.ts, canManageAssets).

type Db = typeof prisma | BackendTransaction;

/**
 * The types offered in Add / Edit Asset. "Needs Review" is what the Excel
 * import gives an asset with a blank or unknown type, not a type to choose.
 */
export async function getAssetTypeChoices(db: Db): Promise<AssetTypeChoices> {
  const [used, listed] = await Promise.all([
    db.assets.findMany({ where: { deleted_at: null, category: { not: NEEDS_REVIEW_LEAF } }, select: { category: true }, distinct: ["category"], orderBy: { category: "asc" } }),
    db.asset_categories.findMany({ where: { is_active: true, parent_id: { not: null }, name: { not: NEEDS_REVIEW_LEAF } }, select: { name: true }, orderBy: { name: "asc" } }),
  ]);
  const inUse = used.map((row) => row.category);
  return { inUse, other: [...new Set(listed.map((row) => row.name))].filter((name) => !inUse.includes(name)) };
}

export type AddAssetTypeResult =
  | { ok: true; name: string }
  // `existing`: this type is already there and can be selected instead.
  | { ok: false; error: string; existing?: string };

export async function addAssetType(context: CurrentUserContext, rawName: string): Promise<AddAssetTypeResult> {
  if (!canAddAssetType(context)) return { ok: false, error: "You do not have permission to add asset types." };
  const name = normalAssetTypeName(rawName);
  if (name.length < 2 || !/\p{L}/u.test(name)) return { ok: false, error: "Enter the asset type name (at least 2 characters)." };
  if (name.length > ASSET_TYPE_MAX) return { ok: false, error: `Use ${ASSET_TYPE_MAX} characters or fewer.` };
  const key = name.toLowerCase();
  if (key === NEEDS_REVIEW_LEAF.toLowerCase()) return { ok: false, error: `"${NEEDS_REVIEW_LEAF}" is kept for imported assets waiting for a type. Enter the real type.` };

  return withBackendTransaction(context.userId, async (tx): Promise<AddAssetTypeResult> => {
    // One at a time, so two clicks or two people cannot add the same name.
    await tx.$executeRaw`select pg_advisory_xact_lock(hashtext('asset-type-create'))`;
    const [choices, categories] = await Promise.all([
      getAssetTypeChoices(tx),
      tx.asset_categories.findMany({ select: { id: true, name: true, parent_id: true, sort_order: true } }),
    ]);
    // Compared in the same normal form, so stored spacing does not matter.
    const same = (other: string) => normalAssetTypeName(other).toLowerCase() === key;
    const existing = [...choices.inUse, ...choices.other].find(same);
    if (existing) return { ok: false, error: `"${existing}" already exists.`, existing };
    const listed = categories.filter((category) => same(category.name));
    if (listed.some((category) => category.parent_id)) return { ok: false, error: `"${name}" exists but is switched off. Ask the Maintenance Manager to switch it on.` };
    if (listed.length) return { ok: false, error: `"${listed[0].name}" is a main category. Enter a more specific type.` };

    // As the form and the Excel import always did: new types go under "Other".
    const parent = categories.find((category) => !category.parent_id && category.name.toLowerCase() === "other");
    if (!parent) return { ok: false, error: 'The main category "Other" is missing. Ask the Maintenance Manager.' };
    const last = Math.max(0, ...categories.filter((category) => category.parent_id === parent.id).map((category) => category.sort_order));
    const created = await tx.asset_categories.create({ data: { name, parent_id: parent.id, sort_order: last + 1, is_active: true }, select: { id: true } });
    await tx.audit_logs.create({
      data: {
        actor_id: context.userId, action: "asset_category.create", entity_type: "asset_category", entity_id: created.id,
        summary: `Created asset type: ${name} under ${parent.name}`,
        metadata: { name, parent: parent.name, source: "asset_form" },
      },
    });
    return { ok: true, name };
  });
}
