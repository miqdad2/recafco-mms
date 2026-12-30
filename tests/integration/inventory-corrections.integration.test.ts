// Correct Inventory (Super Admin): undo a receipt, correct a unit or opening
// stock, combine duplicates.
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
if (!dbName.endsWith("_test")) throw new Error(`Refusing to run: DATABASE_URL must point at a disposable *_test database (got "${dbName || "unset"}").`);
register("./session-stub-hooks.mjs", import.meta.url);

const { prisma } = await import("@/lib/db/prisma");
const { requireUser } = await import("@/lib/auth/context");
const actions = await import("@/app/actions/inventory-corrections");
const service = await import("@/lib/backend/store/inventory-corrections");
const { executeMaterialRemoval, previewMaterialRemoval } = await import("@/lib/backend/store/material-master");
const { buildBalanceKey, getInventorySpendingSummary, getOfflineInventoryBalance } = await import("@/lib/store/offline-inventory-data");
const { getJobCardCostTotalsBulk } = await import("@/lib/work-orders/job-card-cost-summary");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const { CORRECTION_CHANGED, CORRECTION_FORBIDDEN } = await import("@/lib/store/inventory-correction-rules");
import type { CorrectionPreview, CorrectionInput } from "@/lib/store/inventory-correction-rules";

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `ICT-${Date.now()}`;
const sessionIds: string[] = [];
let admin: Ctx;
let baseWorkOrder = "";
let counter = 0;

async function signInAs(slug: string): Promise<Ctx> {
  const user = await prisma.auth_users.findFirstOrThrow({ where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } }, select: { id: true, profile_id: true } });
  const token = randomBytes(32).toString("hex");
  const s = await prisma.auth_sessions.create({ data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) }, select: { id: true } });
  sessionIds.push(s.id);
  g.__TEST_SESSION_TOKEN = token;
  return requireUser();
}

const name = (s: string) => `${RUN} ${s}`;
const keyOf = (n: string, unit: string) => buildBalanceKey({ part_id: null, manual_material_name: n, unit });
const today = () => new Date(new Date().toISOString().slice(0, 10));

async function move(type: string, n: string, unit: string, quantity: number, unitCost: number | null = null, extra: Record<string, unknown> = {}) {
  return prisma.offline_inventory_movements.create({
    data: { movement_type: type, movement_date: today(), manual_material_name: n, unit, quantity, unit_cost: unitCost, total_cost: unitCost === null ? null : quantity * unitCost, created_by: admin.userId, ...extra },
  });
}
async function jobCard(status = "In Progress") {
  const id = randomUUID();
  const w = await prisma.work_orders.findUniqueOrThrow({ where: { id: baseWorkOrder } });
  await prisma.work_orders.create({ data: { id, work_order_number: `${RUN}-JOB-${++counter}`, asset_id: w.asset_id, created_by: admin.userId, ordered_by: RUN, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status } });
  return id;
}
const line = (workOrderId: string, n: string, unit: string, quantity: number, extra: Record<string, unknown> = {}) =>
  prisma.workOrderRequiredPart.create({ data: { work_order_id: workOrderId, description: n, unit_of_measure: unit, quantity_required: quantity, inventory_material_key: keyOf(n, unit), created_by: admin.userId, ...extra } });
async function request(workOrderId: string, n: string, unit: string | null, requested: number, received: number, status = "Approved") {
  return prisma.parts_requests.create({
    data: { parts_request_number: `${RUN}-PR-${++counter}`, work_order_id: workOrderId, status, requested_by: admin.userId, created_by: admin.userId, parts_request_items: { create: { description: n, quantity_requested: requested, issued_quantity: received, unit } } },
    include: { parts_request_items: true },
  });
}
async function close(id: string) {
  await prisma.work_orders.update({ where: { id }, data: { status: "Closed" } });
  await prisma.approvals.create({ data: { work_order_id: id, status: "Closed", decided_by: admin.userId } });
}
const cost = async (id: string) => (await getJobCardCostTotalsBulk([{ id, total_labor_cost: 0, total_material_cost: 0 }])).get(id)!;
const item = async (key: string) => (await getOfflineInventoryBalance()).balanceItems.find((b) => b.key === key);

