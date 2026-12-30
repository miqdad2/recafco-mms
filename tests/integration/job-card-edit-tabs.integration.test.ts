// Edit Job Card (tabbed) — the save action against a REAL, DISPOSABLE
// PostgreSQL database: Job Details, dates, Inventory lines edited in place,
// manual material / outside service prices, issued-material protection, the
// open Materials Request lock, stale saves, and no stock movement ever.
// Refuses to run unless DATABASE_URL names a database ending in "_test".
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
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
const { saveJobCardEditAction } = await import("@/app/actions/maintenance");

const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `JCE-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
let creatorId = "";

async function signInAs(slug: string) {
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

async function jobCard(status = "In Progress") {
  const wo = await prisma.work_orders.create({
    data: { ordered_by: RUN, created_by: creatorId, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status, date_of_order: new Date("2026-12-20T00:00:00Z"), job_card_start_date: new Date("2026-12-20T00:00:00Z") },
  });
  workOrderIds.push(wo.id);
  return wo;
}
const mat = (s: string) => `${RUN} ${s}`;
async function receive(name: string, qty: number) {
  return prisma.offline_inventory_movements.create({
    data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: name, quantity: qty, unit: "PCS", created_by: creatorId },
  });
}
async function line(workOrderId: string, name: string, qty: number, price: number | null) {
  return prisma.workOrderRequiredPart.create({
    data: { work_order_id: workOrderId, description: name, quantity_required: qty, unit_of_measure: "PCS", inventory_material_key: `manual:${name.toLowerCase()}|pcs`, estimated_unit_cost: price },
  });
}

type Fields = Record<string, string>;
async function save(workOrderId: string, fields: Fields) {
  const wo = await prisma.work_orders.findUniqueOrThrow({ where: { id: workOrderId } });
  const f = new FormData();
  const base: Fields = {
    id: workOrderId, edit_version: wo.updated_at.toISOString(), ordered_by: wo.ordered_by ?? RUN, date_of_order: "2026-12-20",
    maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", job_card_start_date: "2026-12-20",
  };
  for (const [k, v] of Object.entries({ ...base, ...fields })) f.set(k, v);
  try {
    return await saveJobCardEditAction(null, f);
  } catch (error) {
    if (String((error as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT")) return { redirected: true as const };
    throw error;
  }
}
const movementCount = () => prisma.offline_inventory_movements.count({ where: { manual_material_name: { startsWith: RUN } } });

describe("Edit Job Card tabs — save (disposable DB)", () => {
  before(async () => {
    const de = await signInAs("maintenance_data_entry");
    creatorId = de.userId;
  });

  after(async () => {
    await prisma.offline_inventory_movements.deleteMany({ where: { manual_material_name: { startsWith: RUN } } });
    if (workOrderIds.length) {
      await prisma.workOrderRequiredPart.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
      await prisma.parts_requests.deleteMany({ where: { work_order_id: { in: workOrderIds } } }).catch(() => {});
      await prisma.audit_logs.deleteMany({ where: { entity_id: { in: workOrderIds } } }).catch(() => {});
      await prisma.notifications.deleteMany({ where: { entity_id: { in: workOrderIds } } }).catch(() => {});
      await prisma.work_orders.deleteMany({ where: { id: { in: workOrderIds } } });
    }
    if (sessionIds.length) await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("Job Details and dates: saved; an optional date can be cleared and stays empty; nothing else is filled in", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    const r = await save(wo.id, { operator_complaint: "Leaking hose", job_location: "Bay 2", job_card_start_date: "", next_service_date: "" });
    assert.deepEqual(r, { redirected: true });
    const after = await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } });
    assert.equal(after.operator_complaint, "Leaking hose");
    assert.equal(after.job_location, "Bay 2");
    assert.equal(after.job_card_start_date, null, "cleared and not refilled");
    assert.equal(after.job_card_opened_at, null);
    assert.equal(after.job_card_end_date, null);
  });

  it("Inventory lines: price corrected in place (same id), blank = unknown, 0 kept; a material added from Inventory", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    await receive(mat("Filter"), 10);
    await receive(mat("Belt"), 5);
    const a = await line(wo.id, mat("Filter"), 2, 1.5);
    const before = await movementCount();
    const r = await save(wo.id, {
      inv_req_present: "1", inv_req_price_present: "1",
      inv_req_id_0: a.id, inv_req_description_0: a.description, inv_req_unit_0: "PCS", inv_req_qty_0: "3", inv_req_price_0: "1.750", inv_req_notes_0: "spare",
      inv_req_key_1: `manual:${mat("Belt").toLowerCase()}|pcs`, inv_req_description_1: mat("Belt"), inv_req_qty_1: "1", inv_req_price_1: "0",
    });
    assert.deepEqual(r, { redirected: true }, JSON.stringify(r));
    const lines = await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: wo.id }, orderBy: { created_at: "asc" } });
    assert.equal(lines.length, 2);
    assert.equal(lines[0].id, a.id, "same line kept (price history stays linked)");
    assert.deepEqual([Number(lines[0].quantity_required), Number(lines[0].estimated_unit_cost), lines[0].notes], [3, 1.75, "spare"]);
    assert.deepEqual([lines[1].description, Number(lines[1].quantity_required), Number(lines[1].estimated_unit_cost), lines[1].entry_type], [mat("Belt"), 1, 0, "inventory"]);
    // Blank price → unknown.
    const r2 = await save(wo.id, {
      inv_req_present: "1", inv_req_price_present: "1",
      inv_req_id_0: a.id, inv_req_qty_0: "3", inv_req_price_0: "", inv_req_notes_0: "spare",
      inv_req_id_1: lines[1].id, inv_req_qty_1: "1", inv_req_price_1: "0",
    });
    assert.deepEqual(r2, { redirected: true });
    assert.equal((await prisma.workOrderRequiredPart.findUniqueOrThrow({ where: { id: a.id } })).estimated_unit_cost, null);
    assert.equal(await movementCount(), before, "no stock movement created");
  });

  it("issued material: cannot be removed or lowered below the issued quantity; its price can change; a saved issue price is kept", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    await receive(mat("Pump"), 10);
    const l = await line(wo.id, mat("Pump"), 4, 2);
    const issue = await prisma.offline_inventory_movements.create({
      data: { movement_type: "ISSUED", movement_date: new Date(), manual_material_name: mat("Pump"), quantity: 3, unit: "PCS", related_work_order_id: wo.id, unit_cost: 2.2, total_cost: 6.6, unit_cost_source: "manual", created_by: creatorId },
    });
    const removed = await save(wo.id, { inv_req_present: "1" });
    assert.match(String((removed as { error?: string }).error), /issued from stock, so it cannot be removed/);
    const lowered = await save(wo.id, { inv_req_present: "1", inv_req_id_0: l.id, inv_req_qty_0: "2" });
    assert.match(String((lowered as { error?: string }).error), /already has 3 .* issued, so the quantity cannot be/);
    assert.equal(Number((await prisma.workOrderRequiredPart.findUniqueOrThrow({ where: { id: l.id } })).quantity_required), 4, "refused edit changed nothing");
    const priced = await save(wo.id, { inv_req_present: "1", inv_req_price_present: "1", inv_req_id_0: l.id, inv_req_qty_0: "5", inv_req_price_0: "2.500" });
    assert.deepEqual(priced, { redirected: true });
    const after = await prisma.workOrderRequiredPart.findUniqueOrThrow({ where: { id: l.id } });
    assert.deepEqual([Number(after.quantity_required), Number(after.estimated_unit_cost)], [5, 2.5]);
    const issueAfter = await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: issue.id } });
    assert.deepEqual([Number(issueAfter.quantity), Number(issueAfter.unit_cost), issueAfter.unit_cost_source], [3, 2.2, "manual"], "issue and its price untouched");
  });

  it("manual materials / outside services: price added on a new line and corrected on a kept line", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    const r = await save(wo.id, {
      manual_req_present: "1", manual_req_price_present: "1",
      manual_req_description_0: "Starter motor repair", manual_req_quantity_0: "1", manual_req_unit_0: "SERVICE", manual_req_price_0: "35.000",
    });
    assert.deepEqual(r, { redirected: true }, JSON.stringify(r));
    const m = await prisma.workOrderRequiredPart.findFirstOrThrow({ where: { work_order_id: wo.id, entry_type: "manual" } });
    assert.equal(Number(m.estimated_unit_cost), 35);
    const r2 = await save(wo.id, {
      manual_req_present: "1", manual_req_price_present: "1",
      manual_req_id_0: m.id, manual_req_description_0: "Starter motor repair", manual_req_quantity_0: "1", manual_req_unit_0: "SERVICE", manual_req_price_0: "32.500",
    });
    assert.deepEqual(r2, { redirected: true });
    const m2 = await prisma.workOrderRequiredPart.findUniqueOrThrow({ where: { id: m.id } });
    assert.equal(Number(m2.estimated_unit_cost), 32.5, "same line, new price");
    assert.equal(m2.confirmed_unit_cost, null, "the Manager's confirmed cost is never written here");
  });

  it("an approved Materials Request locks adding / removing / quantity, but prices still save", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    await receive(mat("Gasket"), 10);
    const l = await line(wo.id, mat("Gasket"), 2, null);
    await prisma.parts_requests.create({ data: { work_order_id: wo.id, status: "Approved", requested_by: creatorId, created_by: creatorId, updated_by: creatorId } });
    const qty = await save(wo.id, { inv_req_present: "1", inv_req_id_0: l.id, inv_req_qty_0: "3" });
    assert.match(String((qty as { error?: string }).error), /is approved\. Ask your Manager to return it/);
    const price = await save(wo.id, { inv_req_present: "1", inv_req_price_present: "1", inv_req_id_0: l.id, inv_req_qty_0: "2", inv_req_price_0: "4.000" });
    assert.deepEqual(price, { redirected: true });
    assert.equal(Number((await prisma.workOrderRequiredPart.findUniqueOrThrow({ where: { id: l.id } })).estimated_unit_cost), 4);
  });

  it("a save over a newer version is refused; a Closure Requested Job Card cannot be edited", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    const f = new FormData();
    for (const [k, v] of Object.entries({ id: wo.id, edit_version: "2020-01-01T00:00:00.000Z", ordered_by: RUN, date_of_order: "2026-12-20", maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", operator_complaint: "Overwrite?" })) f.set(k, v);
    const stale = await saveJobCardEditAction(null, f);
    assert.match(String(stale?.error), /Someone else saved this Job Card/);
    assert.notEqual((await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).operator_complaint, "Overwrite?");
    const requested = await jobCard("Closure Requested");
    const r = await save(requested.id, { operator_complaint: "late edit" });
    assert.ok("redirected" in (r ?? {}), "redirected away (not editable)");
    assert.notEqual((await prisma.work_orders.findUniqueOrThrow({ where: { id: requested.id } })).operator_complaint, "late edit");
  });
});
