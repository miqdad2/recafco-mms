// Total Job Card Cost — labor + inventory-issued material + indirect — is the
// same number on the Job Card print, Closure Review, Cost Reports, its Excel
// export and the shared bulk totals (Job Cards list, asset history print,
// Finance Reports). REAL, DISPOSABLE PostgreSQL database only: refuses to run
// unless DATABASE_URL names a database ending in "_test".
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

const ExcelJS = (await import("exceljs")).default;
const { prisma } = await import("@/lib/db/prisma");
const { requireUser } = await import("@/lib/auth/context");
const corrections = await import("@/lib/backend/work-orders/work-time-corrections");
const hours = await import("@/lib/backend/work-orders/manager-work-hours");
const { getJobCardCostSummary, getJobCardCostTotalsBulk } = await import("@/lib/work-orders/job-card-cost-summary");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const { getCostReport } = await import("@/lib/reports/data");
const { getClosureReviewDetailAction } = await import("@/app/actions/closure-requests");
const { GET: exportRoute } = await import("@/app/api/exports/[kind]/route");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `TJC-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
const workerIds: string[] = [];
const movementIds: string[] = [];
const DATE = "2032-03-10"; // a date no other data uses
const RANGE = { dateFrom: "2032-03-01", dateTo: "2032-03-31" };
let dataEntryId = "";
let originalIndirect: { amount: unknown; note: string | null } | null = null;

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

const day = (offset: number) => new Date(Date.now() + 3 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);
const manual = (assignmentId: string, actualHours: string, offset: number) => ({
  startDate: day(offset), startTime: "", endDate: day(offset), endTime: "", actualHours, reason: "", submissionId: randomUUID(), workerAssignmentId: assignmentId,
});

async function jobCard(opts: { status?: string; legacyMaterial?: number } = {}) {
  const wo = await prisma.work_orders.create({
    data: {
      ordered_by: RUN, created_by: dataEntryId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal",
      status: opts.status ?? "In Progress", date_of_order: new Date(`${DATE}T00:00:00Z`), total_material_cost: opts.legacyMaterial ?? 0,
    },
  });
  workOrderIds.push(wo.id);
  return wo;
}
async function assign(workOrderId: string, role: string, rate: number) {
  const w = await prisma.workerProfile.create({ data: { name: `${RUN} ${role} ${workerIds.length}`, worker_type: role, hourly_rate: 99 }, select: { id: true } });
  workerIds.push(w.id);
  return prisma.workOrderWorkerAssignment.create({ data: { work_order_id: workOrderId, worker_id: w.id, worker_role: role, hourly_rate_snapshot: rate, status: "active" } });
}
async function requireMaterial(workOrderId: string, name: string, qty: number) {
  return prisma.workOrderRequiredPart.create({ data: { work_order_id: workOrderId, description: name, quantity_required: qty, unit_of_measure: "PCS" } });
}
async function movement(type: "RECEIVED" | "ISSUED", name: string, qty: number, opts: { unitCost?: number; workOrderId?: string; daysAgo?: number } = {}) {
  const m = await prisma.offline_inventory_movements.create({
    data: {
      movement_type: type, movement_date: new Date(Date.now() - (opts.daysAgo ?? 0) * 86_400_000), manual_material_name: name, quantity: qty, unit: "PCS",
      unit_cost: opts.unitCost ?? null, total_cost: opts.unitCost !== undefined ? qty * opts.unitCost : null,
      related_work_order_id: opts.workOrderId ?? null, created_by: dataEntryId,
    },
  });
  movementIds.push(m.id);
  return m;
}
async function exportRows(kind: string) {
  const res = await exportRoute(new Request(`http://localhost/api/exports/${kind}?dateFrom=${RANGE.dateFrom}&dateTo=${RANGE.dateTo}`), { params: Promise.resolve({ kind }) });
  assert.equal(res.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as unknown as ArrayBuffer);
  const rows: string[][] = [];
  wb.worksheets[0].eachRow((row) => rows.push((row.values as unknown[]).slice(1).map((v) => (v === null || v === undefined ? "" : String(v)))));
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

