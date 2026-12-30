// Optional unit price on stock issues — REAL, DISPOSABLE PostgreSQL database
// only: refuses to run unless DATABASE_URL names a database ending in "_test".
// The issue keeps the price it was made at (typed, else automatic, else
// unknown); every Job Card cost reader uses it; old issues are never changed.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? "").pathname.replace(/^\//, "");
  } catch {
    return "";
  }
})();
if (!dbName.endsWith("_test")) {
  throw new Error(`Refusing to run: DATABASE_URL must point at a disposable *_test database (got "${dbName || "unset"}").`);
}
register("./session-stub-hooks.mjs", import.meta.url);

const { prisma } = await import("@/lib/db/prisma");
const { requireUser } = await import("@/lib/auth/context");
const { issueOfflineMaterialAction } = await import("@/app/actions/offline-inventory");
const { processJobCardMaterials } = await import("@/lib/backend/work-orders/material-processing");
const { getJobCardCostSummary, getJobCardCostTotalsBulk } = await import("@/lib/work-orders/job-card-cost-summary");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const { getLastUnitCostsForIdentities, buildBalanceKey } = await import("@/lib/store/offline-inventory-data");
const { getClosureReviewDetailAction } = await import("@/app/actions/closure-requests");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `IPR-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
const movementWhere = () => ({ OR: [{ manual_material_name: { startsWith: RUN } }, { related_work_order_id: { in: workOrderIds } }] });

async function signInAs(slug: string): Promise<Ctx> {
  const user = await prisma.auth_users.findFirst({
    where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } },
    select: { id: true, profile_id: true },
  });
  assert.ok(user, `an active ${slug} account is required`);
  const token = randomBytes(32).toString("hex");
  const s = await prisma.auth_sessions.create({
    data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) },
    select: { id: true },
  });
  sessionIds.push(s.id);
  g.__TEST_SESSION_TOKEN = token;
  return requireUser();
}

let creatorId = "";
async function jobCard() {
  const wo = await prisma.work_orders.create({
    data: { ordered_by: RUN, created_by: creatorId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: "In Progress" },
  });
  workOrderIds.push(wo.id);
  return wo;
}
async function receive(name: string, qty: number, unitCost: number | null, daysAgo: number) {
  return prisma.offline_inventory_movements.create({
    data: {
      movement_type: "RECEIVED", movement_date: new Date(Date.now() - daysAgo * 86_400_000), manual_material_name: name, quantity: qty, unit: "PCS",
      unit_cost: unitCost, total_cost: unitCost !== null ? qty * unitCost : null, created_by: creatorId,
    },
  });
}
function issueForm(name: string, qty: number, workOrderId: string, price?: string) {
  const f = new FormData();
  f.set("movement_date", new Date().toISOString().slice(0, 10));
  f.set("submission_id", randomUUID());
  f.set("part_id", "__manual__");
  f.set("manual_material_name", name);
  f.set("quantity", String(qty));
  f.set("unit", "PCS");
  f.set("counterparty", `Job Card ${RUN}`);
  f.set("related_work_order_id", workOrderId);
  f.set("add_to_job_card", "1"); // only used for a material that is not on the list yet
  if (price !== undefined) f.set("unit_price", price);
  return f;
}
const lastIssue = (name: string) =>
  prisma.offline_inventory_movements.findFirstOrThrow({ where: { manual_material_name: name, movement_type: "ISSUED" }, orderBy: { created_at: "desc" } });

describe("Optional issue unit price (disposable DB)", () => {
  let manager: Ctx;
  const m = (s: string) => `${RUN} ${s}`;

  before(async () => {
    const de = await signInAs("maintenance_data_entry");
    creatorId = de.userId;
    manager = await signInAs("maintenance_manager");
    assert.ok(manager.profile.can_view_costs || manager.permissions.includes("costs.view"), "the Manager account must have cost permission");
  });

  after(async () => {
    await prisma.audit_logs.deleteMany({ where: { action: "offline_inventory.issue_price_entered", summary: { contains: RUN } } }).catch(() => {});
    const ids = (await prisma.offline_inventory_movements.findMany({ where: movementWhere(), select: { id: true } })).map((r) => r.id);
    if (ids.length) await prisma.audit_logs.deleteMany({ where: { entity_id: { in: ids } } }).catch(() => {});
    await prisma.offline_inventory_movements.deleteMany({ where: movementWhere() });
    if (workOrderIds.length) {
      await prisma.workOrderRequiredPart.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
      await prisma.audit_logs.deleteMany({ where: { entity_id: { in: workOrderIds } } }).catch(() => {});
      await prisma.notifications.deleteMany({ where: { entity_id: { in: workOrderIds } } }).catch(() => {});
      await prisma.work_orders.deleteMany({ where: { id: { in: workOrderIds } } });
    }
    if (sessionIds.length) await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("typed price is used and kept; a later receipt never re-prices it; audit records who", async () => {
    const wo = await jobCard();
    await prisma.workOrderRequiredPart.create({ data: { work_order_id: wo.id, description: m("Belt"), quantity_required: 4, unit_of_measure: "PCS" } });
    await receive(m("Belt"), 10, 2, 5);
    await signInAs("maintenance_manager");
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(m("Belt"), 4, wo.id, "3.250")), { ok: true });
    const issued = await lastIssue(m("Belt"));
    assert.deepEqual([Number(issued.unit_cost), Number(issued.total_cost), issued.unit_cost_source], [3.25, 13, "manual"]);
    const audit = await prisma.audit_logs.findFirst({ where: { action: "offline_inventory.issue_price_entered", entity_id: issued.id } });
    assert.ok(audit, "audit row for the typed price");
    assert.equal(audit.actor_id, manager.userId);

    await receive(m("Belt"), 10, 9, 0); // newer, higher receipt price
    const fulfillment = await getMaterialFulfillmentForWorkOrder(prisma, wo.id);
    const print = (await getJobCardCostSummary(manager, wo.id, fulfillment))!;
    assert.equal(print.materialCostTotal, 13, "still 4 × 3.250 — not re-priced at 9.000");
    const bulk = (await getJobCardCostTotalsBulk([{ id: wo.id, total_labor_cost: 0, total_material_cost: 0 }])).get(wo.id)!;
    assert.equal(bulk.inventoryMaterialCost, 13);
    const review = await getClosureReviewDetailAction(wo.id);
    assert.equal(review?.materialCostTotal, 13);
    // An issue's price never becomes the material's stock cost.
    const last = await getLastUnitCostsForIdentities([{ part_id: null, manual_material_name: m("Belt"), unit: "PCS" }]);
    assert.equal(last.get(buildBalanceKey({ part_id: null, manual_material_name: m("Belt"), unit: "PCS" })), 9);
  });

  it("blank price → automatic last known cost, stored on the issue; unknown stays unknown; typed 0 is a real 0", async () => {
    const wo = await jobCard();
    await receive(m("Oil"), 10, 1.5, 3);
    await receive(m("Rag"), 10, null, 3);
    await receive(m("Free"), 10, 4, 3);
    await signInAs("maintenance_manager");
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(m("Oil"), 2, wo.id, "")), { ok: true });
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(m("Rag"), 1, wo.id)), { ok: true });
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(m("Free"), 1, wo.id, "0")), { ok: true });
    const oil = await lastIssue(m("Oil"));
    assert.deepEqual([Number(oil.unit_cost), Number(oil.total_cost), oil.unit_cost_source], [1.5, 3, "automatic"]);
    const rag = await lastIssue(m("Rag"));
    assert.deepEqual([rag.unit_cost, rag.total_cost, rag.unit_cost_source], [null, null, null], "unknown is never 0");
    const free = await lastIssue(m("Free"));
    assert.deepEqual([Number(free.unit_cost), Number(free.total_cost), free.unit_cost_source], [0, 0, "manual"]);
  });

  it("Data Entry (no cost permission) cannot send a price; its issue still gets the automatic price", async () => {
    const wo = await jobCard();
    await receive(m("Bolt"), 10, 0.25, 2);
    await signInAs("maintenance_data_entry");
    const refused = await issueOfflineMaterialAction(null, issueForm(m("Bolt"), 2, wo.id, "5"));
    assert.equal(refused?.ok, false);
    assert.match(String((refused as { error?: string }).error), /permission to set a material price/);
    assert.equal(await prisma.offline_inventory_movements.count({ where: { manual_material_name: m("Bolt"), movement_type: "ISSUED" } }), 0, "nothing issued");
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(m("Bolt"), 2, wo.id)), { ok: true });
    const bolt = await lastIssue(m("Bolt"));
    assert.deepEqual([Number(bolt.unit_cost), bolt.unit_cost_source], [0.25, "automatic"]);
    // Quantity checks unchanged: more than the balance is refused.
    const tooMany = await issueOfflineMaterialAction(null, issueForm(m("Bolt"), 50, wo.id));
    assert.equal(tooMany?.ok, false);
  });

  it("Process Materials: per-line typed price, blank line automatic; only cost-permitted users may type", async () => {
    const wo = await jobCard();
    const a = await prisma.workOrderRequiredPart.create({ data: { work_order_id: wo.id, description: m("Hose"), quantity_required: 2, unit_of_measure: "PCS" } });
    await prisma.workOrderRequiredPart.create({ data: { work_order_id: wo.id, description: m("Clamp"), quantity_required: 3, unit_of_measure: "PCS" } });
    await receive(m("Hose"), 5, 7, 2);
    await receive(m("Clamp"), 5, 0.5, 2);
    const de = await signInAs("maintenance_data_entry");
    await assert.rejects(processJobCardMaterials(de, wo.id, { unitPriceByLineId: { [a.id]: 6 } }), /permission to set a material price/);
    assert.equal(await prisma.offline_inventory_movements.count({ where: { related_work_order_id: wo.id, movement_type: "ISSUED" } }), 0);
    const mgr = await signInAs("maintenance_manager");
    const r = await processJobCardMaterials(mgr, wo.id, { unitPriceByLineId: { [a.id]: 6.5 } });
    assert.equal(r.issuedCount, 2);
    const hose = await lastIssue(m("Hose"));
    const clamp = await lastIssue(m("Clamp"));
    assert.deepEqual([Number(hose.unit_cost), Number(hose.total_cost), hose.unit_cost_source], [6.5, 13, "manual"]);
    assert.deepEqual([Number(clamp.unit_cost), Number(clamp.total_cost), clamp.unit_cost_source], [0.5, 1.5, "automatic"]);
    const print = (await getJobCardCostSummary(mgr, wo.id, await getMaterialFulfillmentForWorkOrder(prisma, wo.id)))!;
    assert.equal(print.materialCostTotal, 14.5);
  });

  it("historical issues are never changed; issues at different prices on one line are summed exactly", async () => {
    const wo = await jobCard();
    const line = await prisma.workOrderRequiredPart.create({ data: { work_order_id: wo.id, description: m("Filter"), quantity_required: 6, unit_of_measure: "PCS" } });
    await receive(m("Filter"), 20, 2, 10);
    // An issue recorded before this release: no stored price.
    const old = await prisma.offline_inventory_movements.create({
      data: { movement_type: "ISSUED", movement_date: new Date(Date.now() - 5 * 86_400_000), manual_material_name: m("Filter"), quantity: 2, unit: "PCS", related_work_order_id: wo.id, created_by: creatorId },
    });
    await signInAs("maintenance_manager");
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(m("Filter"), 1, wo.id, "3")), { ok: true });
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(m("Filter"), 3, wo.id)), { ok: true }); // automatic 2.000
    const before = await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: old.id } });
    const fulfillment = await getMaterialFulfillmentForWorkOrder(prisma, wo.id);
    const print = (await getJobCardCostSummary(manager, wo.id, fulfillment))!;
    // old 2 × 2.000 (last known) + 1 × 3.000 (typed) + 3 × 2.000 (automatic) = 13.000
    assert.equal(print.materialCostTotal, 13);
    const l = print.materialLineById.get(line.id)!;
    assert.equal(l.totalCost, 13);
    assert.equal(l.unitCost, 2.167, "quantity-weighted average of the issue prices");
    assert.equal(l.isUnpriced, false);
    const after = await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: old.id } });
    assert.deepEqual([after.unit_cost, after.unit_cost_source, after.updated_at.getTime()], [null, null, before.updated_at.getTime()], "old issue untouched");
  });
});
