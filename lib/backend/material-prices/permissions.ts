import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import { withBackendTransaction, type BackendTransaction } from "@/lib/backend/shared/transaction";
import { prisma } from "@/lib/db/prisma";
import { AppError } from "@/lib/errors/app-error";
import {
  effectivePermissions,
  isMaterialPriceRightAvailable,
  isMaterialPriceRole,
  MATERIAL_PRICE_PERMISSIONS,
  MATERIAL_PRICE_RIGHTS,
  MATERIAL_PRICE_ROLES,
  PRICE_PERMISSION_CHANGED_MESSAGE,
  type MaterialPriceRight,
  type MaterialPriceRole,
} from "@/lib/permissions/material-prices";
import {
  canCorrectInventoryCosts,
  canEditDefaultMaterialPrices,
  canEditIssuePrices,
  canEditJobCardMaterialCosts,
  canEditJobCardPrices,
  canEditReceiptPrices,
  canEditRequestPrices,
} from "@/lib/security/permissions";
import type { RoleSlug } from "@/types/database";

// Material price rights checked where it counts: inside the transaction that
// writes the price, from the database, not from what the screen (or the start
// of the request) knew. Price writes hold the lock below in shared mode and a
// settings change takes it exclusively, so a right that was switched off can
// never be used by a save that finishes afterwards.

const LOCK_KEY = "material_price_permissions";
export const MATERIAL_PRICE_PERMISSION_AUDIT_ACTION = "settings.material_price_permission.update";

const CHECK: Record<MaterialPriceRight, (context: CurrentUserContext) => boolean> = {
  default: canEditDefaultMaterialPrices,
  job_card: canEditJobCardPrices,
  closure: canEditJobCardMaterialCosts,
  issue: canEditIssuePrices,
  request: canEditRequestPrices,
  receipt: canEditReceiptPrices,
  inventory_cost: canCorrectInventoryCosts,
};

