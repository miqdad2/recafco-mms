// Asset Repair History: current location, charges, matching filters and cost
// access. REAL, DISPOSABLE PostgreSQL database only: refuses to run unless
// DATABASE_URL names a database ending in "_test".
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? "").pathname.replace(/^\//, "");
  } catch {
    return "";
  }
})();
if (!dbName.endsWith("_test")) throw new Error(`Refusing to run: DATABASE_URL must point at a disposable *_test database (got "${dbName || "unset"}").`);

const { prisma } = await import("@/lib/db/prisma");
const { getAssetHistory } = await import("@/lib/reports/asset-history");
const { parseAssetHistoryFilters } = await import("@/lib/reports/asset-history-filters");
const { getJobCardCostTotalsBulk } = await import("@/lib/work-orders/job-card-cost-summary");
const { getActiveMovementsByAsset } = await import("@/lib/assets/movements-data");

type Ctx = Parameters<typeof getAssetHistory>[0];
const RUN = `AH-${Date.now()}`;
const ids = { assets: [] as string[], cards: [] as string[], sites: [] as string[], workers: [] as string[] };
let userId = "";
let otherId = "";

const context = (slug: string, over: { costs?: boolean; permissions?: string[]; userId?: string } = {}) =>
  ({
    userId: over.userId ?? userId,
    role: { id: "r", slug, name: slug },
    department: null,
    permissions: ["reports.view", ...(over.permissions ?? [])],
    profile: { full_name: slug, can_view_costs: over.costs ?? false },
  }) as unknown as Ctx;
const manager = () => context("maintenance_manager", { costs: true, permissions: ["work_orders.approve"] });
const report = (ctx: Ctx, params: Record<string, string> = {}) => getAssetHistory(ctx, parseAssetHistoryFilters({ assetType: RUN, ...params }));

async function asset(code: string, location: string | null) {
  const a = await prisma.assets.create({ data: { asset_code: `${RUN}-${code}`, asset_name: `Generator ${code}`, category: RUN, location } });
  ids.assets.push(a.id);
  return a.id;
}
const dayOf = (offset: number) => new Date(new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10));
async function card(assetId: string, o: { status?: string; day?: string; closedAt?: Date; deleted?: boolean; createdBy?: string } = {}) {
  const w = await prisma.work_orders.create({
    data: {
      asset_id: assetId, ordered_by: RUN, created_by: o.createdBy ?? userId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal",
      status: o.status ?? "In Progress", date_of_order: o.day ? new Date(`${o.day}T00:00:00Z`) : dayOf(0), deleted_at: o.deleted ? new Date() : null,
    },
  });
  ids.cards.push(w.id);
  if (o.closedAt) await prisma.approvals.create({ data: { work_order_id: w.id, status: "Closed", decided_at: o.closedAt, decided_by: userId } });
  return w.id;
}
const need = (work_order_id: string, name: string, qty: number) =>
  prisma.workOrderRequiredPart.create({ data: { work_order_id, description: `${RUN} ${name}`, quantity_required: qty, unit_of_measure: "PCS" } });
const issue = (work_order_id: string, name: string, qty: number, unitCost: number | null, at = new Date()) =>
  prisma.offline_inventory_movements.create({
    data: {
      movement_type: "ISSUED", movement_date: at, created_at: at, manual_material_name: `${RUN} ${name}`, quantity: qty, unit: "PCS", unit_cost: unitCost,
      total_cost: unitCost === null ? null : qty * unitCost, unit_cost_source: unitCost === null ? null : "manual", related_work_order_id: work_order_id, created_by: userId, counterparty: RUN,
    },
  });
async function labour(work_order_id: string, minutes: number, rate: number) {
  const w = await prisma.workerProfile.create({ data: { name: `${RUN} ${ids.workers.length}`, worker_type: "Technician", hourly_rate: rate } });
  ids.workers.push(w.id);
  const a = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id, worker_id: w.id, worker_role: "Technician", hourly_rate_snapshot: rate, status: "active" } });
  const end = new Date();
  await prisma.workOrderWorkSession.create({
    data: {
      work_order_id, worker_assignment_id: a.id, worker_id: w.id, status: "Completed", started_at: new Date(end.getTime() - minutes * 60_000), stopped_at: end, duration_minutes: minutes,
      hourly_rate_snapshot: rate, calculated_amount: (minutes / 60) * rate,
    },
  });
}

