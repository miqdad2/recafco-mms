import { formatUnitCost } from "@/lib/store/unit-cost-correction";

// The unit cost a Job Card line of an Inventory material starts with.
// Client-safe.
//   confirmed - the last priced receipt or opening stock. The line stores no
//               price of its own and follows the inventory cost until it is
//               issued; the issue then saves the cost of that moment.
//   estimated - no priced stock yet: the estimate is copied to the line.
//   null      - nothing known, or the recorded cost is 0: the price stays
//               blank and may be typed for that Job Card only.

export type KnownUnitCost = { unitCost: number; kind: "confirmed" | "estimated" };

export function knownUnitCostOf(lastUnitCost: number | null, estimate: number | null): KnownUnitCost | null {
  if (lastUnitCost !== null) return lastUnitCost > 0 ? { unitCost: lastUnitCost, kind: "confirmed" } : null;
  return estimate !== null && estimate > 0 ? { unitCost: estimate, kind: "estimated" } : null;
}

export const knownCostLabel = (known: KnownUnitCost) => (known.kind === "confirmed" ? "Inventory cost" : "Estimated cost");

/** "1.153846 KWD per LITER" */
export const knownCostText = (known: KnownUnitCost, unit: string) => `${formatUnitCost(known.unitCost)} KWD per ${unit}`;
