// Correct Unit Cost / Add Missing Cost (Inventory Control > Material Details).
// REAL, DISPOSABLE PostgreSQL database only (DATABASE_URL must end in "_test").
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { register } from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";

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
const costs = await import("@/lib/backend/store/unit-cost-corrections");
const materialActions = await import("@/app/actions/material-master");
const { setMaterialPriceRight, getMaterialPriceSettings } = await import("@/lib/backend/material-prices/permissions");
const { setDefaultJobCardPrice } = await import("@/lib/backend/material-prices/default-prices");
const creation = await import("@/lib/backend/work-orders/job-card-creation");
const { processJobCardMaterials } = await import("@/lib/backend/work-orders/material-processing");
const { saveJobCardMaterialPrices } = await import("@/lib/backend/work-orders/material-cost-review");
const { getClosureReviewDetailAction } = await import("@/app/actions/closure-requests");
const { getMaterialRecentMovementsAction } = await import("@/app/actions/offline-inventory");
const { getJobCardCostSummary, getJobCardCostTotalsBulk } = await import("@/lib/work-orders/job-card-cost-summary");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const { buildBalanceKey, getInventorySpendingSummary, getOfflineInventoryBalance } = await import("@/lib/store/offline-inventory-data");
const { buildFmpLiveDashboard } = await import("@/lib/integrations/fmp/executive-summary");
const service = await import("@/lib/backend/work-orders/service");
const { getCostReport, getWorkOrderReport, parseReportFilters } = await import("@/lib/reports/data");
const exportsRoute = await import("@/app/api/exports/[kind]/route");
const { PRICE_PERMISSION_CHANGED_MESSAGE } = await import("@/lib/permissions/material-prices");
const { COST_CHANGED_MESSAGE } = await import("@/lib/store/unit-cost-correction");
const ExcelJS = (await import("exceljs")).default;

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `UCC-${Date.now()}`;
const DE = "maintenance_data_entry";
const MM = "maintenance_manager";
const startedAt = new Date();
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
const workerIds: string[] = [];
const requestIds: string[] = [];
let assetId = "";
let admin: Ctx;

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
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const yesterday = () => new Date(Date.now() - 86_400_000);
const LAST_MONTH = (() => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 15));
})();
const monthOf = (d: Date) => d.toISOString().slice(0, 7);

async function receive(n: string, qty: number, unitCost: number | null, extra: { date?: Date; type?: string } = {}) {
  return prisma.offline_inventory_movements.create({
    data: {
      movement_type: extra.type ?? "RECEIVED", movement_date: extra.date ?? yesterday(), manual_material_name: n, quantity: qty, unit: "PCS",
      unit_cost: unitCost, total_cost: unitCost !== null ? qty * unitCost : null, created_by: admin.userId,
    },
  });
}

async function jobCard(label: string, lines: Array<{ name: string; qty: number; cost?: string }>, opts: { issue?: boolean } = {}) {
  // Data Entry cannot replace a cost recorded in Inventory; the Manager can.
  const de = await signInAs(lines.some((l) => l.cost) ? MM : DE);
  const fd = new FormData();
  for (const [k, v] of Object.entries({
    intent: "submit_for_approval", asset_id: assetId, ordered_by: `${RUN} ${label}`, date_of_order: "2026-12-24", maintenance_type: "Repair",
    worker_type: "Mechanical", priority: "Normal", operator_complaint: "Unit cost test", req_parts_inventory_first: "1",
  })) fd.set(k, v);
  lines.forEach((l, i) => {
    fd.set(`req_part_entry_type_${i}`, "inventory");
    fd.set(`req_part_description_${i}`, l.name);
    fd.set(`req_part_material_key_${i}`, keyOf(l.name));
    fd.set(`req_part_quantity_${i}`, String(l.qty));
    fd.set(`req_part_entered_unit_${i}`, "PCS");
    fd.set(`req_part_uom_${i}`, "PCS");
    if (l.cost !== undefined) fd.set(`req_part_unit_cost_${i}`, l.cost);
  });
  const r = await creation.createJobCardFromForm(de, fd, { submissionId: randomUUID(), correlationId: randomUUID(), route: "test" });
  assert.ok(r.ok, `Job Card should be created: ${!r.ok ? r.message : ""}`);
  workOrderIds.push(r.jobCard.id);
  if (opts.issue !== false) await processJobCardMaterials(de, r.jobCard.id);
  return r.jobCard.id;
}
async function requestClosure(id: string) {
  const w = await prisma.workerProfile.create({ data: { name: `${RUN} worker ${workerIds.length}`, worker_type: "Technician" }, select: { id: true } });
  workerIds.push(w.id);
  const a = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: id, worker_id: w.id, worker_role: "Technician", hourly_rate_snapshot: 1, status: "finished" } });
  const start = new Date(Date.now() - 2 * 86_400_000);
  await prisma.workOrderWorkSession.create({
    data: { work_order_id: id, worker_assignment_id: a.id, worker_id: w.id, started_at: start, stopped_at: new Date(start.getTime() + 3_600_000), status: "Completed", hourly_rate_snapshot: 1, duration_minutes: 60, calculated_amount: 1 },
  });
  await prisma.work_orders.update({ where: { id }, data: { status: "Closure Requested" } });
  await prisma.approvals.create({ data: { work_order_id: id, status: "Closure Requested", decided_by: admin.userId } });
}
const withoutCosts = (c: Ctx) => ({ ...c, permissions: c.permissions.filter((x) => x !== "costs.view"), profile: { ...c.profile, can_view_costs: false } }) as Ctx;
async function close(id: string, opts: { costs?: boolean } = {}) {
  const manager = await signInAs(MM);
  const { timeFingerprint } = (await getClosureReviewDetailAction(id))!;
  // A Manager without cost access saves no prices: the card then depends on the stock price at closure.
  await service.approveJobCardClosure(opts.costs === false ? withoutCosts(manager) : manager, id, undefined, { expectedTimeFingerprint: timeFingerprint });
  assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status, "Closed");
}