describe("Asset Repair History", () => {
  let moved = "", factory = "", nowhere = "", site = "";
  let known = "", late = "", open = "";
  before(async () => {
    const users = await prisma.profiles.findMany({ take: 2, select: { id: true } });
    [userId, otherId] = [users[0].id, users[1].id];
    site = (await prisma.asset_locations.create({ data: { name: `${RUN} Project` } })).id;
    ids.sites.push(site);
    [moved, factory, nowhere] = [await asset("A", "Factory"), await asset("B", "Factory"), await asset("C", null)];
    // Assignment only: the asset's own Location text still says Factory.
    await prisma.asset_movements.create({ data: { asset_id: moved, status: "ACTIVE", from_location: "Factory", to_location: `${RUN} Project`, asset_location_id: site, sent_date: dayOf(-2) } });
    await prisma.asset_movements.create({ data: { asset_id: factory, status: "RETURNED", to_location: `${RUN} Project`, asset_location_id: site, sent_date: dayOf(-9), actual_return_date: dayOf(-5) } });

    const closedAt = new Date(Date.now() - 3600_000);
    const earlier = new Date(Date.now() - 7200_000);
    // The release finding: 29 KWD issued, 2 KWD in the closure figure.
    known = await card(moved, { status: "Closed", closedAt });
    await need(known, "filter", 1);
    await issue(known, "filter", 1, 2, earlier);
    await issue(known, "unlisted", 3, 9, earlier);
    await labour(known, 90, 2);
    // Listed material issued again after closure.
    late = await card(moved, { status: "Closed", closedAt, day: "2026-11-10" });
    await need(late, "belt", 2);
    await issue(late, "belt", 1, 4.125, earlier);
    await issue(late, "belt", 1, 4.125);
    // Open card: labour and material to date, one issue with no price.
    open = await card(factory);
    await need(open, "oil", 2);
    await need(open, "grease", 1);
    await issue(open, "oil", 2, 1.5);
    await issue(open, "grease", 1, null);
    await labour(open, 20, 1);
    // Never counted.
    const deleted = await card(moved, { status: "Closed", closedAt, deleted: true });
    await need(deleted, "filter", 1);
    await issue(deleted, "filter", 1, 500, earlier);
    await card(nowhere, { status: "Approved", createdBy: otherId });
  });
  after(async () => {
    const inCards = { work_order_id: { in: ids.cards } };
    await prisma.offline_inventory_movements.deleteMany({ where: { related_work_order_id: { in: ids.cards } } });
    await prisma.workOrderWorkSession.deleteMany({ where: inCards });
    await prisma.workOrderWorkerAssignment.deleteMany({ where: inCards });
    await prisma.workOrderRequiredPart.deleteMany({ where: inCards });
    await prisma.approvals.deleteMany({ where: inCards });
    await prisma.work_orders.deleteMany({ where: { id: { in: ids.cards } } });
    await prisma.asset_movements.deleteMany({ where: { asset_id: { in: ids.assets } } });
    await prisma.assets.deleteMany({ where: { id: { in: ids.assets } } });
    await prisma.asset_locations.deleteMany({ where: { id: { in: ids.sites } } });
    await prisma.workerProfile.deleteMany({ where: { id: { in: ids.workers } } });
    await prisma.$disconnect();
  });
  const codes = (r: Awaited<ReturnType<typeof report>>) => r.assets.map((a) => a.code.slice(RUN.length + 1));
  const find = (r: Awaited<ReturnType<typeof report>>, id: string) => r.assets.flatMap((a) => a.jobCards).find((c) => c.id === id)!;

  it("a generator moved from Factory appears under its site and not under Factory", async () => {
    assert.deepEqual(codes(await report(manager(), { location: `site:${site}` })), ["A"]);
    assert.deepEqual(codes(await report(manager(), { location: "any-site" })), ["A"]);
    assert.deepEqual(codes(await report(manager(), { location: "other:factory" })), ["B"]);
    assert.deepEqual(codes(await report(manager(), { location: "none" })), ["C"]);
    assert.equal((await report(manager())).assets[0].location, `${RUN} Project`);
  });
  it("At Any Site is the same set as Assets & Equipment > At Site", async () => {
    const atSite = await getActiveMovementsByAsset();
    const live = await prisma.assets.findMany({ where: { id: { in: [...atSite.keys()] }, deleted_at: null }, select: { id: true } });
    const all = await getAssetHistory(manager(), parseAssetHistoryFilters({ location: "any-site" }));
    assert.deepEqual(all.assets.map((a) => a.id).sort(), live.map((a) => a.id).sort());
  });
  it("29 KWD issued against a 2 KWD closure keeps the closure amount and is marked incomplete", async () => {
    const c = find(await report(manager()), known).charges!;
    assert.deepEqual([c.labour, c.material, c.notIncluded], [3, 2, 27]);
    assert.equal(c.checks.length, 1);
    assert.match(c.checks[0], /not on the Job Card's material list, not included: 27\.000 KWD/);
  });
  it("stock issued after closure does not change the final amount", async () => {
    const c = find(await report(manager()), late).charges!;
    assert.deepEqual([c.material, c.notIncluded], [4.125, 4.125]);
    assert.match(c.checks.join(), /Job Card and Cost Reports show 8\.250 KWD/);
    const other = await getJobCardCostTotalsBulk(await prisma.work_orders.findMany({ where: { id: late }, select: { id: true, total_labor_cost: true, total_material_cost: true } }));
    assert.equal(other.get(late)!.materialCost, 8.25);
    assert.match(c.checks.join(), /Issued after closure, not included: 4\.125 KWD/);
  });
  it("an open card shows charges to date and flags a missing price", async () => {
    const c = find(await report(manager()), open).charges!;
    assert.deepEqual([c.labour, c.material], [0.333, 3]);
    assert.match(c.checks.join(), /1 material with no price/);
  });
  it("Job Card charges add up to the asset and report totals; deleted cards are left out", async () => {
    const r = await report(manager());
    assert.equal(r.jobCardCount, 4);
    assert.deepEqual(r.assets[0].totals, { labour: 3, material: 6.125, notIncluded: 31.125, incomplete: 2 });
    assert.deepEqual(r.totals, { labour: 3.333, material: 9.125, notIncluded: 31.125, incomplete: 3 });
  });
  it("agrees with the shared Job Card cost where nothing was issued after closure", async () => {
    const shared = await getJobCardCostTotalsBulk(await prisma.work_orders.findMany({ where: { id: { in: [known, open] } }, select: { id: true, total_labor_cost: true, total_material_cost: true } }));
    const r = await report(manager());
    for (const id of [known, open]) assert.deepEqual([find(r, id).charges!.labour, find(r, id).charges!.material], [shared.get(id)!.laborCost, shared.get(id)!.materialCost]);
  });
  it("status and date filters select the same cards", async () => {
    assert.equal((await report(manager(), { status: "Closed" })).jobCardCount, 2);
    assert.equal((await report(manager(), { dateFrom: "2026-11-10", dateTo: "2026-11-10" })).jobCardCount, 1);
    assert.equal((await report(manager(), { range: "custom", from: "2026-11-10", to: "2026-11-10" })).jobCardCount, 1);
  });
  it("without cost access no amount or check note is returned", async () => {
    const r = await report(context("maintenance_engineer"));
    assert.equal(r.jobCardCount, 4);
    assert.equal(r.totals, null);
    assert.ok(r.assets.every((a) => a.totals === null && a.jobCards.every((c) => c.charges === null)));
    assert.doesNotMatch(JSON.stringify(r), /KWD|labour|material"|notIncluded/);
  });
  it("Job Card visibility still applies", async () => {
    const r = await report(context("maintenance_data_entry", { userId: otherId }));
    assert.equal(r.jobCardCount, 1);
  });
  it("too many Job Cards are counted, never cut short", async () => {
    const r = await getAssetHistory(manager(), parseAssetHistoryFilters({ assetType: RUN }), 3);
    assert.deepEqual([r.tooMany, r.jobCardCount, r.assets.length, r.totals], [true, 4, 0, null]);
  });
  it("an asset id that does not exist returns nothing", async () => {
    assert.equal((await report(manager(), { assetId: randomUUID() })).assets.length, 0);
  });
});
