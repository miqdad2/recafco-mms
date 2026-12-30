// What a Super Admin can do to inventory on the combined release, and what the
// other two roles cannot. Real actions and services; REAL, DISPOSABLE
// PostgreSQL database only (DATABASE_URL must end in "_test").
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
if (!dbName.endsWith("_test")) throw new Error(`Refusing to run: DATABASE_URL must point at a disposable *_test database (got "${dbName || "unset"}").`);
register("./session-stub-hooks.mjs", import.meta.url);

const { prisma } = await import("@/lib/db/prisma");
const { requireUser } = await import("@/lib/auth/context");
const actions = await import("@/app/actions/inventory-corrections");
const { getCorrectionPage } = await import("@/lib/backend/store/inventory-corrections");
const master = await import("@/lib/backend/store/material-master");
const { buildBalanceKey, getInventorySpendingSummary, getOfflineInventoryBalance } = await import("@/lib/store/offline-inventory-data");
const { getJobCardCostTotalsBulk } = await import("@/lib/work-orders/job-card-cost-summary");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const { getShortagePrefill } = await import("@/lib/backend/parts-requests/shortage-prefill");
const { approvePartsRequest, createPartsRequest, issueMaterials } = await import("@/lib/backend/parts-requests/service");
const { processJobCardMaterials } = await import("@/lib/backend/work-orders/material-processing");
const { CORRECTION_FORBIDDEN } = await import("@/lib/store/inventory-correction-rules");
import type { CorrectionInput, CorrectionPreview } from "@/lib/store/inventory-correction-rules";

type Slug = "super_admin" | "maintenance_manager" | "maintenance_data_entry";
type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `SAIC-${Date.now()}`;
const sessionIds: string[] = [];
const tokens = new Map<Slug, string>();
let admin: Ctx;
let dataEntry: Ctx;
let counter = 0;

async function as(slug: Slug): Promise<Ctx> {
  if (!tokens.has(slug)) {
    const user = await prisma.auth_users.findFirstOrThrow({
      where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } },
      select: { id: true, profile_id: true },
    });
    const token = randomBytes(32).toString("hex");
    const s = await prisma.auth_sessions.create({ data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) }, select: { id: true } });
    sessionIds.push(s.id);
    tokens.set(slug, token);
  }
  g.__TEST_SESSION_TOKEN = tokens.get(slug)!;
  return requireUser();
}

const name = (s: string) => `${RUN} ${s}`;
const keyOf = (n: string, unit: string) => buildBalanceKey({ part_id: null, manual_material_name: n, unit });
const today = () => new Date(new Date().toISOString().slice(0, 10));
const reason = "Test: confirmed with the delivery note";

