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
  /** Value of stock issued to the card but left out of `material` (issues without any price add nothing here). */
  notIncluded: number;
  /** Why the charges may be incomplete; empty when nothing is wrong. */
  checks: string[];
};

const BATCH = 500;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const kwd = (n: number) => `${n.toFixed(3)} KWD`;
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const sum = (values: Array<number | null>) => round3(values.reduce<number>((total, v) => total + (v ?? 0), 0));

/** What a set of issues is worth, naming any part without a price. */
function worth(values: Array<number | null>): string {
  const unknown = values.filter((v) => v === null).length;
  if (unknown === values.length) return "price unknown";
  return unknown > 0 ? `${kwd(sum(values))}, plus ${count(unknown, "issue")} with no price` : kwd(sum(values));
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
      const listedCost = new Map(listed.map((m) => [m.movementId, m.totalCost]));
      // A listed issue is worth what the Job Card charges for it, any other its saved price.
      const valueOf = (m: (typeof issued)[number]) => (listedCost.has(m.id) ? listedCost.get(m.id)! : m.storedUnitCost === null ? null : round3(m.quantity * m.storedUnitCost));
      const lateListedCost = sum(listed.filter((m) => late.has(m.movementId)).map((m) => m.totalCost));
      const material = round3(columns.materialCost - lateListedCost);

      const checks: string[] = [];
      const unlisted = issued.filter((m) => !listedCost.has(m.id) && !late.has(m.id)).map(valueOf);
      const afterClosure = issued.filter((m) => late.has(m.id)).map(valueOf);
      if (unlisted.length > 0) checks.push(`Issued but not on the Job Card's material list, not included: ${worth(unlisted)}`);
      if (afterClosure.length > 0) checks.push(`Issued after closure, not included: ${worth(afterClosure)}`);
      if (lateListedCost > 0) checks.push(`The Job Card and Cost Reports show ${kwd(columns.materialCost)} because they add the stock issued after closure`);
      if (columns.unpricedMaterialLines > 0) checks.push(`${count(columns.unpricedMaterialLines, "material")} with no price, not included`);
      if (card.status === "Closed" && !card.closedAt) checks.push("No closure record, so the closure amount cannot be confirmed");
      if (labour?.workers.some((w) => w.total_minutes > 0 && w.hourly_rate_snapshot === 0)) checks.push("Worker time with no hourly rate");
      if (columns.laborNeedsReview) checks.push(`Older labour entry not added, may be a duplicate: ${kwd(columns.legacyLaborLinesCost)}`);
      if (columns.materialNeedsReview) checks.push(`Older material entry not added, may be a duplicate: ${kwd(columns.legacyMaterialLinesCost)}`);

      result.set(card.id, { labour: columns.laborCost, material, notIncluded: sum([...unlisted, ...afterClosure]), checks });
    }
  }
  return result;
}
