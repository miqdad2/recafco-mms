// Material price permissions — client-safe (no database).
//
// Separate rights, switched per role by the System Administrator in
// Admin Settings > Material Prices (stored as ordinary role_permissions):
//   default  - change the Default Job Card Price suggested for future jobs
//   job_card - enter / change prices on a Job Card
//   closure  - change prices during Closure Review
//   issue    - type a price when issuing stock (an issue linked to a Job Card
//              also needs job_card)
//   request  - price a standalone Materials Request
//   receipt  - enter / replace a price when receiving stock
//   inventory_cost - correct or add the unit cost of a past receipt or opening
//              stock. The only right that shows costs by itself: that one
//              material's stock costs, inside the correction screen, and no
//              other cost (lib/backend/store/unit-cost-corrections.ts)
// issue and receipt also need cost visibility, request the existing right to
// see request prices: a switch never gives access a role did not have
// (lib/security/permissions.ts).
// Seeing a price is separate: see canViewJobCardPrices in
// lib/security/permissions.ts. The server checks the live permission again
// inside each save (lib/backend/material-prices/permissions.ts).

import type { PermissionKey, RoleSlug } from "@/types/database";

export const MATERIAL_PRICE_PERMISSIONS = {
  default: "material_prices.edit_default",
  job_card: "material_prices.edit_job_card",
  closure: "material_prices.edit_closure",
  issue: "material_prices.edit_issue",
  request: "material_prices.edit_request",
  receipt: "material_prices.edit_receipt",
  inventory_cost: "material_prices.edit_inventory_cost",
} as const satisfies Record<string, PermissionKey>;

export type MaterialPriceRight = keyof typeof MATERIAL_PRICE_PERMISSIONS;
export const MATERIAL_PRICE_RIGHTS = Object.keys(MATERIAL_PRICE_PERMISSIONS) as MaterialPriceRight[];

/** The roles whose rights the System Administrator switches on and off. */
export const MATERIAL_PRICE_ROLES = ["maintenance_data_entry", "maintenance_manager"] as const satisfies readonly RoleSlug[];
export type MaterialPriceRole = (typeof MATERIAL_PRICE_ROLES)[number];

/** Data Entry has no access to Closure Review, so that right cannot be given to it. */
export function isMaterialPriceRightAvailable(role: MaterialPriceRole, right: MaterialPriceRight): boolean {
  return !(role === "maintenance_data_entry" && right === "closure");
}

export function isMaterialPriceRole(slug: string | null | undefined): slug is MaterialPriceRole {
  return (MATERIAL_PRICE_ROLES as readonly string[]).includes(slug ?? "");
}

export const PRICE_PERMISSION_CHANGED_MESSAGE = "Your price editing permission has changed. Refresh to see the latest prices.";

/**
 * The permissions a user really has: role permissions, cost visibility, then
 * the user's own overrides. Deny always wins; Super Admin is never overridden.
 * Shared by the session context and the in-transaction price check, so both
 * always give the same answer.
 */
export function effectivePermissions(input: {
  roleSlug: string | null;
  canViewCosts: boolean;
  rolePermissions: string[];
  overrides: Array<{ permission_key: string; override_type: string }>;
}): Set<PermissionKey> {
  const set = new Set(input.rolePermissions.filter(Boolean) as PermissionKey[]);
  if (input.canViewCosts) set.add("costs.view");
  if (input.roleSlug === "super_admin") return set;
  for (const o of input.overrides) if (o.override_type === "allow") set.add(o.permission_key as PermissionKey);
  // Any other role that may see costs could already enter these prices before
  // the rights existed; it keeps that. The two switched roles get them only
  // from their switches. inventory_cost is new and is never given this way.
  if (!isMaterialPriceRole(input.roleSlug) && (input.canViewCosts || set.has("costs.view"))) {
    for (const right of ["job_card", "issue", "request", "receipt"] as const) set.add(MATERIAL_PRICE_PERMISSIONS[right]);
  }
  for (const o of input.overrides) if (o.override_type === "deny") set.delete(o.permission_key as PermissionKey);
  return set;
}

/** What the current user may do with material prices, for the screens. */
export type MaterialPriceFlags = { canView: boolean; canEditJobCard: boolean; canEditDefault: boolean; canReplaceKnownCost: boolean };
export const NO_MATERIAL_PRICE_FLAGS: MaterialPriceFlags = { canView: false, canEditJobCard: false, canEditDefault: false, canReplaceKnownCost: false };