async function move(type: string, n: string, unit: string, quantity: number, unitCost: number | null = null, extra: Record<string, unknown> = {}) {
  return prisma.offline_inventory_movements.create({
    data: { movement_type: type, movement_date: today(), manual_material_name: n, unit, quantity, unit_cost: unitCost, total_cost: unitCost === null ? null : quantity * unitCost, created_by: admin.userId, ...extra },
  });
}
async function jobCard(status = "In Progress") {
  return (
    await prisma.work_orders.create({
      data: { work_order_number: `${RUN}-JOB-${++counter}`, created_by: dataEntry.userId, ordered_by: RUN, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", status },
    })
  ).id;
}
const line = (workOrderId: string, n: string, unit: string, quantity: number) =>
  prisma.workOrderRequiredPart.create({ data: { work_order_id: workOrderId, description: n, unit_of_measure: unit, quantity_required: quantity, inventory_material_key: keyOf(n, unit), created_by: admin.userId } });

/** REC/STORE/PR/0071 as reported: a coded 0 Nos record, and an uncoded PCS record with two receipts of 15 and one issue of 15. */
async function reported(label: string, accidentalCost: number | null = null) {
  const n = name(label);
  await move("OPENING_STOCK", n, "Nos", 0);
  await prisma.inventory_material_settings.create({ data: { manual_material_name: n, unit: "Nos", item_code: `${RUN}-${++counter}`, created_by: admin.userId } });
  const wo = await jobCard();
  await line(wo, n, "PCS", 15);
  const pr = await prisma.parts_requests.create({
    data: { parts_request_number: `${RUN}-PR-${++counter}`, work_order_id: wo, status: "Issued", requested_by: admin.userId, created_by: admin.userId, parts_request_items: { create: { description: n, quantity_requested: 15, issued_quantity: 15, unit: "PCS" } } },
    include: { parts_request_items: true },
  });
  const link = { related_work_order_id: wo, parts_request_id: pr.id };
  const valid = await move("RECEIVED", n, "PCS", 15, 7, link);
  const accidental = await move("RECEIVED", n, "PCS", 15, accidentalCost, link);
  const issue = await move("ISSUED", n, "PCS", 15, null, { related_work_order_id: wo });
  return { n, wo, pr, valid, accidental, issue, pcs: keyOf(n, "PCS"), nos: keyOf(n, "Nos"), litre: keyOf(n, "LITER") };
}
type Case = Awaited<ReturnType<typeof reported>>;

const jobCost = async (id: string) => (await getJobCardCostTotalsBulk([{ id, total_labor_cost: 0, total_material_cost: 0 }])).get(id)!.materialCost;
async function figures(key: string) {
  const b = (await getOfflineInventoryBalance()).balanceItems.find((i) => i.key === key);
  return b ? [b.total_received, b.total_issued, b.balance, b.stock_value] : null;
}
async function requestIsUntouched(c: Case, received = 15) {
  const pr = await prisma.parts_requests.findUniqueOrThrow({ where: { id: c.pr.id }, include: { parts_request_items: true } });
  assert.deepEqual([pr.status, Number(pr.parts_request_items[0].issued_quantity)], ["Issued", received], "the request must not reopen");
}
async function issueRemains(c: Case) {
  const i = await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: c.issue.id } });
  assert.deepEqual([i.deleted_at, i.related_work_order_id, Number(i.quantity)], [null, c.wo, 15]);
}

async function preview(input: CorrectionInput): Promise<CorrectionPreview> {
  const r = await actions.previewInventoryCorrectionAction(input);
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.data;
}
async function save(input: CorrectionInput, p?: CorrectionPreview) {
  const shown = p ?? (await preview(input));
  const r = await actions.applyInventoryCorrectionAction(input, { submissionId: randomUUID(), token: shown.token, acknowledged: true });
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(r.data.status, "saved", JSON.stringify(r.data).slice(0, 400));
}
const undo = (key: string, movementId: string): CorrectionInput => ({ kind: "undo_receipt", key, movementId, reason });
const toUnit = (key: string, newUnit: string): CorrectionInput => ({ kind: "correct_unit", key, newUnit, basis: "same_quantity", factor: "", reason });
const combine = (key: string, targetKey: string, basis: "same_quantity" | null): CorrectionInput => ({ kind: "combine", key, targetKey, sameItem: true, basis, factor: "", reason });
const opening = (key: string, movementId: string, quantity: string, unitCost = ""): CorrectionInput => ({ kind: "opening_stock", key, movementId, quantity, unitCost, reason });

before(async () => {
  dataEntry = await as("maintenance_data_entry");
});
beforeEach(async () => {
  admin = await as("super_admin");
});
after(async () => {
  await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
  await prisma.$disconnect();
});

