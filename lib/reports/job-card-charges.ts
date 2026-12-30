import "server-only";

import { prisma } from "@/lib/db/prisma";
import { getJobCardPricingBulk } from "@/lib/work-orders/job-card-cost-summary";

// Labour and material charges per Job Card for the Asset Repair History.
//
// The amounts are the Job Card's own (Closure Review, print, Cost Reports:
// getJobCardPricingBulk), so a closed card shows its closure figure and an open
// one what is recorded so far. This module only adds what those figures leave
// out without saying so, as a check note:
//   - stock issued to the card for a material that is not on its list;
//   - stock issued after the closure was approved — kept out of the charge,
//     which stays the amount approved at closure.
// Read-only: nothing is corrected here. The caller checks canViewCosts.

export type JobCardCharges = {
  labour: number;
  material: number;
  /** Why the charges may be incomplete; empty when nothing is wrong. */
  checks: string[];
};

const BATCH = 500;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const kwd = (n: number) => `${n.toFixed(3)} KWD`;
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** What a set of issues is worth, naming any part without a saved price. */
function worth(issues: Array<{ quantity: number; storedUnitCost: number | null }>): string {
  const priced = issues.filter((i) => i.storedUnitCost !== null);
  const value = round3(priced.reduce((sum, i) => sum + i.quantity * i.storedUnitCost!, 0));
  const unknown = issues.length - priced.length;
  if (priced.length === 0) return "price unknown";
  return unknown > 0 ? `${kwd(value)}, plus ${count(unknown, "issue")} with no price` : kwd(value);
}

export async function getJobCardCharges(
  cards: Array<{ id: string; status: string; closedAt: Date | null; total_labor_cost: unknown; total_material_cost: unknown }>
): Promise<Map<string, JobCardCharges>> {
  const result = new Map<string, JobCardCharges>();
  for (let i = 0; i < cards.length; i += BATCH) {
    const batch = cards.slice(i, i + BATCH);
    const closedIds = batch.filter((c) => c.closedAt).map((c) => c.id);
    const [pricing, issueTimes] = await Promise.all([
      getJobCardPricingBulk(batch),
      closedIds.length === 0
        ? []
        : prisma.offline_inventory_movements.findMany({
            where: { related_work_order_id: { in: closedIds }, movement_type: "ISSUED", deleted_at: null },
            select: { id: true, created_at: true },
          }),
    ]);
    const issuedAt = new Map(issueTimes.map((m) => [m.id, m.created_at]));

    for (const card of batch) {
      const { columns, labour, priced, issued } = pricing.get(card.id)!;
      const late = new Set(card.closedAt ? issued.filter((m) => (issuedAt.get(m.id)?.getTime() ?? 0) > card.closedAt!.getTime()).map((m) => m.id) : []);
      const listed = [...priced.materialLineById.values()].flatMap((l) => l.issues);
      const listedIds = new Set(listed.map((m) => m.movementId));
      const lateListedCost = listed.reduce((sum, m) => sum + (late.has(m.movementId) ? (m.totalCost ?? 0) : 0), 0);

      const checks: string[] = [];
      const unlisted = issued.filter((m) => !listedIds.has(m.id) && !late.has(m.id));
      if (unlisted.length > 0) checks.push(`Issued but not on the Job Card's material list, not included: ${worth(unlisted)}`);
      if (late.size > 0) checks.push(`Issued after closure, not included: ${worth(issued.filter((m) => late.has(m.id)))}`);
      if (columns.unpricedMaterialLines > 0) checks.push(`${count(columns.unpricedMaterialLines, "material")} with no price, not included`);
      if (card.status === "Closed" && !card.closedAt) checks.push("No closure record, so the closure amount cannot be confirmed");
      if (labour?.workers.some((w) => w.total_minutes > 0 && w.hourly_rate_snapshot === 0)) checks.push("Worker time with no hourly rate");
      if (columns.laborNeedsReview) checks.push(`Older labour entry not added, may be a duplicate: ${kwd(columns.legacyLaborLinesCost)}`);
      if (columns.materialNeedsReview) checks.push(`Older material entry not added, may be a duplicate: ${kwd(columns.legacyMaterialLinesCost)}`);

      result.set(card.id, { labour: columns.laborCost, material: round3(columns.materialCost - lateListedCost), checks });
    }
  }
  return result;
}