const issuesOf = (id: string) => prisma.offline_inventory_movements.findMany({ where: { related_work_order_id: id, movement_type: "ISSUED" }, orderBy: { created_at: "asc" } });
const history = (n: string) => prisma.inventory_unit_cost_corrections.findMany({ where: { material_name: n }, orderBy: { corrected_at: "asc" } });

async function exported(kind: string, id: string) {
  const number = (await prisma.work_orders.findUniqueOrThrow({ where: { id } })).work_order_number;
  const response = await exportsRoute.GET(new Request(`http://localhost/api/exports/${kind}`), { params: Promise.resolve({ kind }) });
  assert.equal(response.status, 200);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load((await response.arrayBuffer()) as never);
  const rows: string[] = [];
  book.worksheets[0].eachRow((row) => rows.push(JSON.stringify(row.values)));
  const row = rows.find((r) => r.includes(String(number)));
  assert.ok(row, `${kind} export has the Job Card`);
  return row;
}
// Every place a Job Card's cost is shown: Job Card page and A4 print (cost
// summary), Closure Review, Finance Report / Job Cards list / asset history
// print (bulk totals), Cost Report, Job Card report, and both Excel exports.
async function surfaces(id: string) {
  await signInAs("super_admin");
  const bulk = (await getJobCardCostTotalsBulk([{ id, total_labor_cost: 0, total_material_cost: 0 }])).get(id)!;
  const summary = (await getJobCardCostSummary(admin, id, await getMaterialFulfillmentForWorkOrder(prisma, id)))!;
  const review = (await getClosureReviewDetailAction(id))!;
  const filters = parseReportFilters({});
  const report = (await getCostReport(filters)).rows.find((r) => r.id === id);
  const jobReport = (await getWorkOrderReport(filters)).rows.find((r) => r.id === id);
  return {
    totals: [bulk.totalCost, summary.grandTotalJobCost, review.grandTotalJobCost, Number(report?.total_cost), Number(jobReport?.total_cost)],
    unknown: [bulk.unpricedMaterialLines, summary.hasUnpricedMaterial, review.hasUnpricedMaterial],
    printed: JSON.stringify([...summary.materialLineById.values()]),
    flags: review.materials.flatMap((m) => m.issues.map((i) => i.correctedUnitCost)),
    exports: [await exported("costs", id), await exported("work-orders", id)],
  };
}
async function inventoryFigures(n: string) {
  const { balanceItems } = await getOfflineInventoryBalance();
  const b = balanceItems.find((x) => x.key === keyOf(n))!;
  const spending = await getInventorySpendingSummary(balanceItems);
  const fmp = (await buildFmpLiveDashboard(prisma, { baseUrl: "http://localhost", cacheTtlSeconds: 10, userEmail: null, includeCosts: true, loadInventoryBalance: getOfflineInventoryBalance })).inventory!;
  return {
    balance: b.balance, last: b.last_unit_cost, value: b.stock_value, received: b.received_value, issued: b.issued_value,
    monthReceived: spending.receivedValueThisMonth, monthIssued: spending.issuedValueThisMonth,
    fmpReceived: fmp.receivedThisMonthKwd!, fmpIssued: fmp.issuedThisMonthKwd!, fmpValue: fmp.currentStockValueKwd!,
  };
}
const diff = (a: number, b: number) => Math.round((b - a) * 1000) / 1000;

const preview = (ctx: Ctx, n: string, recordId: string, unitCost: string) => costs.previewUnitCostCorrection(ctx, { key: keyOf(n), recordId, unitCost });
async function correct(ctx: Ctx, n: string, recordId: string, unitCost: string) {
  const p = await preview(ctx, n, recordId, unitCost);
  const r = await costs.confirmUnitCostCorrection(ctx, { key: keyOf(n), recordId, unitCost, token: p.token, submissionId: randomUUID() });
  assert.deepEqual(r, { status: "saved", unitCost: Number(unitCost) });
  return p;
}
const isForbidden = (e: Error) => e.message === PRICE_PERMISSION_CHANGED_MESSAGE;