describe("PR/0071, each correction on its own", () => {
  it("mistaken receipt only: 15 received, 15 issued, zero left; the issue, request and Job Card stay", async () => {
    const c = await reported("undo only");
    assert.deepEqual(await figures(c.pcs), [30, 15, 15, 105]);
    await save(undo(c.pcs, c.accidental.id));
    assert.deepEqual(await figures(c.pcs), [15, 15, 0, 0]);
    assert.equal(await jobCost(c.wo), 105);
    await requestIsUntouched(c);
    await issueRemains(c);
    assert.deepEqual(await figures(c.nos), [0, 0, 0, 0], "the coded record is not touched");
  });

  it("unit only: the numbers become litres, nothing else changes", async () => {
    const c = await reported("unit only");
    await save(toUnit(c.pcs, "LITER"));
    assert.equal(await figures(c.pcs), null);
    assert.deepEqual(await figures(c.litre), [30, 15, 15, 105]);
    assert.equal(await jobCost(c.wo), 105);
    await requestIsUntouched(c);
    await issueRemains(c);
    const [f] = await getMaterialFulfillmentForWorkOrder(prisma, c.wo);
    assert.deepEqual([f.unit, f.required_qty, f.issued_qty, f.remaining_qty], ["LITER", 15, 15, 0]);
  });

  it("combining only: one coded record, and both receipts are still counted", async () => {
    const c = await reported("combine only");
    await save(combine(c.pcs, c.nos, "same_quantity"));
    assert.equal(await figures(c.pcs), null);
    assert.deepEqual(await figures(c.nos), [30, 15, 15, 105], "combining does not undo a receipt");
    assert.equal(await jobCost(c.wo), 105);
    await requestIsUntouched(c);
    await issueRemains(c);
  });

  for (const accidentalCost of [null, 7]) {
    it(`all three: 15 L received, 15 L issued, zero stock and value, 105.000 KWD (accidental receipt ${accidentalCost === null ? "without a cost" : "with the same cost"})`, async () => {
      const c = await reported(`all ${accidentalCost}`, accidentalCost);
      const before = (await getInventorySpendingSummary([])).receivedValueThisMonth;
      await save(undo(c.pcs, c.accidental.id));
      const afterUndo = (await getInventorySpendingSummary([])).receivedValueThisMonth;
      assert.equal(Math.round((before - afterUndo) * 1000) / 1000, accidentalCost === null ? 0 : 105, "Received Value leaves out the undone receipt");
      await save(toUnit(c.pcs, "LITER"));
      await save(combine(c.litre, c.nos, "same_quantity"));
      await save(toUnit(c.nos, "LITER"));
      assert.deepEqual(await figures(c.litre), [15, 15, 0, 0]);
      assert.equal(await jobCost(c.wo), 105);
      assert.equal((await getInventorySpendingSummary([])).receivedValueThisMonth, afterUndo);
      await requestIsUntouched(c);
      await issueRemains(c);
      assert.equal((await getCorrectionPage(admin, c.litre))!.history.length, 4);
      assert.equal((await master.previewMaterialRemoval(admin, [c.litre]))[0].outcome, "archive");
    });
  }

  it("an open Job Card's price saved on the issue also survives", async () => {
    const c = await reported("priced issue");
    await prisma.offline_inventory_movements.update({ where: { id: c.issue.id }, data: { unit_cost: 7, total_cost: 105, unit_cost_source: "manual" } });
    await save(undo(c.pcs, c.accidental.id));
    await save(toUnit(c.pcs, "LITER"));
    assert.equal(await jobCost(c.wo), 105);
  });
});

