import "server-only";

import type { CurrentUserContext } from "@/lib/auth/context";
import {
  buildLocationOptions,
  createSiteResolver,
  currentLocationOf,
  matchesLocation,
  type LocationOptions,
} from "@/lib/assets/current-location";
import { prisma } from "@/lib/db/prisma";
import type { AssetHistoryFilters } from "@/lib/reports/asset-history-filters";
import { getJobCardCharges, type JobCardCharges } from "@/lib/reports/job-card-charges";
import { canViewCosts } from "@/lib/security/permissions";
import { getWorkOrderVisibilityFilter } from "@/lib/work-orders/visibility";

// Asset Repair History: the one read behind the screen report and the print
// preview. Deleted Job Cards and deleted assets are never included, and the
// viewer's Job Card visibility always applies. Without cost access no charge is
// read at all: `charges` is null everywhere.

const WAITING_STATUSES = ["Waiting Materials", "Waiting for Parts", "Waiting for Purchase"];
const FINISHED_STATUSES = ["Closed", "Cancelled", "Rejected"];

export const isOpenJobCard = (status: string) => !FINISHED_STATUSES.includes(status);

export type AssetHistoryJobCard = {
  id: string;
  number: string | null;
  date: string;
  complaint: string | null;
  workDone: string | null;
  status: string;
  closedDate: string | null;
  charges: JobCardCharges | null;
};

/** Totals of a set of Job Cards; `incomplete` counts those with a check note, `notIncluded` is the known value left out of `material`. */
export type ChargeTotals = { labour: number; material: number; notIncluded: number; incomplete: number };

export type AssetHistoryAsset = {
  id: string;
  code: string;
  name: string;
  type: string;
  location: string;
  jobCards: AssetHistoryJobCard[];
  open: number;
  waiting: number;
  lastRepair: string | null;
  totals: ChargeTotals | null;
};

export type AssetHistory = {
  /** Every asset matching the asset filters, by code, including those without a matching Job Card. */
  assets: AssetHistoryAsset[];
  jobCardCount: number;
  closedCount: number;
  openCount: number;
  totals: ChargeTotals | null;
  options: { locations: LocationOptions; assetTypes: string[]; assets: Array<{ id: string; code: string; name: string }> };
  /** More Job Cards than `maxJobCards`: nothing was loaded, only counted. */
  tooMany: boolean;
};

const round3 = (n: number) => Math.round(n * 1000) / 1000;

function totalsOf(cards: AssetHistoryJobCard[]): ChargeTotals {
  const charges = cards.flatMap((c) => c.charges ?? []);
  return {
    labour: round3(charges.reduce((sum, c) => sum + c.labour, 0)),
    material: round3(charges.reduce((sum, c) => sum + c.material, 0)),
    notIncluded: round3(charges.reduce((sum, c) => sum + c.notIncluded, 0)),
    incomplete: charges.filter((c) => c.checks.length > 0).length,
  };
}