async function preview(input: CorrectionInput): Promise<CorrectionPreview> {
  const r = await actions.previewInventoryCorrectionAction(input);
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.data;
}
async function apply(input: CorrectionInput, p?: CorrectionPreview, submissionId: string = randomUUID()) {
  const shown = p ?? (await preview(input));
  return actions.applyInventoryCorrectionAction(input, { submissionId, token: shown.token, acknowledged: true });
}
async function save(input: CorrectionInput) {
  const r = await apply(input);
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(r.data.status, "saved");
  return r.data as { status: "saved"; key: string; summary: string };
}
async function refused(input: CorrectionInput, message: RegExp) {
  const r = await actions.previewInventoryCorrectionAction(input);
  assert.equal(r.ok, false, "should be refused");
  assert.match(r.ok ? "" : r.error, message);
}
const reason = "Test: entered by mistake";
const undo = (key: string, movementId: string): CorrectionInput => ({ kind: "undo_receipt", key, movementId, reason });
const correctUnit = (key: string, newUnit: string, basis: "same_quantity" | "convert" | null, factor = ""): CorrectionInput => ({ kind: "correct_unit", key, newUnit, basis, factor, reason });
const combineInto = (key: string, targetKey: string, over: Record<string, unknown> = {}): CorrectionInput => ({ kind: "combine", key, targetKey, sameItem: true, basis: null, factor: "", reason, ...over }) as CorrectionInput;
const opening = (key: string, movementId: string, quantity: string, unitCost = ""): CorrectionInput => ({ kind: "opening_stock", key, movementId, quantity, unitCost, reason });

/** The live case: a coded record at zero, and an uncoded PCS record with 30 received and 15 issued. */
async function liveCase(label: string) {
  const n = name(label);
  await move("OPENING_STOCK", n, "Nos", 0);
  await prisma.inventory_material_settings.create({ data: { manual_material_name: n, unit: "Nos", item_code: `${RUN}-${++counter}`, created_by: admin.userId } });
  await prisma.inventory_material_settings.create({ data: { manual_material_name: n, unit: "PCS", purchase_unit: "LITER", conversion_quantity: 1, created_by: admin.userId } });
  const wo = await jobCard();
  const jobLine = await line(wo, n, "PCS", 15);
  const pr = await request(wo, n, "PCS", 15, 15);
  const link = { related_work_order_id: wo, parts_request_id: pr.id };
  const priced = await move("RECEIVED", n, "PCS", 15, 7, link);
  const unpriced = await move("RECEIVED", n, "PCS", 15, null, link);
  const issue = await move("ISSUED", n, "PCS", 15, null, { related_work_order_id: wo });
  return { n, wo, jobLine, pr, priced, unpriced, issue, key: keyOf(n, "PCS"), coded: keyOf(n, "Nos"), liter: keyOf(n, "LITER") };
}

before(async () => {
  admin = await signInAs("super_admin");
  baseWorkOrder = (await prisma.work_orders.findFirstOrThrow({ where: { deleted_at: null }, select: { id: true } })).id;
});
after(async () => {
  await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
  await prisma.$disconnect();
});

