import type { CurrentUserContext } from "@/lib/auth/context";
import { isMaterialPriceRole, MATERIAL_PRICE_PERMISSIONS, type MaterialPriceFlags } from "@/lib/permissions/material-prices";
import type { PermissionKey } from "@/types/database";

export function hasPermission(context: CurrentUserContext, permission: PermissionKey | string) {
  return context.role?.slug === "super_admin" || context.permissions.includes(permission as PermissionKey);
}

export function hasAnyPermission(context: CurrentUserContext, permissions: Array<PermissionKey | string>) {
  return context.role?.slug === "super_admin" || permissions.some((permission) => context.permissions.includes(permission as PermissionKey));
}

export function canViewCosts(context: CurrentUserContext) {
  return hasPermission(context, "costs.view") || context.profile.can_view_costs;
}

// Data Entry Material Request Price Entry Alignment — who may SEE the
// ESTIMATED price on a General Inventory / Stock Request and Job Card /
// Job Card Materials Request prices. Entering them needs canEditRequestPrices
// or canEditJobCardPrices below. Deliberately separate from
// canViewCosts above: that one also unlocks labor cost, worker rates,
// indirect cost, final Job Card cost and inventory unit cost, none of which
// this grants. Use this ONLY for material request price fields.
export function canEnterMaterialRequestPrice(context: CurrentUserContext) {
  const slug = context.role?.slug;
  return (
    slug === "super_admin" ||
    slug === "maintenance_manager" ||
    slug === "maintenance_data_entry" ||
    // Anyone who already saw request pricing through cost visibility keeps it.
    canViewCosts(context)
  );
}

// Material prices — seeing and editing are separate, and each kind of edit has
// its own right (lib/permissions/material-prices.ts), switched per role in
// Admin Settings > Material Prices. These answer for the screens and the start
// of a request; every write checks the live right again in its transaction
// (hasPriceRightNow, lib/backend/material-prices/permissions.ts).
export function canEditJobCardPrices(context: CurrentUserContext) {
  return hasPermission(context, MATERIAL_PRICE_PERMISSIONS.job_card);
}

/** A known cost (lib/store/known-cost.ts) is read-only on a Job Card for Data Entry. */
export function mayReplaceKnownCost(context: CurrentUserContext) {
  return context.role?.slug !== "maintenance_data_entry";
}

export function canEditDefaultMaterialPrices(context: CurrentUserContext) {
  return hasPermission(context, MATERIAL_PRICE_PERMISSIONS.default);
}

// Typing a price on a stock issue. Cost visibility stays required, and an
// issue linked to a Job Card also needs the right to edit Job Card prices.
export function canEditIssuePrices(context: CurrentUserContext) {
  return canViewCosts(context) && hasPermission(context, MATERIAL_PRICE_PERMISSIONS.issue);
}

export function canEditJobCardIssuePrices(context: CurrentUserContext) {
  return canEditIssuePrices(context) && canEditJobCardPrices(context);
}

/** Pricing a standalone (General Inventory) Materials Request. */
export function canEditRequestPrices(context: CurrentUserContext) {
  return canEnterMaterialRequestPrice(context) && hasPermission(context, MATERIAL_PRICE_PERMISSIONS.request);
}

/** Entering or replacing a price while receiving a standalone request. */
export function canEditReceiptPrices(context: CurrentUserContext) {
  return canViewCosts(context) && hasPermission(context, MATERIAL_PRICE_PERMISSIONS.receipt);
}

/**
 * Correct Unit Cost / Add Missing Cost. Super Admin always; Maintenance Manager
 * and Data Entry by their switch; no other role, even with cost access. Does
 * not need cost visibility and does not give it.
 */
export function canCorrectInventoryCosts(context: CurrentUserContext) {
  const slug = context.role?.slug;
  return (slug === "super_admin" || isMaterialPriceRole(slug)) && hasPermission(context, MATERIAL_PRICE_PERMISSIONS.inventory_cost);
}

/**
 * Unit cost and stock value of each material in Inventory Control. Data Entry
 * and the Maintenance Manager see them for the material only; totals, reports
 * and Job Card costs still need canViewCosts.
 */
export function canSeeInventoryCosts(context: CurrentUserContext) {
  return canViewCosts(context) || isMaterialPriceRole(context.role?.slug) || canCorrectInventoryCosts(context);
}