/** Taken (shared) before any material lock by every price write and by closure approval. */
export async function lockPricePermissions(tx: BackendTransaction): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${LOCK_KEY}, 0))`;
}

/** The caller's context with role, cost visibility and permissions as they are now; null for an inactive user. */
async function currentContext(tx: BackendTransaction, context: CurrentUserContext): Promise<CurrentUserContext | null> {
  const profile = await tx.profiles.findFirst({
    where: { id: context.userId, is_active: true, deleted_at: null },
    select: {
      can_view_costs: true,
      roles: { select: { id: true, name: true, slug: true, role_permissions: { select: { permissions: { select: { key: true } } } } } },
    },
  });
  if (!profile) return null;
  const overrides = await tx.user_permission_overrides.findMany({
    where: { profile_id: context.userId },
    select: { permission_key: true, override_type: true },
  });
  const role = profile.roles;
  return {
    ...context,
    profile: { ...context.profile, can_view_costs: profile.can_view_costs },
    role: role ? { id: role.id, name: role.name, slug: role.slug as RoleSlug } : null,
    permissions: [
      ...effectivePermissions({
        roleSlug: role?.slug ?? null,
        canViewCosts: profile.can_view_costs,
        rolePermissions: role?.role_permissions.map((p) => p.permissions.key) ?? [],
        overrides,
      }),
    ],
  };
}

/**
 * Whether the user may use this price right at this moment (call inside the
 * saving transaction). `check` replaces the right's own rule with a stricter one.
 */
export async function hasPriceRightNow(
  tx: BackendTransaction,
  context: CurrentUserContext,
  right: MaterialPriceRight,
  check: (context: CurrentUserContext) => boolean = CHECK[right]
): Promise<boolean> {
  if (!check(context)) return false;
  await lockPricePermissions(tx);
  const now = await currentContext(tx, context);
  return now !== null && check(now);
}

/**
 * Refuses a typed issue price unless the user may type one right now. An
 * issue linked to a Job Card changes that card's cost, so it also needs the
 * right to edit Job Card prices. Call before taking any material lock.
 */
export async function assertMayTypeIssuePrice(tx: BackendTransaction, context: CurrentUserContext, linkedToJobCard: boolean): Promise<void> {
  if (!(await hasPriceRightNow(tx, context, "issue"))) throw new PricePermissionChangedError();
  if (linkedToJobCard && !(await hasPriceRightNow(tx, context, "job_card"))) throw new PricePermissionChangedError();
}

/** Refuses a price change the user may no longer make; the caller's transaction rolls back completely. */
export class PricePermissionChangedError extends AppError {
  constructor(message: string = PRICE_PERMISSION_CHANGED_MESSAGE) {
    super(message, { code: "FORBIDDEN" });
    this.name = "PricePermissionChangedError";
  }
}

// ── Admin Settings > Material Prices ────────────────────────────────────────

export type MaterialPriceSettings = Record<MaterialPriceRole, Record<MaterialPriceRight, boolean>>;
export type MaterialPricePermissionChange = { id: string; role: string; right: string; from: boolean; to: boolean; by: string; at: string };

function assertSystemAdministrator(context: CurrentUserContext) {
  if (context.role?.slug !== "super_admin") {
    throw new AppError("Only the System Administrator can change material price permissions.", { code: "FORBIDDEN" });
  }
}

export async function getMaterialPriceSettings(context: CurrentUserContext): Promise<{ settings: MaterialPriceSettings; history: MaterialPricePermissionChange[] }> {
  assertSystemAdministrator(context);
  const [rows, audit] = await Promise.all([
    prisma.role_permissions.findMany({
      where: { roles: { slug: { in: [...MATERIAL_PRICE_ROLES] } }, permissions: { key: { in: Object.values(MATERIAL_PRICE_PERMISSIONS) } } },
      select: { roles: { select: { slug: true } }, permissions: { select: { key: true } } },
    }),
    prisma.audit_logs.findMany({
      where: { action: MATERIAL_PRICE_PERMISSION_AUDIT_ACTION },
      orderBy: { created_at: "desc" },
      take: 10,
      select: { id: true, metadata: true, created_at: true },
    }),
  ]);
  const granted = new Set(rows.map((r) => `${r.roles.slug}|${r.permissions.key}`));
  const settings = Object.fromEntries(
    MATERIAL_PRICE_ROLES.map((role) => [
      role,
      Object.fromEntries(MATERIAL_PRICE_RIGHTS.map((right) => [right, granted.has(`${role}|${MATERIAL_PRICE_PERMISSIONS[right]}`)])),
    ])
  ) as MaterialPriceSettings;
  return {
    settings,
    history: audit.map((a) => {
      const m = (a.metadata ?? {}) as { role?: string; right?: string; from?: boolean; to?: boolean; changedByName?: string };
      return { id: a.id, role: m.role ?? "", right: m.right ?? "", from: Boolean(m.from), to: Boolean(m.to), by: m.changedByName ?? "Unknown", at: a.created_at.toISOString() };
    }),
  };
}

/** Switches one right for one role. The audit record is written in the same transaction. */
export async function setMaterialPriceRight(
  context: CurrentUserContext,
  input: { role: string; right: string; enabled: boolean }
): Promise<{ changed: boolean }> {
  assertSystemAdministrator(context);
  const { role, right } = input;
  if (!isMaterialPriceRole(role) || !Object.hasOwn(MATERIAL_PRICE_PERMISSIONS, right) || typeof input.enabled !== "boolean") {
    throw new AppError("This permission cannot be changed here.", { code: "VALIDATION_ERROR" });
  }
  const priceRight = right as MaterialPriceRight;
  if (input.enabled && !isMaterialPriceRightAvailable(role, priceRight)) {
    throw new AppError("Data Entry has no access to Closure Review, so this permission cannot be given to it.", { code: "VALIDATION_ERROR" });
  }

  return withBackendTransaction(context.userId, async (tx) => {
    // Waits for price saves already under way, then holds back new ones.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK_KEY}, 0))`;
    const now = await currentContext(tx, context);
    if (!now) throw new AppError("Only the System Administrator can change material price permissions.", { code: "FORBIDDEN" });
    assertSystemAdministrator(now);

    const [roleRow, permission] = await Promise.all([
      tx.roles.findUnique({ where: { slug: role }, select: { id: true } }),
      tx.permissions.findUnique({ where: { key: MATERIAL_PRICE_PERMISSIONS[priceRight] }, select: { id: true } }),
    ]);
    if (!roleRow || !permission) throw new AppError("This permission is not set up in the database yet.", { code: "NOT_FOUND" });
    const key = { role_id: roleRow.id, permission_id: permission.id };
    const before = (await tx.role_permissions.count({ where: key })) > 0;
    if (before === input.enabled) return { changed: false };
    if (input.enabled) await tx.role_permissions.create({ data: key });
    else await tx.role_permissions.deleteMany({ where: key });
    await tx.audit_logs.create({
      data: {
        actor_id: context.userId,
        action: MATERIAL_PRICE_PERMISSION_AUDIT_ACTION,
        entity_type: "role",
        entity_id: roleRow.id,
        summary: `${MATERIAL_PRICE_PERMISSIONS[priceRight]} switched ${input.enabled ? "on" : "off"} for ${role}`,
        metadata: { role, right: priceRight, permission: MATERIAL_PRICE_PERMISSIONS[priceRight], from: before, to: input.enabled, changedByName: context.profile.full_name },
      },
    });
    return { changed: true };
  });
}