describe("The 30 received / 15 issued case", () => {
  it("ends at 15 litres received, 15 issued, zero left, zero value, 105.000 KWD on the Job Card", async () => {
    const c = await liveCase("reflecting light");
    const start = (await item(c.key))!;
    assert.deepEqual([start.total_received, start.total_issued, start.balance, start.stock_value], [30, 15, 15, 105]);
    assert.equal((await cost(c.wo)).materialCost, 105);
    const spendBefore = await getInventorySpendingSummary([]);

    // 1. Undo the receipt staff identified (here the one without a cost).
    const p = await preview(undo(c.key, c.unpriced.id));
    assert.deepEqual(p.discrepancies, []);
    assert.deepEqual([p.before.materials[0].balance, p.after.materials[0].balance, p.after.materials[0].stockValue], [15, 0, 0]);
    assert.deepEqual([p.before.requests[0].receivedInStock, p.after.requests[0].receivedInStock, p.after.requests[0].lines[0].received], [30, 15, 15]);
    assert.equal(p.after.jobCards[0].materialCost, 105);
    assert.equal((await item(c.key))!.balance, 15, "a check saves nothing");
    await save(undo(c.key, c.unpriced.id));

    // 2. Both records are litres; the numbers were litres already.
    assert.equal((await save(correctUnit(c.coded, "LITER", "same_quantity"))).key, c.liter);
    // 3. One record, with the Item Code.
    const saved = await save(combineInto(c.key, c.liter, { basis: "same_quantity" }));
    assert.equal(saved.key, c.liter);

    const end = (await item(c.liter))!;
    assert.deepEqual([end.unit, end.total_received, end.total_issued, end.balance, end.stock_value, end.received_value], ["LITER", 15, 15, 0, 0, 105]);
    assert.match(end.item_code ?? "", new RegExp(RUN));
    assert.equal(end.unit_issue, null);
    assert.equal(await item(c.key), undefined);
    assert.equal(await item(c.coded), undefined);

    const total = await cost(c.wo);
    assert.equal(total.materialCost, 105);
    const [f] = await getMaterialFulfillmentForWorkOrder(prisma, c.wo);
    assert.deepEqual([f.unit, f.required_qty, f.issued_qty, f.remaining_qty], ["LITER", 15, 15, 0]);
    const requestLine = await prisma.parts_request_items.findUniqueOrThrow({ where: { id: c.pr.parts_request_items[0].id } });
    assert.deepEqual([requestLine.unit, Number(requestLine.issued_quantity)], ["LITER", 15]);
    assert.equal((await getInventorySpendingSummary([])).receivedValueThisMonth, spendBefore.receivedValueThisMonth, "the undone receipt had no cost");

    // Traceable: the same rows, no new ones, the undone one kept with its values.
    const rows = await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: c.n } });
    assert.equal(rows.length, 4);
    const undone = rows.find((r) => r.id === c.unpriced.id)!;
    assert.ok(undone.deleted_at);
    assert.equal(Number(undone.quantity), 15);
    const issue = rows.find((r) => r.id === c.issue.id)!;
    assert.deepEqual([issue.deleted_at, issue.related_work_order_id, Number(issue.quantity)], [null, c.wo, 15]);
    const page = (await service.getCorrectionPage(admin, c.liter))!;
    assert.deepEqual(page.history.map((h) => h.label), ["Combine Duplicate Materials", "Undo Mistaken Receipt", "Correct Unit"].sort((a, b) => page.history.findIndex((h) => h.label === a) - page.history.findIndex((h) => h.label === b)));
    assert.equal(page.history.length, 3);
    const undoHistory = page.history.find((h) => h.label === "Undo Mistaken Receipt")!;
    assert.equal(undoHistory.by, admin.profile.full_name);
    assert.equal(undoHistory.reason, reason);
    assert.match(undoHistory.originals[0], new RegExp(`Received 15 PCS.*no cost.*${c.unpriced.id}`));
  });

  it("undoing the priced receipt instead shows the lost cost and needs a confirmation", async () => {
    const c = await liveCase("priced one");
    const input = undo(c.key, c.priced.id);
    const p = await preview(input);
    assert.match(p.discrepancies.join(" "), /material cost changes from 105\.000 KWD to 0\.000 KWD with a missing price/);
    const r = await actions.applyInventoryCorrectionAction(input, { submissionId: randomUUID(), token: p.token, acknowledged: false });
    assert.equal(r.ok, false);
    assert.equal((await item(c.key))!.balance, 15);
  });

  it("a second receipt cannot go too: the issue would not be covered", async () => {
    const c = await liveCase("second undo");
    await save(undo(c.key, c.unpriced.id));
    await refused(undo(c.key, c.priced.id), /15 PCS short of what was issued/);
    await refused(undo(c.key, c.unpriced.id), /undone already/);
  });
});