describe("Total Job Card Cost across print, Closure Review, Cost Reports and exports (disposable DB)", () => {
  let manager: Ctx;
  let dataEntry: Ctx;
  const mat = { a: `${RUN} Filter A`, b: `${RUN} Oil B`, c: `${RUN} Unpriced C`, other: `${RUN} Not Required D` };
  const card: Record<string, string> = {};

  before(async () => {
    dataEntry = await signInAs("maintenance_data_entry");
    dataEntryId = dataEntry.userId;
    manager = await signInAs("maintenance_manager");
    const settings = await prisma.app_settings.findFirst({ select: { id: true, job_card_indirect_cost: true, job_card_indirect_cost_note: true } });
    assert.ok(settings, "app_settings row required");
    originalIndirect = { amount: settings.job_card_indirect_cost, note: settings.job_card_indirect_cost_note };
    await prisma.app_settings.update({ where: { id: settings.id }, data: { job_card_indirect_cost: 2 } });
  });

  after(async () => {
    const settings = await prisma.app_settings.findFirst({ select: { id: true } });
    if (settings && originalIndirect) {
      await prisma.app_settings.update({ where: { id: settings.id }, data: { job_card_indirect_cost: originalIndirect.amount as number, job_card_indirect_cost_note: originalIndirect.note } });
    }
    if (movementIds.length) await prisma.offline_inventory_movements.deleteMany({ where: { id: { in: movementIds } } });
    if (workOrderIds.length) {
      const w = { work_order_id: { in: workOrderIds } };
      await prisma.workSessionTimeCorrection.deleteMany({ where: w });
      await prisma.workOrderWorkSession.deleteMany({ where: w });
      await prisma.workOrderWorkerAssignment.deleteMany({ where: w });
      await prisma.workOrderRequiredPart.deleteMany({ where: w });
      await prisma.audit_logs.deleteMany({ where: { entity_id: { in: workOrderIds } } });
      await prisma.notifications.deleteMany({ where: { entity_id: { in: workOrderIds } } }).catch(() => {});
      await prisma.work_orders.deleteMany({ where: { id: { in: workOrderIds } } });
    }
    if (workerIds.length) await prisma.workerProfile.deleteMany({ where: { id: { in: workerIds } } });
    if (sessionIds.length) await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("brief example: 13.250 labor + 8.500 issued material + 2.000 indirect = 23.750 everywhere", async () => {
    const wo = await jobCard();
    card.brief = wo.id;
    const [sup, tech, helper] = [await assign(wo.id, "Supervisor", 2.5), await assign(wo.id, "Technician", 1.75), await assign(wo.id, "Helper/Labor", 0.75)];
    const supEntry = await corrections.recordManualWorkTime(dataEntry, manual(sup.id, "3", -3));
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: sup.id, submissionId: randomUUID(), expectedTotalMinutes: 180, changes: [{ sessionId: supEntry.sessionId, minutes: 120, expectedMinutes: 180 }], add: null });
    await corrections.recordManualWorkTime(dataEntry, manual(tech.id, "3", -4));
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: helper.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-2), minutes: 240 } });

    // Material A: received at 1.500 then at 2.000 (last known 2.000); 2 issued = 4.000.
    // Material B: received at 0.750; issued 4 + 2 (two issues) = 6 × 0.750 = 4.500.
    await requireMaterial(wo.id, mat.a, 2);
    await requireMaterial(wo.id, mat.b, 6);
    await movement("RECEIVED", mat.a, 10, { unitCost: 1.5, daysAgo: 10 });
    await movement("RECEIVED", mat.a, 10, { unitCost: 2, daysAgo: 5 });
    await movement("RECEIVED", mat.b, 20, { unitCost: 0.75, daysAgo: 10 });
    await movement("ISSUED", mat.a, 2, { workOrderId: wo.id });
    await movement("ISSUED", mat.b, 4, { workOrderId: wo.id });
    await movement("ISSUED", mat.b, 2, { workOrderId: wo.id });
    // A reversed (soft-deleted) issue counts nowhere.
    const reversed = await movement("ISSUED", mat.b, 5, { workOrderId: wo.id });
    await prisma.offline_inventory_movements.update({ where: { id: reversed.id }, data: { deleted_at: new Date() } });
    // An issue tagged to this Job Card for a material it does not require is
    // not part of the Job Card's material (same rule as the print).
    await movement("RECEIVED", mat.other, 5, { unitCost: 10, daysAgo: 3 });
    await movement("ISSUED", mat.other, 1, { workOrderId: wo.id });

    const fulfillment = await getMaterialFulfillmentForWorkOrder(prisma, wo.id);
    const print = await getJobCardCostSummary(manager, wo.id, fulfillment);
    assert.ok(print);
    assert.equal(print.directLaborCostTotal, 13.25);
    assert.equal(print.materialCostTotal, 8.5);
    assert.equal(print.jobCardIndirectCost, 2);
    assert.equal(print.grandTotalJobCost, 23.75);
    assert.equal(print.workers.find((w) => w.role === "Supervisor")!.directLaborCost, 5);

    await signInAs("maintenance_manager");
    const review = await getClosureReviewDetailAction(wo.id);
    assert.ok(review);
    assert.equal(review.directLaborCostTotal, 13.25);
    assert.equal(review.materialCostTotal, 8.5);
    assert.equal(review.grandTotalJobCost, 23.75);

    const bulk = (await getJobCardCostTotalsBulk([{ id: wo.id, total_labor_cost: 0, total_material_cost: 0 }])).get(wo.id)!;
    assert.deepEqual(
      [bulk.laborCost, bulk.inventoryMaterialCost, bulk.materialCost, bulk.indirectCost, bulk.totalCost, bulk.unpricedMaterialLines],
      [13.25, 8.5, 8.5, 2, 23.75, 0]
    );

    const report = await getCostReport(RANGE);
    const row = report.rows.find((r) => r.id === wo.id)!;
    assert.deepEqual(
      [row.worker_labor_hours, row.labor_cost, row.inventory_material_cost, row.material_cost, row.indirect_cost, row.total_cost],
      ["9.00", "13.250", "8.500", "8.500", "2.000", "23.750"]
    );

    await signInAs("maintenance_manager");
    const xlRow = (await exportRows("costs")).find((r) => r["Work Order Number"] === String(wo.work_order_number ?? "") && r["Total Job Card Cost"] === "23.750");
    assert.ok(xlRow, "export carries the same figures as the screen");
    assert.equal(xlRow["Inventory Issued Materials Cost"], "8.500");
    assert.equal(xlRow["Worker Hours"], "9.00");
    assert.equal(xlRow["Total Direct Labor Cost"], "13.250");
    assert.equal(xlRow["Indirect Cost"], "2.000");
  });

  it("an issue with no stored price (made before issue prices were stored) is priced at the last known unit cost — print and reports move together", async () => {
    // Issues here are inserted without a stored price, like every issue made
    // before 20261223 (new issues keep their price — issue-pricing test). A newer
    // receipt price changes the priced value of an earlier issue, identically
    // on the print and in the reports.
    await movement("RECEIVED", mat.a, 1, { unitCost: 3, daysAgo: 0 });
    const fulfillment = await getMaterialFulfillmentForWorkOrder(prisma, card.brief);
    const print = (await getJobCardCostSummary(manager, card.brief, fulfillment))!;
    const bulk = (await getJobCardCostTotalsBulk([{ id: card.brief, total_labor_cost: 0, total_material_cost: 0 }])).get(card.brief)!;
    assert.equal(print.materialCostTotal, 10.5, "2 × 3.000 + 6 × 0.750");
    assert.equal(bulk.inventoryMaterialCost, print.materialCostTotal);
    assert.equal(bulk.totalCost, print.grandTotalJobCost);
  });

  it("unpriced issue, old material lines, both sources, no materials, 0-rate Supervisor, Closed card", async () => {
    // Unpriced issue: counted as issued, left out of the total, flagged.
    const unpriced = await jobCard();
    await requireMaterial(unpriced.id, mat.c, 1);
    await movement("RECEIVED", mat.c, 3, { daysAgo: 2 });
    await movement("ISSUED", mat.c, 1, { workOrderId: unpriced.id });
    // Old material lines only (former form): counted.
    const legacy = await jobCard({ legacyMaterial: 5 });
    // Old lines + issued inventory: old lines shown, not added, flagged.
    const both = await jobCard({ legacyMaterial: 5 });
    await requireMaterial(both.id, mat.b, 2);
    await movement("ISSUED", mat.b, 2, { workOrderId: both.id });
    // No materials, Supervisor at 0.000 with 2 h: labor 0, indirect only.
    const zeroRate = await jobCard();
    const sup = await assign(zeroRate.id, "Supervisor", 0);
    await hours.setWorkerHoursByManager(manager, { workerAssignmentId: sup.id, submissionId: randomUUID(), expectedTotalMinutes: 0, changes: [], add: { date: day(-1), minutes: 120 } });
    await prisma.work_orders.update({ where: { id: zeroRate.id }, data: { status: "Closed" } });

    const rows = [unpriced, legacy, both, zeroRate].map((w) => ({ id: w.id, total_labor_cost: w.total_labor_cost, total_material_cost: w.total_material_cost }));
    const t = await getJobCardCostTotalsBulk(rows);
    const u = t.get(unpriced.id)!;
    assert.deepEqual([u.inventoryMaterialCost, u.unpricedMaterialLines, u.totalCost], [0, 1, 2]);
    const l = t.get(legacy.id)!;
    assert.deepEqual([l.materialCost, l.materialNeedsReview, l.totalCost], [5, false, 7]);
    const b = t.get(both.id)!;
    assert.deepEqual([b.inventoryMaterialCost, b.legacyMaterialLinesCost, b.materialCost, b.materialNeedsReview, b.totalCost], [1.5, 5, 1.5, true, 3.5]);
    const z = t.get(zeroRate.id)!;
    assert.equal(z.workerLaborHours, 2, "the 0-rate Supervisor's hours are counted");
    assert.equal(z.laborCost, 0);
    assert.equal(z.totalCost, 2, "Closed card: indirect only");

    // Reports agree with the bulk totals, and nothing stored changed.
    const report = await getCostReport(RANGE);
    for (const w of [unpriced, legacy, both, zeroRate]) {
      assert.equal(Number(report.rows.find((r) => r.id === w.id)!.total_cost), t.get(w.id)!.totalCost);
    }
    assert.ok(report.stats.materialReviewCount >= 1);
    assert.ok(report.stats.unpricedMaterialLines >= 1);
    const stored = await prisma.work_orders.findMany({ where: { id: { in: [legacy.id, both.id] } }, select: { total_material_cost: true, total_labor_cost: true } });
    assert.deepEqual(stored.map((s) => Number(s.total_material_cost)).sort(), [5, 5]);
  });

  it("a user without cost permission gets no cost columns in the Work Orders export and is refused the cost export", async () => {
    const de = await signInAs("maintenance_data_entry");
    assert.ok(de);
    const res = await exportRoute(new Request(`http://localhost/api/exports/costs?dateFrom=${RANGE.dateFrom}&dateTo=${RANGE.dateTo}`), { params: Promise.resolve({ kind: "costs" }) });
    assert.ok([403].includes(res.status), `cost export refused (got ${res.status})`);
    const wo = await exportRoute(new Request(`http://localhost/api/exports/work-orders?dateFrom=${RANGE.dateFrom}&dateTo=${RANGE.dateTo}`), { params: Promise.resolve({ kind: "work-orders" }) });
    if (wo.status === 200) {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(await wo.arrayBuffer()) as unknown as ArrayBuffer);
      const head = ((wb.worksheets[0].getRow(1).values as unknown[]) ?? []).slice(1).map(String);
      assert.equal(head.some((h) => /cost|total|price/i.test(h)), false, `no cost columns: ${head.join(", ")}`);
    } else {
      assert.equal(wo.status, 403);
    }
  });
});