describe("Corrections and the shortage approval rules", () => {
  /** 15 needed and none in stock: requested, approved and received through the real services. */
  async function received(label: string) {
    const n = name(label);
    await move("OPENING_STOCK", n, "LITER", 0);
    const wo = await jobCard();
    await line(wo, n, "LITER", 15);
    const de = await as("maintenance_data_entry");
    const [r] = await getShortagePrefill(wo);
    const created = await createPartsRequest(de, {
      workOrderId: wo,
      remarks: RUN,
      items: [{ part_id: null, description: r.description, part_number: null, ss_rec_code: null, unit_price: null, remarks: null, unit: r.stockUnit, inventory_material_key: r.key, purchase_unit: null, conversion_quantity: null, entered_unit_price: null, price_basis: null, quantity_requested: 15 }],
    } as Parameters<typeof createPartsRequest>[1]);
    const pr = await prisma.parts_requests.findFirstOrThrow({ where: { work_order_id: wo }, include: { parts_request_items: true } });
    assert.ok(created);
    await approvePartsRequest(await as("maintenance_manager"), { partsRequestId: pr.id, expectedVersion: pr.updated_at.toISOString() });
    const receive = async (total: number) => issueMaterials(await as("maintenance_data_entry"), { partsRequestId: pr.id, items: [{ itemId: pr.parts_request_items[0].id, quantity: total }] });
    await receive(15);
    const receipt = await prisma.offline_inventory_movements.findFirstOrThrow({ where: { parts_request_id: pr.id, movement_type: "RECEIVED", deleted_at: null } });
    await as("super_admin");
    return { n, wo, pr, receive, receipt, key: keyOf(n, "LITER") };
  }

  it("undo the only receipt before issue: the approved request can be received again, once", async () => {
    const c = await received("receive again");
    await save(undo(c.key, c.receipt.id));
    const pr = await prisma.parts_requests.findUniqueOrThrow({ where: { id: c.pr.id }, include: { parts_request_items: true } });
    assert.deepEqual([pr.status, Number(pr.parts_request_items[0].issued_quantity)], ["Approved", 0]);
    await c.receive(15);
    assert.deepEqual((await figures(c.key))?.slice(0, 3), [15, 0, 15]);
    await processJobCardMaterials(await as("maintenance_data_entry"), c.wo);
    assert.deepEqual((await figures(c.key))?.slice(0, 3), [15, 15, 0]);
    await assert.rejects(c.receive(15), "a second receipt of the same delivery is refused");
    assert.deepEqual((await figures(c.key))?.slice(0, 3), [15, 15, 0]);
  });

  it("undo and Process Materials at the same moment never leave negative stock", async () => {
    for (let i = 0; i < 4; i++) {
      const c = await received(`race ${i}`);
      const input = undo(c.key, c.receipt.id);
      const p = await preview(input);
      const de = await as("maintenance_data_entry");
      await as("super_admin");
      const results = await Promise.allSettled([
        actions.applyInventoryCorrectionAction(input, { submissionId: randomUUID(), token: p.token, acknowledged: true }),
        processJobCardMaterials(de, c.wo),
      ]);
      const balance = (await figures(c.key))![2] as number;
      assert.ok(balance === 0, `balance ${balance}: ${JSON.stringify(results).slice(0, 300)}`);
    }
  });
});

describe("Correct Opening Stock of an Excel import", () => {
  async function imported(label: string) {
    const n = name(label);
    const record = await move("OPENING_STOCK", n, "PCS", 40, 2);
    const batch = await prisma.opening_stock_import_batches.create({
      data: { batch_reference: `${RUN}-B${++counter}`, client_submission_id: randomUUID(), file_name: "t.xlsx", file_sha256: randomBytes(32).toString("hex"), content_sha256: randomBytes(32).toString("hex"), sheet_name: "S", total_rows: 1, posted_existing_count: 1, posted_quantity: 40, created_by: admin.userId },
    });
    const row = await prisma.opening_stock_import_rows.create({
      data: { batch_id: batch.id, row_number: 2, source_material_name: n, source_quantity: "40", source_unit: "PCS", classification: "existing", outcome: "posted_existing", material_key: keyOf(n, "PCS"), material_name: n, material_unit: "PCS", quantity: 40, movement_id: record.id },
    });
    return { n, record, row, key: keyOf(n, "PCS") };
  }

  it("changes the imported quantity in place; what the file said is kept", async () => {
    const c = await imported("import qty");
    await save(opening(c.key, c.record.id, "4"));
    assert.deepEqual(await figures(c.key), [0, 0, 4, 8]);
    const row = await prisma.opening_stock_import_rows.findUniqueOrThrow({ where: { id: c.row.id } });
    assert.deepEqual([Number(row.quantity), row.source_quantity, row.reversed_at], [4, "40", null]);
    assert.equal(await prisma.offline_inventory_movements.count({ where: { manual_material_name: c.n } }), 1);
  });

  it("changes quantity and cost together, and 0 marks the import row reversed", async () => {
    const c = await imported("import zero");
    await save(opening(c.key, c.record.id, "4", "3"));
    assert.deepEqual(await figures(c.key), [0, 0, 4, 12]);
    await save(opening(c.key, c.record.id, "0"));
    const row = await prisma.opening_stock_import_rows.findUniqueOrThrow({ where: { id: c.row.id } });
    assert.ok(row.reversed_at);
    assert.equal(row.reversal_note, reason);
    assert.equal((await figures(c.key))![2], 0);
  });
});