describe("Safety", () => {
  it("only a Super Admin, by the role stored now", async () => {
    const c = await liveCase("roles");
    const input = undo(c.key, c.unpriced.id);
    for (const slug of ["maintenance_manager", "maintenance_data_entry", "store_keeper"]) {
      const other = await signInAs(slug);
      const r = await actions.previewInventoryCorrectionAction(input);
      assert.deepEqual(r, { ok: false, error: CORRECTION_FORBIDDEN });
      assert.deepEqual(await actions.searchCombineCandidatesAction(RUN), []);
      // A session copy that still says Super Admin does not help.
      await assert.rejects(service.previewCorrection({ ...other, role: admin.role }, input), /Only a Super Admin/);
    }
    admin = await signInAs("super_admin");
    assert.equal((await item(c.key))!.balance, 15);
  });

  it("the same form twice, also at the same moment, is saved once", async () => {
    const c = await liveCase("double click");
    const input = undo(c.key, c.unpriced.id);
    const p = await preview(input);
    const id = randomUUID();
    const results = await Promise.all([apply(input, p, id), apply(input, p, id)]);
    for (const r of results) assert.ok(r.ok && r.data.status === "saved", JSON.stringify(r));
    assert.equal(await prisma.audit_logs.count({ where: { id } }), 1);
    assert.equal((await item(c.key))!.balance, 0);
    const reused = await apply(undo(c.key, c.priced.id), { ...p }, id);
    assert.equal(reused.ok, false);
  });

  it("two administrators at once: one correction, one refusal", async () => {
    const c = await liveCase("race");
    const [a, b] = [undo(c.key, c.unpriced.id), undo(c.key, c.priced.id)];
    const [pa, pb] = [await preview(a), await preview(b)];
    const results = await Promise.all([apply(a, pa), apply(b, pb)]);
    assert.equal(results.filter((r) => r.ok && r.data.status === "saved").length, 1);
    assert.equal((await item(c.key))!.balance, 0);
  });

  it("figures that changed after the check are shown again, nothing is saved", async () => {
    const c = await liveCase("stale");
    const input = undo(c.key, c.unpriced.id);
    const p = await preview(input);
    await move("RECEIVED", c.n, "PCS", 5, 8);
    const r = await apply(input, p);
    assert.ok(r.ok && r.data.status === "changed");
    assert.equal(r.data.message, CORRECTION_CHANGED);
    assert.equal(r.data.preview.after.materials[0].balance, 5);
    assert.equal((await item(c.key))!.balance, 20);
  });

  it("needs a reason", async () => {
    const c = await liveCase("no reason");
    const input = { ...undo(c.key, c.unpriced.id), reason: " " };
    const r = await apply(input);
    assert.equal(r.ok, false);
  });

  it("a closed Job Card keeps its cost: an undo after closure does not reach it, whichever receipt goes", async () => {
    const c = await liveCase("closed");
    await close(c.wo);
    assert.equal((await cost(c.wo)).materialCost, 105);
    await save(undo(c.key, c.priced.id));
    assert.equal((await cost(c.wo)).materialCost, 105);
    // The undone receipt still prices the closed card after a unit correction and a combine.
    await save(correctUnit(c.key, "LITER", "same_quantity"));
    assert.equal((await cost(c.wo)).materialCost, 105);
    assert.equal((await prisma.workOrderRequiredPart.findUniqueOrThrow({ where: { id: c.jobLine.id } })).unit_of_measure, "LITER");
  });

  it("refuses a correction that would change a closed Job Card's cost", async () => {
    const n = name("closed convert");
    const wo = await jobCard();
    await line(wo, n, "PCS", 1);
    await move("RECEIVED", n, "PCS", 10, 10);
    await move("ISSUED", n, "PCS", 1, null, { related_work_order_id: wo });
    await close(wo);
    // The first cost, corrected after closure, is what the closed card uses: per PCS, not per LITER.
    const receipt = await prisma.offline_inventory_movements.findFirstOrThrow({ where: { manual_material_name: n, movement_type: "RECEIVED" } });
    await prisma.inventory_unit_cost_corrections.create({ data: { client_submission_id: randomUUID(), movement_id: receipt.id, material_key: keyOf(n, "PCS"), material_name: n, unit: "PCS", movement_type: "RECEIVED", movement_date: today(), quantity: 10, previous_unit_cost: 10, new_unit_cost: 12, new_total_cost: 120, corrected_by: admin.userId } });
    await prisma.offline_inventory_movements.update({ where: { id: receipt.id }, data: { unit_cost: 12, total_cost: 120 } });
    assert.equal((await cost(wo)).materialCost, 10);
    await refused(correctUnit(keyOf(n, "PCS"), "LITER", "convert", "4"), /is Closed and its material cost would change from 10\.000 KWD to 40\.000 KWD/);
    assert.equal((await cost(wo)).materialCost, 10);
  });
});