describe("Correct Unit Cost / Add Missing Cost (disposable DB)", () => {
  const right = async (role: string, enabled: boolean) => setMaterialPriceRight(admin, { role, right: "inventory_cost", enabled });

  before(async () => {
    admin = await signInAs("super_admin");
    assetId = (await prisma.assets.findFirstOrThrow({ where: { deleted_at: null }, select: { id: true } })).id;
  });
  beforeEach(async () => {
    // The starting switches.
    await right(MM, true);
    await right(DE, true);
    await signInAs("super_admin");
  });
  after(async () => {
    g.__TEST_SESSION_TOKEN = undefined;
    const w = { work_order_id: { in: workOrderIds } };
    const mine = { manual_material_name: { startsWith: RUN } };
    // Append-only by trigger: only TRUNCATE clears it, in this disposable database.
    await prisma.$executeRawUnsafe("TRUNCATE public.inventory_unit_cost_corrections");
    await prisma.inventory_default_price_changes.deleteMany({ where: { material_name: { startsWith: RUN } } });
    await prisma.job_card_material_cost_changes.deleteMany({ where: w });
    await prisma.general_inventory_request_items.deleteMany({ where: { request_id: { in: requestIds } } });
    await prisma.general_inventory_requests.deleteMany({ where: { id: { in: requestIds } } });
    const requests = await prisma.parts_requests.findMany({ where: w, select: { id: true } });
    await prisma.offline_inventory_movements.deleteMany({ where: mine });
    await prisma.inventory_material_settings.deleteMany({ where: mine });
    await prisma.parts_request_items.deleteMany({ where: { parts_request_id: { in: requests.map((r) => r.id) } } });
    await prisma.parts_requests.deleteMany({ where: w });
    await prisma.approvals.deleteMany({ where: w });
    await prisma.jobCardRequirementConfirmation.deleteMany({ where: w });
    await prisma.workOrderWorkSession.deleteMany({ where: w });
    await prisma.workOrderWorkerAssignment.deleteMany({ where: w });
    await prisma.workOrderRequiredPart.deleteMany({ where: w });
    await prisma.notifications.deleteMany({ where: { entity_id: { in: workOrderIds } } }).catch(() => {});
    await prisma.workflowInstance.deleteMany({ where: { entity_id: { in: workOrderIds } } }).catch(() => {});
    await prisma.audit_logs.deleteMany({ where: { action: { in: ["settings.material_price_permission.update", "offline_inventory.unit_cost_corrected", "report.export"] }, created_at: { gte: startedAt } } }).catch(() => {});
    await prisma.work_orders.deleteMany({ where: { id: { in: workOrderIds } } }).catch((e) => console.warn("work order cleanup:", e.message));
    await prisma.workerProfile.deleteMany({ where: { id: { in: workerIds } } });
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("1. switches: both roles start on and are switched separately; Super Admin always; other roles never", async () => {
    const { settings } = await getMaterialPriceSettings(admin);
    assert.deepEqual([settings[MM].inventory_cost, settings[DE].inventory_cost], [true, true]);
    await right(DE, false);
    const apart = (await getMaterialPriceSettings(admin)).settings;
    assert.deepEqual([apart[MM].inventory_cost, apart[DE].inventory_cost], [true, false], "Data Entry off leaves the Manager on");
    const n = name("Switch");
    const r = await receive(n, 10, 1);
    const manager = await signInAs(MM);
    assert.equal((await costs.getUnitCostReview(manager, keyOf(n))).lastUnitCost, 1);
    const de = await signInAs(DE);
    for (const call of [() => costs.getUnitCostReview(de, keyOf(n)), () => preview(de, n, r.id, "2")]) await assert.rejects(call, isForbidden);
    assert.deepEqual(await materialActions.previewUnitCostCorrectionAction({ key: keyOf(n), recordId: r.id, unitCost: "2" }).then((x) => [x.ok, !x.ok && x.error]), [false, PRICE_PERMISSION_CHANGED_MESSAGE]);
    for (const slug of ["store_keeper", "purchase_manager", "finance_manager", "ceo"]) {
      const other = { ...manager, role: { ...manager.role!, slug }, permissions: [...manager.permissions] } as Ctx;
      await assert.rejects(preview(other, n, r.id, "2"), /do not have permission/, slug);
    }
    await right(DE, true);
    await right(MM, false);
    assert.equal((await costs.getUnitCostReview(await signInAs(DE), keyOf(n))).lastUnitCost, 1, "the Manager off leaves Data Entry on");
    await right(DE, false); // both off: Super Admin can still correct
    await assert.rejects(preview(await signInAs(MM), n, r.id, "2"), isForbidden);
    await correct(admin, n, r.id, "2");
  });

  it("2. a correction changes only the record's cost: last cost, stock value and Received Value follow; quantities, issues, Issued Value, defaults, Job Card prices and requests stay", async () => {
    const n = name("Filter");
    const rec = await receive(n, 10, 1);
    await setDefaultJobCardPrice(admin, { key: keyOf(n), price: "4.000", expected: null });
    const request = await prisma.general_inventory_requests.create({
      data: { request_number: `${RUN}-R1`, purpose: n, requested_by_id: admin.userId, requested_by_name: "test", items: { create: [{ material_name: n, quantity_requested: 10, unit: "PCS", unit_price: 1 }] } },
      select: { id: true },
    });
    requestIds.push(request.id);
    const automatic = await jobCard("auto", [{ name: n, qty: 2, cost: "" }]);
    const typed = await jobCard("typed", [{ name: n, qty: 1, cost: "5.000" }]);
    const others = async () =>
      JSON.stringify([
        await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: n, id: { not: rec.id } }, orderBy: { id: "asc" } }),
        await prisma.inventory_material_settings.findMany({ where: { manual_material_name: n } }),
        await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: { in: [automatic, typed] } }, orderBy: { id: "asc" } }),
        await prisma.general_inventory_request_items.findMany({ where: { request_id: request.id } }),
        await prisma.opening_stock_import_rows.count(),
        await prisma.offline_inventory_movements.count({ where: { manual_material_name: n } }),
      ]);
    const [was, untouched, cards] = [await inventoryFigures(n), await others(), [await surfaces(automatic), await surfaces(typed)]];
    assert.deepEqual([num((await issuesOf(automatic))[0].unit_cost), (await issuesOf(automatic))[0].unit_cost_source], [1, "automatic"]);

    const manager = await signInAs(MM);
    const p = await correct(manager, n, rec.id, "16");
    const now = await inventoryFigures(n);
    assert.deepEqual([p.unitCost, p.recordTotal, p.lastUnitCost], [{ before: 1, after: 16 }, { before: 10, after: 160 }, { before: 1, after: 16 }]);
    assert.deepEqual([p.stockValue.before, p.stockValue.after, now.last, now.balance], [was.value, now.value, 16, was.balance], "the preview matched the result");
    assert.deepEqual([now.received, p.received], [160, { month: monthOf(rec.movement_date), before: 10, after: 160 }]);
    assert.deepEqual([now.issued, now.monthIssued, now.fmpIssued], [was.issued, was.monthIssued, was.fmpIssued], "Issued Value is not rewritten");
    assert.equal(await others(), untouched, "nothing else was written");
    assert.deepEqual(p.changingJobs, [], "saved prices do not change");
    assert.deepEqual(p.unchangedJobs.map((j) => [j.id, j.reason, j.unitCost]).sort(), [[automatic, "saved_automatically", 1], [typed, "job_card_price", 5]].sort());
    const after = [await surfaces(automatic), await surfaces(typed)];
    assert.deepEqual(after.map((s) => [s.totals, s.exports]), cards.map((s) => [s.totals, s.exports]));

    const [h] = await history(n);
    assert.deepEqual([num(h.previous_unit_cost), num(h.previous_total_cost), num(h.new_unit_cost), num(h.new_total_cost), num(h.quantity), h.reason, h.corrected_by, h.movement_id], [1, 10, 16, 160, 10, null, manager.userId, rec.id]);
    assert.ok(Math.abs(Date.now() - h.corrected_at.getTime()) < 600_000);
    const [log, ...more] = await prisma.audit_logs.findMany({ where: { entity_id: rec.id, action: "offline_inventory.unit_cost_corrected" } });
    assert.deepEqual([more.length, log.actor_id, log.metadata], [0, manager.userId, { correctionId: h.id, materialKey: keyOf(n), previousUnitCost: 1, newUnitCost: 16 }]);
    const shown = (await getMaterialRecentMovementsAction(keyOf(n))).find((m) => m.id === rec.id)!;
    assert.deepEqual([shown.unit_cost, shown.original_unit_cost], [16, { value: 1 }], "Movement History keeps the original cost");
  });

  it("3. Add Missing Cost: blank becomes a cost, 0 is free of charge; material never received has nothing to correct; other records are refused", async () => {
    const n = name("Missing");
    const older = await receive(n, 5, 3, { date: new Date(Date.now() - 5 * 86_400_000) });
    const rec = await receive(n, 4, null);
    const r = await costs.getUnitCostReview(admin, keyOf(n));
    assert.deepEqual(r.records.map((x) => [x.id, x.unitCost, x.isSource]), [[rec.id, null, false], [older.id, 3, true]]);
    assert.deepEqual((await preview(admin, n, rec.id, "7")).lastUnitCost, { before: 3, after: 7 });
    await correct(admin, n, rec.id, "0");
    assert.deepEqual([(await inventoryFigures(n)).last, num((await history(n))[0].previous_unit_cost)], [0, null]);

    const never = name("Registered only");
    const reg = await receive(never, 0, null, { type: "OPENING_STOCK" });
    assert.deepEqual((await costs.getUnitCostReview(admin, keyOf(never))).records, []);
    await assert.rejects(preview(admin, never, reg.id, "5"), /not found/);
    const card = await jobCard("other records", [{ name: n, qty: 1 }]);
    await assert.rejects(preview(admin, n, (await issuesOf(card))[0].id, "5"), /not found/, "an issue is never corrected here");
    await assert.rejects(preview(admin, never, rec.id, "5"), /not found/, "another material's record");
    for (const bad of ["", "-1", "abc", "1e3"]) await assert.rejects(preview(admin, n, rec.id, bad), Error, bad);
    await assert.rejects(preview(admin, n, rec.id, "0"), /already the recorded/);
    assert.equal(num((await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: rec.id } })).unit_cost), 0);
  });

  it("4. original month: the current month changes Received Value and FMP; an earlier month changes neither feed; opening stock is never Received Value", async () => {
    const thisMonth = new Date();
    for (const c of [
      { label: "This month", date: thisMonth, type: "RECEIVED", month: monthOf(thisMonth), feed: 40 },
      { label: "Last month", date: LAST_MONTH, type: "RECEIVED", month: monthOf(LAST_MONTH), feed: 0 },
      { label: "Opening", date: LAST_MONTH, type: "OPENING_STOCK", month: null, feed: 0 },
    ]) {
      const n = name(c.label);
      const rec = await receive(n, 10, 2, { date: c.date, type: c.type });
      const was = await inventoryFigures(n);
      const p = await correct(admin, n, rec.id, "6");
      const now = await inventoryFigures(n);
      assert.deepEqual(p.received, c.month === null ? null : { month: c.month, before: 20, after: 60 }, c.label);
      assert.deepEqual(p.fmp, { month: monthOf(new Date()), receivedChange: c.feed, stockValueChange: 40 }, c.label);
      assert.deepEqual([diff(was.monthReceived, now.monthReceived), diff(was.fmpReceived, now.fmpReceived), diff(was.fmpValue, now.fmpValue)], [c.feed, c.feed, 40], `${c.label}: what really changed`);
      assert.equal((await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: rec.id } })).movement_date.toISOString().slice(0, 7), monthOf(c.date), "the date stays");
    }
  });

  it("5. closed Job Cards keep the same figures everywhere across repeated corrections; unknown stays unknown; the open one follows", async () => {
    // Issued before any cost was known, so the price comes from the stock cost.
    const wrong = name("Closed wrong cost");
    const missing = name("Closed missing cost");
    const saved = name("Closed saved price");
    const a = await receive(wrong, 50, null);
    const b = await receive(missing, 50, null);
    const s = await receive(saved, 50, 1);
    const closedWrong = await jobCard("closed wrong", [{ name: wrong, qty: 2 }]);
    const openWrong = await jobCard("open wrong", [{ name: wrong, qty: 3 }]);
    const closedMissing = await jobCard("closed missing", [{ name: missing, qty: 2 }]);
    const openMissing = await jobCard("open missing", [{ name: missing, qty: 3 }]);
    const closedSaved = await jobCard("closed saved", [{ name: saved, qty: 2 }]);
    await correct(admin, wrong, a.id, "1"); // the (wrong) cost known at closure
    for (const id of [closedWrong, closedMissing]) {
      await requestClosure(id);
      await close(id, { costs: false });
      assert.equal(num((await issuesOf(id))[0].unit_cost), null, "no price was saved on the issue");
    }
    await requestClosure(closedSaved);
    await close(closedSaved);

    const closed = [closedWrong, closedMissing, closedSaved];
    const figures = [await surfaces(closedWrong), await surfaces(closedMissing), await surfaces(closedSaved)];
    assert.deepEqual(figures.map((x) => x.totals), [[3, 3, 3, 3, 3], [1, 1, 1, 1, 1], [3, 3, 3, 3, 3]], "1.000 labour + material");
    assert.deepEqual(figures.map((x) => x.unknown), [[0, false, false], [1, true, true], [0, false, false]]);
    assert.deepEqual([(await surfaces(openWrong)).totals[0], (await surfaces(openMissing)).unknown], [3, [1, true, true]]);

    for (const cost of ["16", "12.5", "20"]) {
      const p = await correct(admin, wrong, a.id, cost);
      assert.deepEqual(p.changingJobs.map((j) => [j.id, j.after]), [[openWrong, 3 * Number(cost)]], "only the open Job Card is listed");
      await correct(admin, missing, b.id, cost);
      await correct(admin, saved, s.id, cost);
      for (const [i, id] of closed.entries()) assert.deepEqual(await surfaces(id), figures[i], `closed card ${i} after ${cost}`);
      assert.deepEqual([(await surfaces(openWrong)).totals[0], (await surfaces(openMissing)).totals[0]], [3 * Number(cost), 3 * Number(cost)], "open cards follow");
    }
    // A later receipt on top of the corrections still changes no closed card.
    await receive(wrong, 1, 99);
    assert.deepEqual(await surfaces(closedWrong), figures[0]);
    assert.deepEqual((await history(wrong)).map((h) => [num(h.previous_unit_cost), num(h.new_unit_cost)]), [[null, 1], [1, 16], [16, 12.5], [12.5, 20]]);
  });

  it("6. preview: open Job Cards that will change are separate from those keeping a saved price", async () => {
    const n = name("Preview");
    const rec = await receive(n, 50, null);
    const changes = await jobCard("changes", [{ name: n, qty: 3 }]);
    const manualPrice = await jobCard("job price", [{ name: n, qty: 1, cost: "5.000" }]);
    await jobCard("not issued", [{ name: n, qty: 1 }], { issue: false });
    await correct(admin, n, rec.id, "2");
    const savedAuto = await jobCard("saved auto", [{ name: n, qty: 4 }]);
    const p = await correct(admin, n, rec.id, "3");
    assert.deepEqual(p.changingJobs.map((j) => [j.id, j.quantity, j.before, j.after]), [[changes, 3, 6, 9]]);
    assert.deepEqual(p.unchangedJobs.map((j) => [j.id, j.reason, j.unitCost]).sort(), [[manualPrice, "job_card_price", 5], [savedAuto, "saved_automatically", 2]].sort());
    assert.deepEqual([(await surfaces(changes)).totals[0], (await surfaces(savedAuto)).totals[0], (await surfaces(manualPrice)).totals[0]], [9, 8, 5]);
  });

  it("7. Closure Review flags only an automatic price whose own receipt was corrected; Keep and Use both work", async () => {
    const n = name("Flag");
    const rec = await receive(n, 50, 1);
    const keep = await jobCard("keep", [{ name: n, qty: 2 }]);
    const use = await jobCard("use", [{ name: n, qty: 2 }]);
    const jobPrice = await jobCard("flag job price", [{ name: n, qty: 2, cost: "5.000" }]);
    const byManager = await jobCard("flag manager price", [{ name: n, qty: 2 }]);
    for (const id of [keep, use, jobPrice, byManager]) await requestClosure(id);
    let manager = await signInAs(MM);
    const [managerIssue] = await issuesOf(byManager);
    await saveJobCardMaterialPrices(manager, byManager, { edits: [{ kind: "issue", movementId: managerIssue.id, unitCost: 1.5 }], reason: "agreed price", expectedFingerprint: (await getClosureReviewDetailAction(byManager))!.timeFingerprint });
    const flags = async (id: string) => (await surfaces(id)).flags;

    await receive(n, 5, 9, { date: new Date() }); // a newer receipt at another price is not a correction
    for (const id of [keep, use, jobPrice, byManager]) assert.deepEqual(await flags(id), [null]);
    await correct(admin, n, rec.id, "16");
    assert.deepEqual([await flags(keep), await flags(use), await flags(jobPrice), await flags(byManager)], [[16], [16], [null], [null]]);
    // Corrected back to what the job saved: nothing left to point out.
    await correct(admin, n, rec.id, "1");
    assert.deepEqual(await flags(keep), [null]);
    await correct(admin, n, rec.id, "16");

    await close(keep); // approved as shown
    assert.deepEqual([num((await issuesOf(keep))[0].unit_cost), (await surfaces(keep)).totals[0], await flags(keep)], [1, 3, [null]], "kept 1.000; a closed card has no flag");
    manager = await signInAs(MM);
    const fp = (await getClosureReviewDetailAction(use))!.timeFingerprint;
    const [issue] = await issuesOf(use);
    const edits = [{ kind: "issue" as const, movementId: issue.id, unitCost: 16 }];
    await assert.rejects(service.approveJobCardClosure(manager, use, undefined, { expectedTimeFingerprint: fp, materialPrices: { edits, reason: null } }), /why/i);
    await service.approveJobCardClosure(manager, use, undefined, { expectedTimeFingerprint: fp, materialPrices: { edits, reason: "Unit cost corrected in Inventory Control" } });
    assert.deepEqual([num((await issuesOf(use))[0].unit_cost), (await surfaces(use)).totals[0]], [16, 33]);
  });

  it("8. an open Closure Review must be refreshed when a correction changes a cost it uses; unrelated corrections do not disturb it", async () => {
    const n = name("Stale");
    const rec = await receive(n, 50, null);
    const other = await receive(name("Unrelated"), 5, 1);
    const unsaved = await jobCard("stale unsaved", [{ name: n, qty: 2 }]);
    await correct(admin, n, rec.id, "2");
    const automatic = await jobCard("stale automatic", [{ name: n, qty: 2 }]);
    const typed = await jobCard("stale typed", [{ name: n, qty: 2, cost: "5.000" }]);
    for (const id of [unsaved, automatic, typed]) await requestClosure(id);
    const manager = await signInAs(MM);
    const open = async (id: string) => (await getClosureReviewDetailAction(id))!.timeFingerprint;
    const fps = [await open(unsaved), await open(automatic), await open(typed)];
    await correct(admin, name("Unrelated"), other.id, "3");
    assert.deepEqual([await open(unsaved), await open(automatic), await open(typed)], fps);

    await correct(admin, n, rec.id, "4");
    for (const [i, id] of [unsaved, automatic].entries()) {
      await assert.rejects(service.approveJobCardClosure(manager, id, undefined, { expectedTimeFingerprint: fps[i] }), (e: Error) => e.message === service.HOURS_CHANGED_MESSAGE);
      const [issue] = await issuesOf(id);
      await assert.rejects(saveJobCardMaterialPrices(manager, id, { edits: [{ kind: "issue", movementId: issue.id, unitCost: 2 }], reason: "old figure", expectedFingerprint: fps[i] }));
      assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status, "Closure Requested");
    }
    // The typed Job Card price does not depend on the stock cost.
    await service.approveJobCardClosure(manager, typed, undefined, { expectedTimeFingerprint: fps[2] });
    await service.approveJobCardClosure(manager, unsaved, undefined, { expectedTimeFingerprint: await open(unsaved) });
    assert.equal(num((await issuesOf(unsaved))[0].unit_cost), 4, "approved with the refreshed cost");
  });

  it("9. permission switched off while the form is open: nothing is saved; Data Entry switched on works without seeing Job Card amounts", async () => {
    const n = name("Permission");
    const rec = await receive(n, 50, null);
    const card = await jobCard("permission", [{ name: n, qty: 2 }]);
    await right(DE, true);
    const de = await signInAs(DE);
    const p = await preview(de, n, rec.id, "2");
    assert.deepEqual([p.changingJobs.length + p.hiddenChanging, p.changingJobs.every((j) => j.before === null && j.after === null)], [1, true]);
    const submission = { key: keyOf(n), recordId: rec.id, unitCost: "2", token: p.token, submissionId: randomUUID() };
    await right(DE, false);
    await assert.rejects(costs.confirmUnitCostCorrection(de, submission), isForbidden, "the session's own copy still has the right");
    assert.deepEqual(await materialActions.confirmUnitCostCorrectionAction(submission).then((r) => [r.ok, !r.ok && r.error]), [false, PRICE_PERMISSION_CHANGED_MESSAGE]);
    assert.deepEqual([num((await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: rec.id } })).unit_cost), (await history(n)).length], [null, 0]);
    await right(DE, true);
    assert.equal((await costs.confirmUnitCostCorrection(await signInAs(DE), submission)).status, "saved");
    assert.equal((await surfaces(card)).totals[0], 4);

    const manager = await signInAs(MM);
    const mp = await preview(manager, n, rec.id, "3");
    await right(MM, false);
    await assert.rejects(costs.confirmUnitCostCorrection(manager, { ...submission, unitCost: "3", token: mp.token, submissionId: randomUUID() }), isForbidden);
    assert.equal((await history(n)).length, 1);
  });

  it("9b. Manager and Data Entry each correct and add costs on a receipt and on opening stock; no reason asked; default, Job Card prices, quantities and closed totals stay", async () => {
    for (const slug of [MM, DE]) for (const type of ["RECEIVED", "OPENING_STOCK"]) {
      const n = name(`${slug} ${type}`);
      const rec = await receive(n, 20, null, { type });
      await setDefaultJobCardPrice(admin, { key: keyOf(n), price: "4.000", expected: null });
      const closed = await jobCard(`${slug} ${type} closed`, [{ name: n, qty: 2, cost: "" }]);
      const priced = await jobCard(`${slug} ${type} priced`, [{ name: n, qty: 1, cost: "5.000" }]);
      await requestClosure(closed);
      await close(closed, { costs: false });
      const was = [await surfaces(closed), await surfaces(priced)];
      assert.deepEqual(was[0].unknown, [1, true, true], "closed with an unknown price");
      const user = await signInAs(slug);
      await correct(user, n, rec.id, "1");
      await correct(user, n, rec.id, "16");
      assert.deepEqual((await history(n)).map((h) => [num(h.previous_unit_cost), num(h.new_unit_cost), h.reason, h.corrected_by]), [[null, 1, null, user.userId], [1, 16, null, user.userId]]);
      assert.equal(await prisma.audit_logs.count({ where: { entity_id: rec.id, actor_id: user.userId, action: "offline_inventory.unit_cost_corrected" } }), 2);
      const movement = await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: rec.id } });
      const setting = await prisma.inventory_material_settings.findFirstOrThrow({ where: { manual_material_name: n } });
      const lines = await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: { in: [closed, priced] } }, orderBy: { estimated_unit_cost: "asc" } });
      assert.deepEqual([num(movement.quantity), num(movement.total_cost), num(setting.default_job_card_price), lines.map((l) => num(l.estimated_unit_cost)), (await inventoryFigures(n)).balance], [20, 320, 4, [5, null], 17]);
      assert.deepEqual([await surfaces(closed), await surfaces(priced)], was, `${slug} ${type}: Job Card figures stay`);
    }
  });

  it("10. concurrent work: two corrections, a receipt or an issue in between, a double click", async () => {
    const n = name("Race");
    const rec = await receive(n, 50, 1);
    const manager = await signInAs(MM);
    const [p1, p2] = [await preview(manager, n, rec.id, "2"), await preview(admin, n, rec.id, "3")];
    const body = { key: keyOf(n), recordId: rec.id };
    const results = await Promise.all([
      costs.confirmUnitCostCorrection(manager, { ...body, unitCost: "2", token: p1.token, submissionId: randomUUID() }),
      costs.confirmUnitCostCorrection(admin, { ...body, unitCost: "3", token: p2.token, submissionId: randomUUID() }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["changed", "saved"]);
    assert.ok(results.some((r) => r.status === "changed" && r.message === COST_CHANGED_MESSAGE));
    assert.equal((await history(n)).length, 1);

    const p3 = await preview(admin, n, rec.id, "5");
    await receive(n, 5, 7);
    assert.equal((await costs.confirmUnitCostCorrection(admin, { ...body, unitCost: "5", token: p3.token, submissionId: randomUUID() })).status, "changed", "a receipt changed the figures shown");
    const p4 = await preview(admin, n, rec.id, "5");
    await jobCard("race", [{ name: n, qty: 1 }]);
    assert.equal((await costs.confirmUnitCostCorrection(admin, { ...body, unitCost: "5", token: p4.token, submissionId: randomUUID() })).status, "changed", "so did an issue");

    const p5 = await preview(admin, n, rec.id, "5");
    const twice = { ...body, unitCost: "5", token: p5.token, submissionId: randomUUID() };
    const both = await Promise.all([costs.confirmUnitCostCorrection(admin, twice), costs.confirmUnitCostCorrection(admin, twice)]);
    assert.deepEqual([both, await costs.confirmUnitCostCorrection(admin, twice)], [[{ status: "saved", unitCost: 5 }, { status: "saved", unitCost: 5 }], { status: "saved", unitCost: 5 }]);
    assert.equal((await history(n)).length, 2, "saved once");
    await assert.rejects(costs.confirmUnitCostCorrection(admin, { ...twice, unitCost: "6" }), /Review the changes/, "a used submission cannot carry another cost");
  });

  it("11. closure approved at the same moment as a correction: the closed card has exactly one of the two costs, and keeps it", async () => {
    const n = name("Race closure");
    const rec = await receive(n, 50, null);
    const id = await jobCard("race closure", [{ name: n, qty: 2 }]);
    await correct(admin, n, rec.id, "1");
    await requestClosure(id);
    const manager = await signInAs(MM);
    const fp = (await getClosureReviewDetailAction(id))!.timeFingerprint;
    const p = await preview(admin, n, rec.id, "16");
    const [closed, saved] = await Promise.allSettled([
      service.approveJobCardClosure(manager, id, undefined, { expectedTimeFingerprint: fp }),
      costs.confirmUnitCostCorrection(admin, { key: keyOf(n), recordId: rec.id, unitCost: "16", token: p.token, submissionId: randomUUID() }),
    ]);
    if (closed.status === "fulfilled") {
      const at = (await surfaces(id)).totals;
      assert.deepEqual(at, [3, 3, 3, 3, 3], "approved figures");
      if (saved.status === "fulfilled" && saved.value.status === "changed") await correct(admin, n, rec.id, "16");
      assert.deepEqual((await surfaces(id)).totals, at);
    } else {
      assert.equal((closed.reason as Error).message, service.HOURS_CHANGED_MESSAGE);
      assert.deepEqual([saved.status === "fulfilled" && saved.value.status, (await surfaces(id)).totals[0]], ["saved", 33]);
    }
  });

  it("11b. two receipts of one material on the same day: every history entry names its own receipt", async () => {
    const n = name("Same day");
    const ids: string[] = [];
    for (const ref of ["REC/SAME/A", "REC/SAME/B", null, "REC/SAME/TWICE", "REC/SAME/TWICE"]) {
      const r = await receive(n, 1, 1);
      ids.push(r.id);
      await prisma.offline_inventory_movements.update({ where: { id: r.id }, data: { reference_number: ref } });
    }
    const id8 = (i: number) => `Movement ${ids[i].slice(0, 8)}`;
    const shown = ["REC/SAME/A", "REC/SAME/B", id8(2), `REC/SAME/TWICE (${id8(3)})`, `REC/SAME/TWICE (${id8(4)})`];
    for (const slug of [MM, DE]) {
      const user = await signInAs(slug);
      for (const i of [1, 0, 2, 4, 3]) await correct(user, n, ids[i], String((slug === MM ? 10 : 20) + i));
      const r = await costs.getUnitCostReview(user, keyOf(n));
      assert.deepEqual(r.history.slice(0, 5).map((h) => [h.movementId, h.next, h.shownReference]), [3, 4, 2, 0, 1].map((i) => [ids[i], (slug === MM ? 10 : 20) + i, shown[i]]));
      assert.deepEqual(new Map(r.records.map((x) => [x.id, x.shownReference])), new Map(r.records.map((x) => [x.id, shown[ids.indexOf(x.id)]])));
    }
  });

  it("12. the correction history cannot be changed or deleted", async () => {
    const n = name("Append only");
    const rec = await receive(n, 5, 1);
    await correct(admin, n, rec.id, "2");
    const [h] = await history(n);
    await assert.rejects(prisma.inventory_unit_cost_corrections.update({ where: { id: h.id }, data: { reason: "changed" } }));
    await assert.rejects(prisma.inventory_unit_cost_corrections.delete({ where: { id: h.id } }));
    await assert.rejects(prisma.offline_inventory_movements.delete({ where: { id: rec.id } }), Error, "nor can its stock record be hard deleted");
    assert.deepEqual(await history(n), [h]);

    // A reason written before 20270101000000 stays and is still shown; a placeholder is still refused.
    const { id: _, ...row } = h;
    const older = (reason: string) => prisma.inventory_unit_cost_corrections.create({ data: { ...row, client_submission_id: randomUUID(), reason } });
    await assert.rejects(older("-"));
    await older("supplier invoice");
    assert.deepEqual((await costs.getUnitCostReview(admin, keyOf(n))).history.map((x) => x.reason).sort(), ["supplier invoice", null].sort());
  });
});
