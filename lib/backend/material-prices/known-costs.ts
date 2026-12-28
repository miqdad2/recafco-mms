import "server-only";

import type { BackendTransaction } from "@/lib/backend/shared/transaction";
import { getCostEstimates } from "@/lib/backend/store/cost-estimates";
import { parseMaterialKey } from "@/lib/backend/store/material-master";
import type { prisma } from "@/lib/db/prisma";
import { knownUnitCostOf, type KnownUnitCost } from "@/lib/store/known-cost";
import { buildBalanceKey, getLastUnitCostsForIdentities } from "@/lib/store/offline-inventory-data";

/** The known unit cost of some materials (lib/store/known-cost.ts), by the keys passed in. */
export async function getKnownUnitCosts(db: typeof prisma | BackendTransaction, keys: string[]): Promise<Map<string, KnownUnitCost | null>> {
  const materials = [...new Set(keys)].flatMap((key) => {
    const identity = parseMaterialKey(key);
    return identity ? [{ key, identity, canonical: buildBalanceKey(identity) }] : [];
  });
  const result = new Map<string, KnownUnitCost | null>(keys.map((k) => [k, null]));
  if (materials.length === 0) return result;
  const [last, estimates] = await Promise.all([getLastUnitCostsForIdentities(materials.map((m) => m.identity), db), getCostEstimates(db, materials.map((m) => m.canonical))]);
  for (const m of materials) result.set(m.key, knownUnitCostOf(last.get(m.canonical) ?? null, estimates.get(m.canonical) ?? null));
  return result;
}