describe("Roles", () => {
  it("Data Entry and the Manager cannot preview, save, open the page, archive or restore; nothing changes", async () => {
    const c = await reported("roles");
    const inputs: CorrectionInput[] = [undo(c.pcs, c.accidental.id), toUnit(c.pcs, "LITER"), combine(c.pcs, c.nos, "same_quantity"), opening(c.pcs, c.accidental.id, "1")];
    const p = await preview(inputs[0]);
    for (const slug of ["maintenance_data_entry", "maintenance_manager"] as const) {
      const ctx = await as(slug);
      for (const input of inputs) {
        for (const r of [await actions.previewInventoryCorrectionAction(input), await actions.applyInventoryCorrectionAction(input, { submissionId: randomUUID(), token: p.token, acknowledged: true })]) {
          assert.deepEqual([r.ok, r.ok ? "" : r.error], [false, CORRECTION_FORBIDDEN], `${slug} ${input.kind}`);
        }
      }
      assert.deepEqual(await actions.searchCombineCandidatesAction(c.n), [], slug);
      await assert.rejects(getCorrectionPage(ctx, c.pcs), slug);
      await assert.rejects(master.previewMaterialRemoval(ctx, [c.nos]), slug);
      await assert.rejects(master.executeMaterialRemoval(ctx, [{ key: c.nos, expectedOutcome: "archive" }], reason), slug);
      await assert.rejects(master.restoreArchivedMaterial(ctx, c.nos), slug);
    }
    await as("super_admin");
    assert.deepEqual(await figures(c.pcs), [30, 15, 15, 105]);
  });

  it("Super Admin: stocked is blocked, zero with history is archived and restored, unused is deleted", async () => {
    const c = await reported("removal");
    assert.equal((await master.previewMaterialRemoval(admin, [c.pcs]))[0].outcome, "blocked");
    const forced = await master.executeMaterialRemoval(admin, [{ key: c.pcs, expectedOutcome: "delete" }], reason);
    assert.notEqual(forced[0].status, "deleted");
    assert.deepEqual(await figures(c.pcs), [30, 15, 15, 105]);
    await save(undo(c.pcs, c.accidental.id));
    assert.equal((await master.executeMaterialRemoval(admin, [{ key: c.pcs, expectedOutcome: "archive" }], reason))[0].status, "archived");
    assert.equal(await figures(c.pcs), null);
    assert.equal(await jobCost(c.wo), 105, "archiving keeps the Job Card cost");
    await master.restoreArchivedMaterial(admin, c.pcs);
    assert.deepEqual(await figures(c.pcs), [15, 15, 0, 0]);

    const unused = name("never used");
    await move("OPENING_STOCK", unused, "PCS", 0);
    for (const none of [null, "", "  x "]) {
      await assert.rejects(master.executeMaterialRemoval(admin, [{ key: keyOf(unused, "PCS"), expectedOutcome: "delete" }], none), /Write why this material/);
    }
    assert.deepEqual(await figures(keyOf(unused, "PCS")), [0, 0, 0, 0], "refused without a reason");
    assert.equal((await master.executeMaterialRemoval(admin, [{ key: keyOf(unused, "PCS"), expectedOutcome: "delete" }], reason))[0].status, "deleted");
    assert.equal(await prisma.audit_logs.count({ where: { action: "offline_inventory.material_deleted", summary: { contains: unused } } }), 1);
  });
});