describe("Undo Mistaken Receipt and requests", () => {
  it("a receipt the request counted is taken off the request, which opens again", async () => {
    const n = name("counted");
    const wo = await jobCard();
    await line(wo, n, "PCS", 10);
    const pr = await request(wo, n, "PCS", 10, 10, "Issued");
    const link = { related_work_order_id: wo, parts_request_id: pr.id };
    await move("RECEIVED", n, "PCS", 4, 2, link);
    const wrong = await move("RECEIVED", n, "PCS", 6, 2, link);
    await save(undo(keyOf(n, "PCS"), wrong.id));
    const now = await prisma.parts_requests.findUniqueOrThrow({ where: { id: pr.id }, include: { parts_request_items: true } });
    assert.deepEqual([now.status, Number(now.parts_request_items[0].issued_quantity)], ["Partially Issued", 4]);
  });

  it("a request that never counted its receipts is pointed out", async () => {
    const n = name("uncounted");
    const wo = await jobCard();
    const pr = await request(wo, n, "PCS", 15, 0);
    const link = { related_work_order_id: wo, parts_request_id: pr.id };
    await move("RECEIVED", n, "PCS", 15, 7, link);
    const twice = await move("RECEIVED", n, "PCS", 15, null, link);
    assert.match((await preview(undo(keyOf(n, "PCS"), twice.id))).discrepancies.join(" "), /shows 0 received, but Inventory has receipts of 15/);
  });

  it("a standalone request shows nothing received after its receipt is undone", async () => {
    const n = name("standalone");
    const number = `REC/MAT/GEN/9${Date.now()}`;
    const gr = await prisma.general_inventory_requests.create({
      data: { request_number: number, purpose: "Test", status: "Completed", requested_by_id: admin.userId, items: { create: { material_name: n, unit: "BARREL", inventory_unit: "LITER", conversion_quantity: 200, quantity_requested: 1, unit_price: 25, received_quantity: 1, received_unit_price: 25 } } },
      include: { items: true },
    });
    await move("RECEIVED", n, "LITER", 50, 0.125);
    const wrong = await move("RECEIVED", n, "LITER", 200, 0.125, { reference_number: `${number} — 1 BARREL received` });
    const p = await preview(undo(keyOf(n, "LITER"), wrong.id));
    assert.equal(p.receivedThisMonth.before - p.receivedThisMonth.after, 25);
    await save(undo(keyOf(n, "LITER"), wrong.id));
    const after = await prisma.general_inventory_requests.findUniqueOrThrow({ where: { id: gr.id }, include: { items: true } });
    assert.deepEqual([after.status, Number(after.items[0].received_quantity)], ["Completed", 0]);
    assert.equal((await item(keyOf(n, "LITER")))!.balance, 50);
  });
});

