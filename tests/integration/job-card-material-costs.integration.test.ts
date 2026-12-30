// Job Card material pricing — estimated cost on the New Job Card, issue-time
// price suggestion, Manager price corrections in Closure Review, manual line
// cost confirmation, totals, history, concurrency and closure approval.
// REAL, DISPOSABLE PostgreSQL database only (DATABASE_URL must end in "_test").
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
const creation = await import("@/lib/backend/work-orders/job-card-creation");
const { processJobCardMaterials } = await import("@/lib/backend/work-orders/material-processing");
const { saveJobCardMaterialPrices } = await import("@/lib/backend/work-orders/material-cost-review");
const { getClosureReviewDetailAction } = await import("@/app/actions/closure-requests");
const { getJobCardMaterialsModalDataAction } = await import("@/app/actions/daily-activity-materials");
const { issueOfflineMaterialAction } = await import("@/app/actions/offline-inventory");
const { getJobCardCostSummary, getJobCardCostTotalsBulk } = await import("@/lib/work-orders/job-card-cost-summary");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const { buildBalanceKey, getOfflineInventoryBalance } = await import("@/lib/store/offline-inventory-data");
const hours = await import("@/lib/backend/work-orders/manager-work-hours");
const service = await import("@/lib/backend/work-orders/service");
const maintenance = await import("@/app/actions/maintenance");
const rules = await import("@/lib/work-orders/material-cost-rules");
const { getCostReport, parseReportFilters } = await import("@/lib/reports/data");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `JCMC-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds = new Set<string>();
const workerIds: string[] = [];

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

const name = (s: string) => `${RUN} ${s}`;
const keyOf = (n: string) => buildBalanceKey({ part_id: null, manual_material_name: n, unit: "PCS" });
let assetId = "";
let creatorId = "";

async function receive(n: string, qty: number, unitCost: number | null) {
  await prisma.offline_inventory_movements.create({
    data: {
      movement_type: "RECEIVED", movement_date: new Date(Date.now() - 86_400_000), manual_material_name: n, quantity: qty, unit: "PCS",
      unit_cost: unitCost, total_cost: unitCost !== null ? qty * unitCost : null, created_by: creatorId,
    },
  });
}

type Line =
  | { kind: "inventory"; name: string; qty: string; cost?: string }
  | { kind: "manual"; description: string; qty: string; unit: string; cost?: string };

function wizardForm(label: string, lines: Line[]) {
  const fd = new FormData();
  fd.set("intent", "submit_for_approval");
  fd.set("asset_id", assetId);
  fd.set("ordered_by", `${RUN} ${label}`);
  fd.set("date_of_order", "2026-12-24");
  fd.set("maintenance_type", "Repair");
  fd.set("worker_type", "Mechanical");
  fd.set("priority", "Normal");
  fd.set("operator_complaint", "Material pricing test");
  fd.set("req_parts_inventory_first", "1");
  lines.forEach((l, i) => {
    fd.set(`req_part_entry_type_${i}`, l.kind);
    if (l.kind === "inventory") {
      fd.set(`req_part_description_${i}`, l.name);
      fd.set(`req_part_material_key_${i}`, keyOf(l.name));
      fd.set(`req_part_quantity_${i}`, l.qty);
      fd.set(`req_part_entered_unit_${i}`, "PCS");
      fd.set(`req_part_uom_${i}`, "PCS");
    } else {
      fd.set(`req_part_description_${i}`, l.description);
      fd.set(`req_part_quantity_${i}`, l.qty);
      fd.set(`req_part_entered_unit_${i}`, l.unit);
      fd.set(`req_part_uom_${i}`, l.unit);
    }
    if (l.cost !== undefined) fd.set(`req_part_unit_cost_${i}`, l.cost);
  });
  return fd;
}
async function create(ctx: Ctx, label: string, lines: Line[]) {
  const r = await creation.createJobCardFromForm(ctx, wizardForm(label, lines), { submissionId: randomUUID(), correlationId: randomUUID(), route: "test" });
  if (r.ok) workOrderIds.add(r.jobCard.id);
  return r;
}
async function createOk(ctx: Ctx, label: string, lines: Line[]) {
  const r = await create(ctx, label, lines);
  assert.ok(r.ok, `Job Card should be created: ${!r.ok ? r.message : ""}`);
  return r.jobCard.id;
}
const rowsOf = (id: string) => prisma.workOrderRequiredPart.findMany({ where: { work_order_id: id }, orderBy: [{ created_at: "asc" }, { id: "asc" }] });
const issuesOf = (id: string) =>
  prisma.offline_inventory_movements.findMany({ where: { related_work_order_id: id, movement_type: "ISSUED", deleted_at: null }, orderBy: [{ created_at: "asc" }, { id: "asc" }] });
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
function issueForm(n: string, qty: number, workOrderId: string, price?: string) {
  const f = new FormData();
  f.set("movement_date", new Date().toISOString().slice(0, 10));
  f.set("submission_id", randomUUID());
  f.set("part_id", "__manual__");
  f.set("manual_material_name", n);
  f.set("quantity", String(qty));
  f.set("unit", "PCS");
  f.set("counterparty", `Job Card ${RUN}`);
  f.set("related_work_order_id", workOrderId);
  if (price !== undefined) f.set("unit_price", price);
  return f;
}
async function balanceOf(n: string) {
  const { balanceItems } = await getOfflineInventoryBalance();
  return balanceItems.find((b) => b.key === keyOf(n))?.balance ?? null;
}
const fp = (id: string) => hours.getWorkTimeFingerprint(prisma, id);

describe("Job Card material pricing (disposable DB)", () => {
  let dataEntry: Ctx;
  let manager: Ctx;

  before(async () => {
    dataEntry = await signInAs("maintenance_data_entry");
    creatorId = dataEntry.userId;
    assert.equal(dataEntry.profile.can_view_costs || dataEntry.permissions.includes("costs.view"), false, "Data Entry must not have cost permission");
    manager = await signInAs("maintenance_manager");
    assert.ok(manager.profile.can_view_costs || manager.permissions.includes("costs.view"), "the Manager account must have cost permission");
    const asset = await prisma.assets.findFirst({ where: { deleted_at: null }, select: { id: true } });
    assert.ok(asset, "an asset is required");
    assetId = asset.id;
    await receive(name("Filter"), 50, null); // no stock price
    await receive(name("Belt"), 50, 2); // stock price 2.000
    await receive(name("Hose"), 50, null);
  });

  after(async () => {
    g.__TEST_SESSION_TOKEN = undefined;
    const ids = [...workOrderIds];
    if (ids.length) {
      const w = { work_order_id: { in: ids } };
      await prisma.job_card_material_cost_changes.deleteMany({ where: w });
      const movementIds = (await prisma.offline_inventory_movements.findMany({ where: { related_work_order_id: { in: ids } }, select: { id: true } })).map((m) => m.id);
      await prisma.audit_logs.deleteMany({ where: { entity_id: { in: [...ids, ...movementIds] } } }).catch(() => {});
      await prisma.offline_inventory_movements.deleteMany({ where: { related_work_order_id: { in: ids } } });
      const requests = await prisma.parts_requests.findMany({ where: w, select: { id: true } });
      await prisma.parts_request_items.deleteMany({ where: { parts_request_id: { in: requests.map((r) => r.id) } } }).catch(() => {});
      await prisma.parts_requests.deleteMany({ where: w }).catch(() => {});
      await prisma.approvals.deleteMany({ where: w });
      await prisma.jobCardRequirementConfirmation.deleteMany({ where: w });
      await prisma.workOrderWorkSession.deleteMany({ where: w });
      await prisma.workOrderWorkerAssignment.deleteMany({ where: w });
      await prisma.workOrderRequiredPart.deleteMany({ where: w });
      await prisma.notifications.deleteMany({ where: { entity_id: { in: ids } } }).catch(() => {});
      await prisma.workflowInstance.deleteMany({ where: { entity_id: { in: ids } } }).catch(() => {});
      await prisma.work_orders.deleteMany({ where: { id: { in: ids } } }).catch((e) => console.warn("work order cleanup:", e.message));
    }
    await prisma.offline_inventory_movements.deleteMany({ where: { manual_material_name: { startsWith: RUN } } });
    if (workerIds.length) await prisma.workerProfile.deleteMany({ where: { id: { in: workerIds } } });
    if (sessionIds.length) await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("1. rules: blank = unknown, 0 is a real price, bad numbers refused, totals never invent 0", () => {
    assert.deepEqual(rules.parseMaterialUnitCost(""), { ok: true, value: null });
    assert.deepEqual(rules.parseMaterialUnitCost("0"), { ok: true, value: 0 });
    assert.deepEqual(rules.parseMaterialUnitCost("1,250.5"), { ok: true, value: 1250.5 });
    for (const bad of ["-1", "1.2345", "abc", "1e3", "NaN", "Infinity", "1000000"]) assert.equal(rules.parseMaterialUnitCost(bad).ok, false, bad);
    assert.equal(rules.materialLineTotal(3, null), null);
    assert.equal(rules.materialLineTotal(3, 0), 0);
    assert.equal(rules.materialLineTotal(3, 1.333), 3.999);
    assert.equal(rules.combinePriceStatuses(["entered", "missing", "stock_price"]), "missing");
    assert.equal(rules.isPriceReplacement(null, 2), false);
    assert.equal(rules.isPriceReplacement(2, 2.0004), false);
    assert.equal(rules.isPriceReplacement(2, 2.5), true);
  });

  it("2. Data Entry saves Job Card prices for Inventory and manual lines (blank, zero, value); numbering unchanged; a manual line's price counts", async () => {
    await signInAs("maintenance_data_entry");
    const id = await createOk(dataEntry, "estimates", [
      { kind: "inventory", name: name("Filter"), qty: "2", cost: "1.250" },
      { kind: "inventory", name: name("Belt"), qty: "1", cost: "" },
      { kind: "manual", description: name("Outside welding"), qty: "1", unit: "JOB", cost: "0" },
      { kind: "manual", description: name("Crane hire"), qty: "2", unit: "SERVICE" },
    ]);
    const wo = await prisma.work_orders.findUniqueOrThrow({ where: { id } });
    assert.ok(wo.work_order_number, "Job Card got its normal number");
    const rows = await rowsOf(id);
    assert.deepEqual(rows.map((r) => [r.entry_type, num(r.estimated_unit_cost), num(r.confirmed_unit_cost)]), [
      ["inventory", 1.25, null],
      ["inventory", null, null],
      ["manual", 0, null],
      ["manual", null, null],
    ]);
    // The Job Card price of a manual line is its price (0 is a real 0); blank stays unknown.
    await signInAs("maintenance_manager");
    const fulfillment = await getMaterialFulfillmentForWorkOrder(prisma, id);
    const print = (await getJobCardCostSummary(manager, id, fulfillment))!;
    assert.equal(print.materialCostTotal, 0);
    assert.equal(print.hasUnpricedMaterial, true, "a manual line with no price at all is missing");
    assert.deepEqual(print.manualLines.map((m) => [m.estimatedUnitCost, m.totalCost, m.priceStatus]), [
      [0, 0, "job_card_price"],
      [null, null, "missing"],
    ]);
  });

  it("3. invalid or unauthorised estimates are refused; the Job Card is not created", async () => {
    for (const bad of ["-2", "1.2345", "abc"]) {
      const r = await create(dataEntry, `bad ${bad}`, [{ kind: "inventory", name: name("Filter"), qty: "1", cost: bad }]);
      assert.equal(r.ok, false, bad);
    }
    const storeLike = { ...dataEntry, permissions: [], role: { ...dataEntry.role!, slug: "store_keeper" } } as Ctx;
    const r = await create(storeLike, "no permission", [{ kind: "inventory", name: name("Filter"), qty: "1", cost: "1.000" }]);
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.message : "", /price editing permission has changed/);
    assert.equal(await prisma.work_orders.count({ where: { ordered_by: { in: [`${RUN} no permission`, `${RUN} bad -2`] } } }), 0);
  });

  it("4. Process Materials: the estimate is offered only when there is no stock price; it is never applied on its own", async () => {
    const id = await createOk(manager, "process", [
      { kind: "inventory", name: name("Filter"), qty: "2", cost: "1.250" },
      { kind: "inventory", name: name("Belt"), qty: "1", cost: "9.000" },
    ]);
    const [filterLine, beltLine] = await rowsOf(id);
    await signInAs("maintenance_manager");
    const modal = (await getJobCardMaterialsModalDataAction(id))!;
    assert.equal(modal.estimatedUnitCostByLineId[filterLine.id], 1.25, "no stock price → estimate offered");
    assert.equal(modal.estimatedUnitCostByLineId[beltLine.id], null, "a stock price exists → no estimate offered");
    assert.equal(modal.suggestedUnitCostByLineId[beltLine.id], 2);
    await signInAs("maintenance_data_entry");
    const dataEntryModal = (await getJobCardMaterialsModalDataAction(id))!;
    assert.deepEqual([dataEntryModal.canSetPrices, dataEntryModal.estimatedUnitCostByLineId], [false, {}], "no prices reach Data Entry");
    // Data Entry processes: no typed price; the estimate is NOT used.
    await processJobCardMaterials(dataEntry, id);
    const issues = await issuesOf(id);
    const byName = new Map(issues.map((m) => [m.manual_material_name, m]));
    assert.deepEqual([num(byName.get(name("Filter"))!.unit_cost), byName.get(name("Filter"))!.unit_cost_source], [null, null]);
    assert.deepEqual([num(byName.get(name("Belt"))!.unit_cost), byName.get(name("Belt"))!.unit_cost_source], [2, "automatic"]);
    // Data Entry may not change an actual cost afterwards.
    await assert.rejects(
      saveJobCardMaterialPrices(dataEntry, id, { edits: [{ kind: "issue", movementId: byName.get(name("Filter"))!.id, unitCost: 1 }], reason: null, expectedFingerprint: await fp(id) }),
      /Only the Maintenance Manager/
    );
  });

  it("5. Manager corrects one issue of a line issued twice at different prices; the other issue, stock and quantities stay; history recorded", async () => {
    const id = await createOk(dataEntry, "mixed", [{ kind: "inventory", name: name("Hose"), qty: "4" }]);
    await signInAs("maintenance_manager");
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(name("Hose"), 1, id, "3.000")), { ok: true });
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(name("Hose"), 3, id)), { ok: true });
    const [first, second] = await issuesOf(id);
    assert.deepEqual([num(first.unit_cost), num(second.unit_cost)], [3, null]);
    const balanceBefore = await balanceOf(name("Hose"));

    let detail = (await getClosureReviewDetailAction(id))!;
    assert.equal(detail.canEditMaterialCosts, true);
    const line = detail.materials.find((m) => m.description === name("Hose"))!;
    assert.deepEqual(line.issues.map((i) => [i.quantity, i.unitCost, i.priceStatus]), [
      [1, 3, "entered"],
      [3, null, "missing"],
    ]);
    assert.equal(detail.hasUnpricedMaterial, true);
    assert.equal(detail.materialCostTotal, 3);

    const r = await saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: second.id, unitCost: 5 }], reason: null, expectedFingerprint: detail.timeFingerprint });
    assert.equal(r.changed, 1);
    const [first2, second2] = await issuesOf(id);
    assert.deepEqual([num(first2.unit_cost), first2.unit_cost_source, first2.updated_at.getTime()], [3, "manual", first.updated_at.getTime()], "the other issue is untouched");
    assert.deepEqual([num(second2.unit_cost), num(second2.total_cost), second2.unit_cost_source, num(second2.quantity)], [5, 15, "manual", 3]);
    assert.equal(await balanceOf(name("Hose")), balanceBefore, "stock balance unchanged");
    const history = await prisma.job_card_material_cost_changes.findMany({ where: { work_order_id: id } });
    assert.deepEqual(history.map((h) => [h.movement_id, num(h.previous_unit_cost), num(h.new_unit_cost), num(h.quantity), h.changed_by]), [[second.id, null, 5, 3, manager.userId]]);

    detail = (await getClosureReviewDetailAction(id))!;
    assert.equal(detail.materialCostTotal, 18, "3 × 1 + 5 × 3");
    assert.equal(detail.hasUnpricedMaterial, false);
    assert.equal(detail.timeFingerprint, r.fingerprint, "the save returns the fingerprint the review now shows");
    // Every reader agrees.
    const fulfillment = await getMaterialFulfillmentForWorkOrder(prisma, id);
    const print = (await getJobCardCostSummary(manager, id, fulfillment))!;
    const bulk = (await getJobCardCostTotalsBulk([{ id, total_labor_cost: 0, total_material_cost: 0 }])).get(id)!;
    assert.deepEqual([print.materialCostTotal, bulk.inventoryMaterialCost, bulk.unpricedMaterialLines], [18, 18, 0]);
  });

  it("6. replacing a saved price needs a reason; a stale screen is refused; nothing changes on refusal", async () => {
    const id = await createOk(dataEntry, "reason", [{ kind: "inventory", name: name("Hose"), qty: "1" }]);
    await signInAs("maintenance_manager");
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(name("Hose"), 1, id, "3.000")), { ok: true });
    const [issue] = await issuesOf(id);
    const opened = await fp(id);
    await assert.rejects(
      saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 3.5 }], reason: "", expectedFingerprint: opened }),
      (e: Error) => e.message === rules.PRICE_REASON_REQUIRED_MESSAGE
    );
    await assert.rejects(
      saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 3.5 }], reason: "Invoice", expectedFingerprint: "stale" }),
      (e: Error) => e.message === rules.PRICES_CHANGED_MESSAGE
    );
    assert.equal(num((await issuesOf(id))[0].unit_cost), 3, "refused saves change nothing");
    const ok = await saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 3.5 }], reason: "Supplier invoice INV-1", expectedFingerprint: opened });
    assert.equal(ok.changed, 1);
    const [h] = await prisma.job_card_material_cost_changes.findMany({ where: { work_order_id: id } });
    assert.deepEqual([num(h.previous_unit_cost), h.previous_source, num(h.new_unit_cost), h.reason], [3, "manual", 3.5, "Supplier invoice INV-1"]);
    // The old fingerprint is now stale too.
    await assert.rejects(
      saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 4 }], reason: "again", expectedFingerprint: opened }),
      (e: Error) => e.message === rules.PRICES_CHANGED_MESSAGE
    );
    // Bad input and someone else's movement are refused.
    await assert.rejects(saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: -1 }], reason: null, expectedFingerprint: ok.fingerprint }));
    await assert.rejects(saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 1.2345 }], reason: null, expectedFingerprint: ok.fingerprint }));
    await assert.rejects(saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: randomUUID(), unitCost: 1 }], reason: null, expectedFingerprint: ok.fingerprint }));
  });

  it("7. two Managers saving at once: exactly one wins, the other is told to reload", async () => {
    const id = await createOk(dataEntry, "race", [{ kind: "inventory", name: name("Hose"), qty: "1" }]);
    await signInAs("maintenance_manager");
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(name("Hose"), 1, id)), { ok: true });
    const [issue] = await issuesOf(id);
    const opened = await fp(id);
    const results = await Promise.allSettled([
      saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 1 }], reason: null, expectedFingerprint: opened }),
      saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 2 }], reason: null, expectedFingerprint: opened }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.equal(rejected.reason.message, rules.PRICES_CHANGED_MESSAGE);
    assert.equal(await prisma.job_card_material_cost_changes.count({ where: { work_order_id: id } }), 1);
  });

  it("8. manual line cost confirmed (0 is valid) counts in Material Cost; a cost viewer without the Manager role cannot change costs", async () => {
    const id = await createOk(dataEntry, "manual", [
      { kind: "manual", description: name("Outside machining"), qty: "2", unit: "JOB", cost: "10.000" },
      { kind: "manual", description: name("Free inspection"), qty: "1", unit: "SERVICE" },
    ]);
    const [machining, inspection] = await rowsOf(id);
    await signInAs("maintenance_manager");
    let detail = (await getClosureReviewDetailAction(id))!;
    assert.deepEqual(detail.manualMaterials.map((m) => [m.estimatedUnitCost, m.unitCost, m.totalCost, m.priceStatus]), [
      [10, 10, 20, "job_card_price"],
      [null, null, null, "missing"],
    ]);
    assert.deepEqual([detail.materialCostTotal, detail.hasUnpricedMaterial], [20, true], "the Job Card price counts; a blank one does not");

    const noCostManager = { ...manager, permissions: manager.permissions.filter((p) => p !== "costs.view"), profile: { ...manager.profile, can_view_costs: false } } as Ctx;
    await assert.rejects(
      saveJobCardMaterialPrices(noCostManager, id, { edits: [{ kind: "manual", requiredPartId: machining.id, unitCost: 9 }], reason: null, expectedFingerprint: detail.timeFingerprint }),
      /Only the Maintenance Manager/
    );
    const movementsBefore = await prisma.offline_inventory_movements.count();
    const r = await saveJobCardMaterialPrices(manager, id, {
      edits: [
        { kind: "manual", requiredPartId: machining.id, unitCost: 9.5 },
        { kind: "manual", requiredPartId: inspection.id, unitCost: 0 },
      ],
      reason: null,
      expectedFingerprint: detail.timeFingerprint,
    });
    assert.equal(r.changed, 2);
    assert.equal(await prisma.offline_inventory_movements.count(), movementsBefore, "no stock movement is created for a manual line");
    const rows = await rowsOf(id);
    assert.deepEqual(rows.map((x) => [num(x.estimated_unit_cost), num(x.confirmed_unit_cost), x.cost_confirmed_by]), [
      [10, 9.5, manager.userId],
      [null, 0, manager.userId],
    ]);
    detail = (await getClosureReviewDetailAction(id))!;
    assert.deepEqual([detail.materialCostTotal, detail.hasUnpricedMaterial], [19, false]);
    assert.deepEqual(detail.manualMaterials.map((m) => [m.totalCost, m.priceStatus]), [
      [19, "confirmed"],
      [0, "confirmed"],
    ]);
    const bulk = (await getJobCardCostTotalsBulk([{ id, total_labor_cost: 0, total_material_cost: 0 }])).get(id)!;
    assert.deepEqual([bulk.inventoryMaterialCost, bulk.unpricedMaterialLines], [19, 0]);
  });

  it("9. Edit Job Card keeps estimated and confirmed costs of manual lines", async () => {
    const id = await createOk(dataEntry, "edit", [{ kind: "manual", description: name("Painting"), qty: "1", unit: "JOB", cost: "4.000" }]);
    const [line] = await rowsOf(id);
    await signInAs("maintenance_manager");
    await saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "manual", requiredPartId: line.id, unitCost: 4.5 }], reason: null, expectedFingerprint: await fp(id) });
    const wo = await prisma.work_orders.findUniqueOrThrow({ where: { id } });
    const fd = new FormData();
    fd.set("id", id);
    fd.set("ordered_by", wo.ordered_by);
    fd.set("date_of_order", "2026-12-24");
    fd.set("maintenance_type", wo.maintenance_type);
    fd.set("worker_type", wo.worker_type);
    fd.set("priority", wo.priority);
    fd.set("operator_complaint", wo.operator_complaint ?? "");
    fd.set("asset_id", wo.asset_id ?? "");
    fd.set("manual_req_present", "1");
    fd.set("manual_req_id_0", line.id);
    fd.set("manual_req_description_0", name("Painting (two coats)"));
    fd.set("manual_req_quantity_0", "1");
    fd.set("manual_req_unit_0", "JOB");
    fd.set("manual_req_notes_0", "");
    try {
      await maintenance.saveJobCardEditAction(null, fd);
    } catch (error) {
      if (!String((error as { digest?: string }).digest ?? "").includes("NEXT_REDIRECT")) throw error;
    }
    const [after] = await rowsOf(id);
    assert.deepEqual([after.id, after.description, num(after.estimated_unit_cost), num(after.confirmed_unit_cost)], [line.id, name("Painting (two coats)"), 4, 4.5]);
  });

  it("10. closure approval: a price save makes the old review stale; approval with the new figures closes; a closed Job Card refuses price changes", async () => {
    const id = await createOk(dataEntry, "approve", [{ kind: "manual", description: name("Outside repair"), qty: "1", unit: "JOB", cost: "7.000" }]);
    const [line] = await rowsOf(id);
    // Ready to close: one finished worker with recorded time, closure requested.
    const w = await prisma.workerProfile.create({ data: { name: `${RUN} worker`, worker_type: "Technician" }, select: { id: true } });
    workerIds.push(w.id);
    const a = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: id, worker_id: w.id, worker_role: "Technician", hourly_rate_snapshot: 2, status: "finished" } });
    const start = new Date(Date.now() - 2 * 86_400_000);
    await prisma.workOrderWorkSession.create({
      data: { work_order_id: id, worker_assignment_id: a.id, worker_id: w.id, started_at: start, stopped_at: new Date(start.getTime() + 3_600_000), status: "Completed", hourly_rate_snapshot: 2, duration_minutes: 60, calculated_amount: 2 },
    });
    await prisma.work_orders.update({ where: { id }, data: { status: "Closure Requested" } });
    await prisma.approvals.create({ data: { work_order_id: id, status: "Closure Requested", decided_by: dataEntry.userId } });
    await signInAs("maintenance_manager");

    const opened = (await getClosureReviewDetailAction(id))!;
    assert.deepEqual([opened.materialCostTotal, opened.hasUnpricedMaterial], [7, false], "the Job Card price 7.000 is used");
    const saved = await saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "manual", requiredPartId: line.id, unitCost: 7 }], reason: null, expectedFingerprint: opened.timeFingerprint });
    await assert.rejects(service.approveJobCardClosure(manager, id, undefined, { expectedTimeFingerprint: opened.timeFingerprint }), (e: Error) => e.message === service.HOURS_CHANGED_MESSAGE);
    assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status, "Closure Requested");
    const fresh = (await getClosureReviewDetailAction(id))!;
    assert.deepEqual([fresh.directLaborCostTotal, fresh.materialCostTotal, fresh.hasUnpricedMaterial, fresh.timeFingerprint], [2, 7, false, saved.fingerprint]);
    assert.equal(fresh.grandTotalJobCost, Math.round((2 + 7 + (fresh.jobCardIndirectCost ?? 0)) * 1000) / 1000);
    await service.approveJobCardClosure(manager, id, undefined, { expectedTimeFingerprint: fresh.timeFingerprint });
    assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status, "Closed");
    await assert.rejects(
      saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "manual", requiredPartId: line.id, unitCost: 8 }], reason: "late", expectedFingerprint: await fp(id) }),
      /closed/
    );
    assert.equal(num((await rowsOf(id))[0].confirmed_unit_cost), 7);
  });

  it("11. a Job Card with no materials keeps the same review fingerprint as before this change", async () => {
    const wo = await prisma.work_orders.create({ data: { ordered_by: `${RUN} empty`, created_by: creatorId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: "In Progress" } });
    workOrderIds.add(wo.id);
    const expected = createHash("sha256").update("").digest("hex").slice(0, 32);
    assert.equal(await fp(wo.id), expected);
  });

  // ── Closure approval confirms the prices (2026-12-24) ─────────────────────
  // A Job Card ready to close: one finished worker paid `labor`, closure requested.
  async function readyForClosure(id: string, labor: number) {
    const w = await prisma.workerProfile.create({ data: { name: `${RUN} worker ${workerIds.length}`, worker_type: "Technician" }, select: { id: true } });
    workerIds.push(w.id);
    const a = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: id, worker_id: w.id, worker_role: "Technician", hourly_rate_snapshot: 2, status: "finished" } });
    const start = new Date(Date.now() - 2 * 86_400_000);
    await prisma.workOrderWorkSession.create({
      data: { work_order_id: id, worker_assignment_id: a.id, worker_id: w.id, started_at: start, stopped_at: new Date(start.getTime() + 100 * 60_000), status: "Completed", hourly_rate_snapshot: 2, duration_minutes: 100, calculated_amount: labor },
    });
    await prisma.work_orders.update({ where: { id }, data: { status: "Closure Requested" } });
    await prisma.approvals.create({ data: { work_order_id: id, status: "Closure Requested", decided_by: dataEntry.userId } });
  }
  const statusOf = async (id: string) => (await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status;
  const approve = (ctx: Ctx, id: string, fingerprint: string, materialPrices?: { edits: Parameters<typeof saveJobCardMaterialPrices>[2]["edits"]; reason: string | null }) =>
    service.approveJobCardClosure(ctx, id, undefined, { expectedTimeFingerprint: fingerprint, materialPrices });

  async function exampleCard(label: string) {
    await receive(name(`Radiator ${label}`), 5, null); // no stock price, like most RECAFCO stock
    const id = await createOk(dataEntry, `example ${label}`, [
      { kind: "inventory", name: name(`Radiator ${label}`), qty: "1", cost: "3.500" },
      { kind: "manual", description: name(`Oil Filter ${label}`), qty: "1", unit: "PCS", cost: "2.500" },
    ]);
    await processJobCardMaterials(dataEntry, id); // Data Entry issues: no price typed
    await readyForClosure(id, 3.346);
    return id;
  }

  it("12. the example: Data Entry prices show as the Unit Cost (6.000 / 9.346); approval without re-entering saves them; later stock prices never change the closed card", async () => {
    const id = await exampleCard("A");
    await signInAs("maintenance_manager");
    const detail = (await getClosureReviewDetailAction(id))!;
    const radiator = detail.materials.find((m) => m.description === name("Radiator A"))!;
    assert.deepEqual([radiator.requiredQty, radiator.issuedQty, radiator.remainingQty, radiator.issues[0].unitCost, radiator.issues[0].priceStatus], [1, 1, 0, 3.5, "job_card_price"]);
    assert.deepEqual(detail.manualMaterials.map((m) => [m.unitCost, m.totalCost]), [[2.5, 2.5]]);
    assert.deepEqual([detail.directLaborCostTotal, detail.materialCostTotal, detail.jobCardIndirectCost, detail.grandTotalJobCost, detail.hasUnpricedMaterial], [3.346, 6, 0, 9.346, false]);

    await approve(manager, id, detail.timeFingerprint);
    assert.equal(await statusOf(id), "Closed");
    const [issue] = await issuesOf(id);
    assert.deepEqual([num(issue.unit_cost), num(issue.total_cost), issue.unit_cost_source, num(issue.quantity)], [3.5, 3.5, "manual", 1], "saved on the issue");
    const manualRow = (await rowsOf(id)).find((r) => r.entry_type === "manual")!;
    assert.deepEqual([num(manualRow.confirmed_unit_cost), manualRow.cost_confirmed_by], [2.5, manager.userId]);
    const history = await prisma.job_card_material_cost_changes.findMany({ where: { work_order_id: id }, orderBy: { change_kind: "asc" } });
    assert.deepEqual(history.map((h) => [h.change_kind, num(h.previous_unit_cost), num(h.new_unit_cost), h.reason]), [
      ["issue", null, 3.5, "Price confirmed at closure approval"],
      ["manual", null, 2.5, "Price confirmed at closure approval"],
    ]);
    const bulk = async () => (await getJobCardCostTotalsBulk([{ id, total_labor_cost: 0, total_material_cost: 0 }])).get(id)!;
    assert.deepEqual([(await bulk()).inventoryMaterialCost, (await bulk()).totalCost, (await bulk()).unpricedMaterialLines], [6, 9.346, 0], "reports agree");
    await receive(name("Radiator A"), 1, 99); // a later receipt at a very different price
    assert.deepEqual([(await bulk()).inventoryMaterialCost, (await bulk()).totalCost], [6, 9.346], "the closed Job Card keeps its prices");
  });

  it("13. the example with the radiator corrected to 4.500 at approval: 7.000 / 10.346, no reason needed (no saved price replaced)", async () => {
    const id = await exampleCard("B");
    await signInAs("maintenance_manager");
    const detail = (await getClosureReviewDetailAction(id))!;
    const [issue] = await issuesOf(id);
    await approve(manager, id, detail.timeFingerprint, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 4.5 }], reason: null });
    const summary = (await getJobCardCostSummary(manager, id, await getMaterialFulfillmentForWorkOrder(prisma, id)))!;
    assert.deepEqual([summary.materialCostTotal, summary.grandTotalJobCost], [7, 10.346]);
    assert.equal(num((await issuesOf(id))[0].unit_cost), 4.5);
  });

  it("14. price order: Job Card price over an automatic stock price; a stock price stays when there is no Job Card price; an explicitly typed issue price wins", async () => {
    await receive(name("Gasket"), 10, 2);
    await receive(name("Seal"), 10, 1.5);
    const id = await createOk(manager, "order", [
      { kind: "inventory", name: name("Gasket"), qty: "2", cost: "5.000" },
      { kind: "inventory", name: name("Seal"), qty: "1" },
    ]);
    await processJobCardMaterials(dataEntry, id);
    const byName = async () => new Map((await issuesOf(id)).map((m) => [m.manual_material_name, m]));
    const before = await byName();
    assert.deepEqual([num(before.get(name("Gasket"))!.unit_cost), before.get(name("Gasket"))!.unit_cost_source], [2, "automatic"], "issue saved the stock price automatically");
    await readyForClosure(id, 1);
    await signInAs("maintenance_manager");
    const detail = (await getClosureReviewDetailAction(id))!;
    const gasket = detail.materials.find((m) => m.description === name("Gasket"))!;
    const seal = detail.materials.find((m) => m.description === name("Seal"))!;
    assert.deepEqual([gasket.issues[0].unitCost, gasket.issues[0].priceStatus, gasket.totalCost], [5, "job_card_price", 10]);
    assert.deepEqual([seal.issues[0].unitCost, seal.issues[0].priceStatus], [1.5, "stock_price"]);
    await approve(manager, id, detail.timeFingerprint);
    const after = await byName();
    assert.deepEqual([num(after.get(name("Gasket"))!.unit_cost), after.get(name("Gasket"))!.unit_cost_source], [5, "manual"]);
    assert.deepEqual([num(after.get(name("Seal"))!.unit_cost), after.get(name("Seal"))!.unit_cost_source, after.get(name("Seal"))!.updated_at.getTime()], [1.5, "automatic", before.get(name("Seal"))!.updated_at.getTime()], "already saved at the shown price: untouched");
    const h = await prisma.job_card_material_cost_changes.findMany({ where: { work_order_id: id } });
    assert.deepEqual(h.map((x) => [num(x.previous_unit_cost), x.previous_source, num(x.new_unit_cost)]), [[2, "automatic", 5]]);
    // Explicit issue price beats the Job Card price.
    assert.equal((await import("@/lib/work-orders/material-cost-rules")).resolveIssuePrice({ storedUnitCost: 3, storedSource: "manual", jobCardPrice: 5, lastStockPrice: 2 }).unitCost, 3);
  });

  it("15. replacing a saved issue price at approval needs a reason; refused approval changes nothing", async () => {
    await receive(name("Pin"), 10, null);
    const id = await createOk(dataEntry, "reason-approve", [{ kind: "inventory", name: name("Pin"), qty: "1", cost: "2.000" }]);
    await signInAs("maintenance_manager");
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(name("Pin"), 1, id, "3.000")), { ok: true });
    await readyForClosure(id, 1);
    const detail = (await getClosureReviewDetailAction(id))!;
    const pin = detail.materials.find((m) => m.description === name("Pin"))!;
    assert.deepEqual([pin.issues[0].unitCost, pin.issues[0].priceStatus], [3, "entered"], "the typed issue price wins over the Job Card price");
    const [issue] = await issuesOf(id);
    await assert.rejects(approve(manager, id, detail.timeFingerprint, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 3.5 }], reason: null }), (e: Error) => e.message === rules.PRICE_REASON_REQUIRED_MESSAGE);
    assert.deepEqual([await statusOf(id), num((await issuesOf(id))[0].unit_cost)], ["Closure Requested", 3], "nothing changed");
    await approve(manager, id, detail.timeFingerprint, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 3.5 }], reason: "Invoice INV-77" });
    assert.deepEqual([await statusOf(id), num((await issuesOf(id))[0].unit_cost)], ["Closed", 3.5]);
  });

  it("16. a line issued at different prices keeps each price: only the issue without a saved price takes the Job Card price", async () => {
    await receive(name("Clamp"), 10, null);
    const id = await createOk(dataEntry, "mixed-approve", [{ kind: "inventory", name: name("Clamp"), qty: "3", cost: "2.000" }]);
    await signInAs("maintenance_manager");
    assert.deepEqual(await issueOfflineMaterialAction(null, issueForm(name("Clamp"), 1, id, "3.000")), { ok: true });
    await processJobCardMaterials(dataEntry, id); // the remaining 2, no price
    await readyForClosure(id, 1);
    const detail = (await getClosureReviewDetailAction(id))!;
    const clamp = detail.materials.find((m) => m.description === name("Clamp"))!;
    assert.deepEqual(clamp.issues.map((i) => [i.quantity, i.unitCost, i.priceStatus]), [[1, 3, "entered"], [2, 2, "job_card_price"]]);
    assert.equal(clamp.totalCost, 7);
    await approve(manager, id, detail.timeFingerprint);
    assert.deepEqual((await issuesOf(id)).map((m) => [num(m.quantity), num(m.unit_cost)]), [[1, 3], [2, 2]]);
  });

  it("17. permissions: Store Keeper cannot change prices; a Manager without cost permission cannot send prices; Data Entry cannot approve", async () => {
    const id = await exampleCard("C");
    const store = await signInAs("store_keeper");
    const [issue] = await issuesOf(id);
    await assert.rejects(saveJobCardMaterialPrices(store, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 1 }], reason: null, expectedFingerprint: await fp(id) }), /Only the Maintenance Manager/);
    await signInAs("maintenance_manager");
    const noCost = { ...manager, permissions: manager.permissions.filter((x) => x !== "costs.view"), profile: { ...manager.profile, can_view_costs: false } } as Ctx;
    await assert.rejects(approve(noCost, id, await fp(id), { edits: [{ kind: "issue", movementId: issue.id, unitCost: 1 }], reason: null }), /Only the Maintenance Manager/);
    await assert.rejects(approve(dataEntry, id, await fp(id)));
    assert.deepEqual([await statusOf(id), num((await issuesOf(id))[0].unit_cost)], ["Closure Requested", null], "nothing saved");
  });

  // ── Closed Job Card historical prices (closure-time stock price) ──────────
  // Every surface: shared bulk totals (Cost / Finance Reports, Excel exports,
  // Job Cards list, asset history), the Job Card page / A4 print summary,
  // Closure Review and the Cost Report row.
  async function surfaces(id: string) {
    const bulk = (await getJobCardCostTotalsBulk([{ id, total_labor_cost: 0, total_material_cost: 0 }])).get(id)!;
    const summary = (await getJobCardCostSummary(manager, id, await getMaterialFulfillmentForWorkOrder(prisma, id)))!;
    await signInAs("maintenance_manager");
    const review = (await getClosureReviewDetailAction(id))!;
    const report = (await getCostReport(parseReportFilters({}))).rows.find((r) => r.id === id);
    return {
      totals: [bulk.totalCost, summary.grandTotalJobCost, review.grandTotalJobCost, Number(report?.total_cost)],
      material: [bulk.inventoryMaterialCost, summary.materialCostTotal, review.materialCostTotal],
      unpricedLines: bulk.unpricedMaterialLines,
    };
  }
  const stock = async (n: string) => {
    const b = (await getOfflineInventoryBalance()).balanceItems.find((x) => x.key === keyOf(n));
    return [b?.balance ?? null, b?.last_unit_cost ?? null];
  };

  it("18. S3: closed with a material that had no price at closure stays 1.000 (unknown price) after a later priced receipt", async () => {
    await receive(name("Bushing S3"), 10, null);
    const id = await createOk(dataEntry, "S3", [{ kind: "inventory", name: name("Bushing S3"), qty: "2" }]);
    await processJobCardMaterials(dataEntry, id); // issue saved with no price
    await readyForClosure(id, 1);
    await signInAs("maintenance_manager");
    await approve(manager, id, await fp(id));
    assert.equal(await statusOf(id), "Closed");
    const before = await surfaces(id);
    assert.deepEqual(before.totals, [1, 1, 1, 1], "1.000 on every surface");
    assert.equal(before.unpricedLines, 1, "the missing price stays unknown");
    await receive(name("Bushing S3"), 5, 7.5); // recorded AFTER closure (dated yesterday — before it)
    const after = await surfaces(id);
    assert.deepEqual(after, before, "was 1.000 → 16.000 before the fix");
    assert.equal(num((await issuesOf(id))[0].unit_cost), null, "no price invented on the issue");
    assert.deepEqual(await stock(name("Bushing S3")), [13, 7.5], "stock and the inventory price are untouched");
  });

  it("19. S4: closed by a Manager WITHOUT cost permission stays 9.000 after a later receipt at another price", async () => {
    await receive(name("Filter S4"), 10, null);
    const id = await createOk(dataEntry, "S4", [
      { kind: "inventory", name: name("Filter S4"), qty: "2" },
      { kind: "manual", description: name("Hose crimping S4"), qty: "1", unit: "JOB", cost: "4.000" },
    ]);
    await processJobCardMaterials(dataEntry, id); // issue saved with no price (no stock price yet)
    await receive(name("Filter S4"), 10, 2); // stock price 2.000 known BEFORE closure
    await readyForClosure(id, 1);
    await signInAs("maintenance_manager");
    const noCost = { ...manager, permissions: manager.permissions.filter((x) => x !== "costs.view"), profile: { ...manager.profile, can_view_costs: false } } as Ctx;
    await approve(noCost, id, await fp(id)); // closure allowed; it confirms no prices (decision 4)
    assert.equal(await statusOf(id), "Closed");
    assert.equal(num((await issuesOf(id))[0].unit_cost), null, "the no-cost closer saved no issue price");
    const before = await surfaces(id);
    assert.deepEqual(before.totals, [9, 9, 9, 9], "1 + 2 × 2.000 + 4.000 on every surface");
    await receive(name("Filter S4"), 5, 9);
    const after = await surfaces(id);
    assert.deepEqual(after, before, "was 9.000 → 23.000 before the fix");
    assert.deepEqual(await stock(name("Filter S4")), [23, 9], "stock and the inventory price are untouched");
  });

  it("20. an OPEN Job Card still follows the latest stock price; a closed one with no closure record keeps its stock fallback unknown", async () => {
    await receive(name("Pad open"), 10, null);
    const id = await createOk(dataEntry, "open", [{ kind: "inventory", name: name("Pad open"), qty: "1" }]);
    await processJobCardMaterials(dataEntry, id); // issue saved with no price
    assert.equal(num((await issuesOf(id))[0].unit_cost), null);
    const bulk = async () => (await getJobCardCostTotalsBulk([{ id, total_labor_cost: 0, total_material_cost: 0 }])).get(id)!;
    await receive(name("Pad open"), 5, 2);
    assert.equal((await bulk()).inventoryMaterialCost, 2);
    await receive(name("Pad open"), 5, 3);
    assert.equal((await bulk()).inventoryMaterialCost, 3, "open card: latest stock price, as before");
    // Closed without any closure approval record: no reliable closure time.
    await prisma.work_orders.update({ where: { id }, data: { status: "Closed" } });
    const closed = await bulk();
    assert.deepEqual([closed.inventoryMaterialCost, closed.unpricedMaterialLines], [0, 1], "unknown, never the current price");
  });

});
