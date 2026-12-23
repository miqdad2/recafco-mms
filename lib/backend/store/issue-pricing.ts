import "server-only";

import type { Prisma } from "@prisma/client";

import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { issueTotalCost } from "@/lib/store/issue-price";

// The price stored on a new ISSUED movement (see lib/store/issue-price.ts for
// the business rule): a typed price ("manual"), else the material's last
// known unit cost at this moment ("automatic"), else unknown (all null).
// "Last known unit cost" = the most recent RECEIVED / OPENING_STOCK (or other
// non-issue) movement of the same material identity that recorded a cost —
// the same rule as Inventory Control's last unit cost; an issue's own price
// is never used as a source, so one typed issue price cannot become the
// material's stock cost.

export type IssueMaterialIdentity = { part_id: string | null; manual_material_name: string | null; unit: string };

export type IssuePriceFields = {
  unit_cost: number | null;
  total_cost: number | null;
  unit_cost_source: "manual" | "automatic" | null;
};

function identityWhere(identity: IssueMaterialIdentity): Prisma.offline_inventory_movementsWhereInput {
  return identity.part_id
    ? { part_id: identity.part_id, deleted_at: null }
    : {
        part_id: null,
        manual_material_name: { equals: identity.manual_material_name ?? "", mode: "insensitive" },
        unit: { equals: identity.unit, mode: "insensitive" },
        deleted_at: null,
      };
}

export async function lastKnownUnitCostInTx(tx: BackendTransaction, identity: IssueMaterialIdentity): Promise<number | null> {
  const row = await tx.offline_inventory_movements.findFirst({
    where: { ...identityWhere(identity), unit_cost: { not: null }, movement_type: { not: "ISSUED" } },
    orderBy: [{ movement_date: "desc" }, { created_at: "desc" }],
    select: { unit_cost: true },
  });
  return row?.unit_cost != null ? Number(row.unit_cost) : null;
}

/** Price fields for an ISSUED movement of `quantity`. `manualUnitPrice` null = not typed. */
export async function resolveIssuePriceInTx(
  tx: BackendTransaction,
  identity: IssueMaterialIdentity,
  quantity: number,
  manualUnitPrice: number | null
): Promise<IssuePriceFields> {
  if (manualUnitPrice !== null) {
    return { unit_cost: manualUnitPrice, total_cost: issueTotalCost(quantity, manualUnitPrice), unit_cost_source: "manual" };
  }
  const automatic = await lastKnownUnitCostInTx(tx, identity);
  if (automatic === null) return { unit_cost: null, total_cost: null, unit_cost_source: null };
  return { unit_cost: automatic, total_cost: issueTotalCost(quantity, automatic), unit_cost_source: "automatic" };
}