describe("Correct Unit", () => {
  it("never assumes what the quantities mean", async () => {
    const n = name("no assumption");
    await move("RECEIVED", n, "PCS", 3, 8);
    await refused(correctUnit(keyOf(n, "PCS"), "LITER", null), /never assumed to be equal/);
    await refused(correctUnit(keyOf(n, "PCS"), "LITER", "convert", "0"), /how many LITER are in 1 PCS/);
  });

  it("converts an imported material: quantities, unit costs, settings, import row and Job Card, value unchanged", async () => {
    const n = name("imported can");
    const batch = await prisma.opening_stock_import_batches.create({
      data: { batch_reference: `${RUN}-BATCH`, client_submission_id: randomUUID(), file_name: "test.xlsx", file_sha256: randomBytes(32).toString("hex"), content_sha256: randomBytes(32).toString("hex"), sheet_name: "Sheet1", total_rows: 1, posted_existing_count: 1, created_by: admin.userId },
    });
    const start = await move("OPENING_STOCK", n, "CAN", 10, 8);
    await prisma.inventory_material_settings.create({ data: { manual_material_name: n, unit: "CAN", item_code: `${RUN}-IMP`, purchase_unit: "BOX", conversion_quantity: 6, minimum_stock_quantity: 2, default_job_card_price: 10, created_by: admin.userId } });
    const wo = await jobCard();
    await line(wo, n, "CAN", 2);
    await move("ISSUED", n, "CAN", 2, 8, { related_work_order_id: wo, unit_cost_source: "automatic" });
    const importRow = await prisma.opening_stock_import_rows.create({ data: { batch_id: batch.id, row_number: 1, source_material_name: n, source_quantity: "10", source_unit: "CAN", classification: "existing", outcome: "posted_existing", material_key: keyOf(n, "CAN"), material_name: n, material_unit: "CAN", quantity: 10, movement_id: start.id } });
    await save(correctUnit(keyOf(n, "CAN"), "LITER", "convert", "4"));
    const now = (await item(keyOf(n, "LITER")))!;
    assert.deepEqual([now.total_opening_stock, now.total_issued, now.balance, now.last_unit_cost, now.stock_value, now.item_code], [40, 8, 32, 2, 64, `${RUN}-IMP`]);
    assert.deepEqual([now.purchase_unit, now.conversion_quantity, now.minimum_stock_quantity], ["BOX", 24, 8]);
    assert.equal((await cost(wo)).materialCost, 16);
    const r = await prisma.opening_stock_import_rows.findUniqueOrThrow({ where: { id: importRow.id } });
    assert.deepEqual([r.material_key, r.material_unit, Number(r.quantity), r.source_quantity, r.source_unit], [keyOf(n, "LITER"), "LITER", 40, "10", "CAN"]);
  });

  it("refuses a second record in the new unit, and a quantity that would be rounded", async () => {
    const n = name("two units");
    await move("RECEIVED", n, "PCS", 1.001, 8);
    await refused(correctUnit(keyOf(n, "PCS"), "LITER", "convert", "0.5"), /cannot be stored exactly/);
    await move("RECEIVED", n, "LITER", 1, 8);
    await refused(correctUnit(keyOf(n, "PCS"), "LITER", "same_quantity"), /use Combine Duplicate Materials/);
  });

  it("a pending standalone request follows the unit and must be verified again", async () => {
    const n = name("pending");
    await move("RECEIVED", n, "PCS", 5, 8);
    const gr = await prisma.general_inventory_requests.create({
      data: { purpose: "Test", status: "Pending", requested_by_id: admin.userId, items: { create: { material_name: n, unit: "PCS", quantity_requested: 5, unit_price: 8, authorized_unit_price: 8, price_authorized_by: admin.userId, price_authorized_at: new Date(), printed_total: 41, amount_choice: "printed", inventory_material_key: keyOf(n, "PCS") } } },
      include: { items: true },
    });
    const p = await preview(correctUnit(keyOf(n, "PCS"), "LITER", "same_quantity"));
    assert.match(p.notes.join(" "), /verified again/);
    await save(correctUnit(keyOf(n, "PCS"), "LITER", "same_quantity"));
    const i = await prisma.general_inventory_request_items.findUniqueOrThrow({ where: { id: gr.items[0].id } });
    assert.deepEqual([i.unit, i.inventory_material_key, i.authorized_unit_price, Number(i.printed_total)], ["LITER", keyOf(n, "LITER"), null, 41]);
  });
});