/** The amount of a delivery, copied from its invoice: whoever may price the request or the receipt. */
export function canConfirmReceiptAmounts(context: CurrentUserContext) {
  return canEditRequestPrices(context) || canEditReceiptPrices(context);
}

/** Verify Price on a pending standalone request: Super Admin and Maintenance Manager only, with the receiving-price right. */
export function canVerifyRequestPrices(context: CurrentUserContext) {
  return isManagerRole(context) && canEditReceiptPrices(context);
}

// Job Card prices and Default Job Card Prices. Never stock value, Last Unit
// Cost, labour cost or reports (canViewCosts). Switching editing off does not
// hide them.
export function canViewJobCardPrices(context: CurrentUserContext) {
  return canEnterMaterialRequestPrice(context) || canEditJobCardPrices(context) || canEditDefaultMaterialPrices(context);
}

export function materialPriceFlags(context: CurrentUserContext): MaterialPriceFlags {
  return { canView: canViewJobCardPrices(context), canEditJobCard: canEditJobCardPrices(context), canEditDefault: canEditDefaultMaterialPrices(context), canReplaceKnownCost: mayReplaceKnownCost(context) };
}

// Worker Rate Visibility and Data Entry Lockdown Unit 10F.4: the "Manager or
// Super Admin only" role check was already duplicated inline in four places
// (lib/backend/work-orders/work-sessions.ts, lib/backend/work-orders/service.ts,
// app/(dashboard)/maintenance/assignments/page.tsx twice) before this unit
// added a fifth use (worker profile edit/deactivate lockdown) — centralized
// here instead of pasting a fifth copy. Existing inline copies were left
// alone (out of scope, no behavior change needed there); new/changed call
// sites in this unit use this export.
export function isManagerRole(context: CurrentUserContext) {
  return context.role?.slug === "super_admin" || context.role?.slug === "maintenance_manager";
}

// Job Card material pricing — who may set or correct a Job Card's ACTUAL
// material costs in Closure Review (an issue's saved price, or a manual
// material / outside service's confirmed cost): the closure approvers
// (Maintenance Manager, Super Admin) who can also see costs and whose
// "Edit prices at closure" right is on. Data Entry only enters Job Card prices
// (canEditJobCardPrices) and never changes an actual cost after materials are
// processed. The right to approve a closure is separate and does not need this.
export function canEditJobCardMaterialCosts(context: CurrentUserContext) {
  return isManagerRole(context) && canViewCosts(context) && hasPermission(context, MATERIAL_PRICE_PERMISSIONS.closure);
}

// Job Card Level Indirect Cost Correction Unit 10G.72B, Task 2 — "Only
// Super Admin/System Admin/Maintenance Manager with settings/cost
// permission can edit" the global Job Card Indirect Cost setting. Super
// Admin always bypasses (matches every other role-bypass in this app);
// IT Admin ("System Admin") and Maintenance Manager additionally need cost
// visibility (canViewCosts) — a Manager whose profile isn't cost-permitted
// cannot reach this setting either, same spirit as every other cost-gated
// surface in this app. Deliberately a plain role/permission check, not a
// new `permissions` table row — this setting has its own small, dedicated
// settings sub-page (app/(dashboard)/admin/settings/job-card-cost/page.tsx),
// reachable independently of the broader admin.settings.manage-gated main
// Settings page (which Maintenance Manager does not have access to), same
// established pattern as admin/settings/asset-categories's own narrower
// assets.manage gate.
export function canManageJobCardIndirectCostSetting(context: CurrentUserContext): boolean {
  if (context.role?.slug === "super_admin") return true;
  if (context.role?.slug === "it_admin" || context.role?.slug === "maintenance_manager") {
    return canViewCosts(context);
  }
  return false;
}

// Assets & Equipment Data Entry View-Only Access — the Assets module's own
// permission vocabulary. Maintenance Data Entry's role still holds
// assets.manage / work_orders.manage (other modules rely on them), so the
// raw permission is not enough here: inside Assets & Equipment that role may
// only add assets and edit their details (canEditAssetDetails), and every
// page, button and server action asks these helpers instead. Super Admin always passes; Manager and the other roles keep
// exactly what their permissions already gave them.
export const ASSET_MANAGE_DENIED_MESSAGE = "You do not have permission to manage assets.";