export async function getAssetHistory(context: CurrentUserContext, filters: AssetHistoryFilters, maxJobCards = Infinity): Promise<AssetHistory> {
  const showCosts = canViewCosts(context);
  const [allAssets, sites, assignments] = await Promise.all([
    prisma.assets.findMany({
      where: { deleted_at: null },
      select: { id: true, asset_code: true, asset_name: true, category: true, location: true, departments: { select: { name: true } } },
      orderBy: { asset_code: "asc" },
    }),
    prisma.asset_locations.findMany({ select: { id: true, name: true, is_active: true } }),
    // The same rows Assets & Equipment counts as At Site (at most one per asset).
    prisma.asset_movements.findMany({ where: { status: "ACTIVE" }, select: { asset_id: true, asset_location_id: true, to_location: true } }),
  ]);

  const siteOf = createSiteResolver(sites);
  const assignmentOf = new Map(assignments.map((m) => [m.asset_id, m]));
  const located = allAssets.map((a) => ({
    ...a,
    current: currentLocationOf({ location: a.location, departmentName: a.departments?.name ?? null, assignment: assignmentOf.get(a.id) ?? null }, siteOf),
  }));
  const options = {
    locations: buildLocationOptions(sites, located.map((a) => a.current)),
    assetTypes: [...new Set(allAssets.map((a) => a.category))].sort((a, b) => a.localeCompare(b)),
    assets: allAssets.map((a) => ({ id: a.id, code: a.asset_code, name: a.asset_name })),
  };
  const selected = located.filter(
    (a) =>
      (!filters.assetId || a.id === filters.assetId) &&
      (!filters.assetType || a.category === filters.assetType) &&
      matchesLocation(filters.location, a.current)
  );

  const where = {
    deleted_at: null,
    asset_id: { in: selected.map((a) => a.id) },
    ...(filters.from || filters.to
      ? {
          date_of_order: {
            ...(filters.from ? { gte: new Date(`${filters.from}T00:00:00.000Z`) } : {}),
            ...(filters.to ? { lte: new Date(`${filters.to}T00:00:00.000Z`) } : {}),
          },
        }
      : {}),
    // "Not specified" is an empty division: the column is never null.
    ...(filters.division ? { worker_type: filters.division === "Not specified" ? "" : filters.division } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    AND: [getWorkOrderVisibilityFilter(context)],
  };
  if (Number.isFinite(maxJobCards)) {
    const jobCardCount = await prisma.work_orders.count({ where });
    if (jobCardCount > maxJobCards) return { assets: [], jobCardCount, closedCount: 0, openCount: 0, totals: null, options, tooMany: true };
  }

  const raw = await prisma.work_orders.findMany({
    where,
    select: {
      id: true,
      asset_id: true,
      work_order_number: true,
      date_of_order: true,
      operator_complaint: true,
      description_of_work: true,
      status: true,
      ...(showCosts ? { total_labor_cost: true, total_material_cost: true } : {}),
      approvals: { where: { status: "Closed" }, orderBy: { decided_at: "desc" }, take: 1, select: { decided_at: true } },
    },
    orderBy: [{ date_of_order: "desc" }, { created_at: "desc" }],
  });
  const cards = raw.map((w) => ({ ...w, closedAt: w.status === "Closed" ? (w.approvals[0]?.decided_at ?? null) : null }));
  const charges = showCosts
    ? await getJobCardCharges(cards.map((c) => ({ id: c.id, status: c.status, closedAt: c.closedAt, total_labor_cost: c.total_labor_cost, total_material_cost: c.total_material_cost })))
    : null;

  const byAsset = new Map<string, AssetHistoryJobCard[]>();
  for (const c of cards) {
    const list = byAsset.get(c.asset_id!) ?? [];
    list.push({
      id: c.id,
      number: c.work_order_number,
      date: c.date_of_order.toISOString().slice(0, 10),
      complaint: c.operator_complaint,
      workDone: c.description_of_work,
      status: c.status,
      closedDate: c.closedAt?.toISOString() ?? null,
      charges: charges?.get(c.id) ?? null,
    });
    byAsset.set(c.asset_id!, list);
  }

  const assets = selected.map((a): AssetHistoryAsset => {
    const jobCards = byAsset.get(a.id) ?? [];
    return {
      id: a.id,
      code: a.asset_code,
      name: a.asset_name,
      type: a.category,
      location: a.current.label,
      jobCards,
      open: jobCards.filter((c) => isOpenJobCard(c.status)).length,
      waiting: jobCards.filter((c) => WAITING_STATUSES.includes(c.status)).length,
      lastRepair: jobCards[0]?.date ?? null,
      totals: showCosts ? totalsOf(jobCards) : null,
    };
  });
  const all = assets.flatMap((a) => a.jobCards);
  return {
    assets,
    jobCardCount: all.length,
    closedCount: all.filter((c) => c.status === "Closed").length,
    openCount: all.filter((c) => isOpenJobCard(c.status)).length,
    totals: showCosts ? totalsOf(all) : null,
    options,
    tooMany: false,
  };
}