describe("Correct Opening Stock", () => {
  it("changes the one record, and closed Job Cards keep the old cost", async () => {
    const n = name("opening");
    const wo = await jobCard();
    await line(wo, n, "PCS", 2);
    const start = await move("OPENING_STOCK", n, "PCS", 100, 5);
    await move("ISSUED", n, "PCS", 2, null, { related_work_order_id: wo });
    await close(wo);
    await save(opening(keyOf(n, "PCS"), start.id, "10", "3"));
    const now = (await item(keyOf(n, "PCS")))!;
    assert.deepEqual([now.total_opening_stock, now.balance, now.last_unit_cost, now.stock_value], [10, 8, 3, 24]);
    assert.equal((await cost(wo)).materialCost, 10);
    assert.equal(await prisma.offline_inventory_movements.count({ where: { manual_material_name: n, movement_type: "OPENING_STOCK" } }), 1);
    await refused(opening(keyOf(n, "PCS"), start.id, "1"), /1 PCS more was already issued/);
    await refused(opening(keyOf(n, "PCS"), start.id, "10"), /already the recorded opening stock/);
  });

  it("zero reverses it and keeps the material registered", async () => {
    const n = name("opening zero");
    const start = await move("OPENING_STOCK", n, "PCS", 7, 5);
    await save(opening(keyOf(n, "PCS"), start.id, "0"));
    const now = (await item(keyOf(n, "PCS")))!;
    assert.deepEqual([now.balance, now.last_unit_cost, now.stock_value], [0, null, 0]);
    assert.ok((await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: start.id } })).deleted_at);
  });
});

describe("Combine Duplicate Materials", () => {
  it("needs a confirmation, and keeps the record with the Item Code", async () => {
    const c = await liveCase("combine rules");
    await refused(combineInto(c.key, c.coded, { sameItem: false }), /matching name is not enough/);
    await refused(combineInto(c.key, c.coded), /never assumed to be equal/);
    await refused(combineInto(c.coded, c.key, { basis: "same_quantity" }), /Keep the record with the Item Code/);
  });

  it("combines differently named records and keeps every link", async () => {
    const [a, b] = [name("Hyd oil"), name("Hydraulic Oil 68")];
    const wo = await jobCard();
    await line(wo, a, "LITER", 5);
    await move("RECEIVED", a, "LITER", 20, 2);
    await move("ISSUED", a, "LITER", 5, null, { related_work_order_id: wo });
    await move("RECEIVED", b, "LITER", 10, 2, { movement_date: new Date("2026-01-01") });
    await save(combineInto(keyOf(a, "LITER"), keyOf(b, "LITER")));
    const now = (await item(keyOf(b, "LITER")))!;
    assert.deepEqual([now.display_name, now.total_received, now.total_issued, now.balance], [b, 30, 5, 25]);
    assert.equal((await cost(wo)).materialCost, 10);
    assert.equal((await getMaterialFulfillmentForWorkOrder(prisma, wo))[0].remaining_qty, 0);
  });

  it("refuses when one Job Card lists both records", async () => {
    const [a, b] = [name("dup line a"), name("dup line b")];
    const wo = await jobCard();
    await line(wo, a, "PCS", 1);
    await line(wo, b, "PCS", 1);
    await move("RECEIVED", a, "PCS", 5, 2);
    await move("RECEIVED", b, "PCS", 5, 2);
    await refused(combineInto(keyOf(a, "PCS"), keyOf(b, "PCS")), /counted twice/);
  });
});

describe("Delete or archive", () => {
  it("a corrected, linked material is archived; an unused one is deleted", async () => {
    const c = await liveCase("archive");
    assert.equal((await previewMaterialRemoval(admin, [c.key]))[0].outcome, "blocked");
    await save(undo(c.key, c.unpriced.id));
    assert.equal((await previewMaterialRemoval(admin, [c.key]))[0].outcome, "archive");
    assert.equal((await executeMaterialRemoval(admin, [{ key: c.key, expectedOutcome: "archive" }], reason))[0].status, "archived");
    assert.equal((await cost(c.wo)).materialCost, 105);
    const n = name("unused");
    await move("OPENING_STOCK", n, "PCS", 0);
    assert.equal((await previewMaterialRemoval(admin, [keyOf(n, "PCS")]))[0].outcome, "delete");
  });
});