function isAssetViewOnlyRole(context: CurrentUserContext) {
  return context.role?.slug === "maintenance_data_entry";
}

export function canViewAssets(context: CurrentUserContext): boolean {
  return context.role?.slug === "super_admin" || context.permissions.includes("assets.view");
}

// Add an asset, and edit an existing asset's own details (Add Asset / Edit
// Asset). Maintenance Data Entry may do this with the assets.manage permission
// its role already holds; canManageAssets below stays off for that role, so
// import, categories, Send to Site / Receive Back, documents and the
// operational status (canSetAssetStatus) are not opened by it.
export function canEditAssetDetails(context: CurrentUserContext): boolean {
  return canManageAssets(context) || (canViewAssets(context) && context.permissions.includes("assets.manage"));
}

// "+ Add New Asset Type" in the asset form: create one missing type, nothing
// more. Renaming, switching off and main categories stay with canManageAssets.
export function canAddAssetType(context: CurrentUserContext): boolean {
  return canEditAssetDetails(context);
}

// Status drives maintenance and risk screens; without this right it is shown
// read-only in the form and a changed value is refused by the server.
export function canSetAssetStatus(context: CurrentUserContext): boolean {
  return canManageAssets(context);
}

// Manage categories, import, move assets, upload asset documents.
export function canManageAssets(context: CurrentUserContext): boolean {
  if (context.role?.slug === "super_admin") return true;
  if (isAssetViewOnlyRole(context)) return false;
  return context.permissions.includes("assets.manage");
}

// Service Contracts & Warranty: create, edit, and add or remove files. A
// dedicated permission (service_contracts.manage, seeded by migration
// 20261221010000 to Maintenance Manager, Supervisor, Data Entry and Purchase
// Manager) so Data Entry can keep these records without asset-register edit
// rights; neither assets.manage nor files.upload grants it. Viewing stays on
// assets.view (canViewAssets), which the role also needs here.
export function canManageServiceContracts(context: CurrentUserContext): boolean {
  if (context.role?.slug === "super_admin") return true;
  return canViewAssets(context) && context.permissions.includes("service_contracts.manage");
}

// Asset Document Renewal: upload, renew and see the renewal history of asset
// documents (registration / Daftar, insurance, certificates, photos). A
// dedicated permission (asset_documents.manage, seeded by migration
// 20261225000000 to Maintenance Manager) — it grants no other upload and no
// asset-register edit right. The older route (assets.manage + files.upload)
// keeps working. Data Entry stays view-only in Assets & Equipment. Viewing and
// downloading stay on files.view + assets.view (canViewEntityFile).
export function canManageAssetDocuments(context: CurrentUserContext): boolean {
  if (context.role?.slug === "super_admin") return true;
  if (isAssetViewOnlyRole(context) || !canViewAssets(context)) return false;
  return context.permissions.includes("asset_documents.manage") || (canManageAssets(context) && context.permissions.includes("files.upload"));
}

// Excel import ("Add these assets"). Replacing the whole register stays
// Super Admin only, checked in replaceAssetRegisterAction itself.
export function canImportAssets(context: CurrentUserContext): boolean {
  return canManageAssets(context);
}

// Send to Site / Receive Back.
export function canMoveAssets(context: CurrentUserContext): boolean {
  return canManageAssets(context);
}

// "Create Job Card" from inside Assets & Equipment. Data Entry still
// creates Job Cards from the Job Cards module — only this entry point is off.
export function canCreateJobCardFromAsset(context: CurrentUserContext): boolean {
  if (context.role?.slug === "super_admin") return true;
  if (isAssetViewOnlyRole(context)) return false;
  return context.permissions.includes("work_orders.manage");
}

// Asset detail / history print.
export function canPrintAssets(context: CurrentUserContext): boolean {
  return canViewAssets(context) && !isAssetViewOnlyRole(context);
}

// Site Locations (asset_locations) — who may add / edit / deactivate / delete the
// approved Send to Site locations: Super Admin and Maintenance Manager
// only. Deliberately a role check, not assets.manage: Data Entry (view-only
// in Assets) and Viewer/Auditor must never reach it.
export const ASSET_LOCATION_DENIED_MESSAGE = "You do not have permission to manage site locations.";

export function canManageAssetLocations(context: CurrentUserContext): boolean {
  return isManagerRole(context);
}
