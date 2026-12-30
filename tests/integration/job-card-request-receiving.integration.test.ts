// Receiving a Job Card Materials Request goes to the linked Inventory item, in
// its stock unit, once — through the real services.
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
const { createJobCardFromForm } = await import("@/lib/backend/work-orders/job-card-creation");
const { approvePartsRequest, createPartsRequest, issueMaterials } = await import("@/lib/backend/parts-requests/service");
const phase4 = await import("@/app/actions/phase4");
const { getOfflineInventoryBalance } = await import("@/lib/store/offline-inventory-data");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
type Item = Parameters<typeof createPartsRequest>[1]["items"][number];
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `RCV${`${Date.now()}`.slice(-8)}`;
const sessionIds: string[] = [];
let de: Ctx;
let manager: Ctx;
let assetId = "";

async function signIn(slug: string): Promise<Ctx> {
  const user = await prisma.auth_users.findFirstOrThrow({ where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } }, select: { id: true, profile_id: true } });
  const token = randomBytes(32).toString("hex");
  const s = await prisma.auth_sessions.create({
    data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) },
    select: { id: true },
  });
  sessionIds.push(s.id);
  g.__TEST_SESSION_TOKEN = token;
  return requireUser();
}

const key = (name: string, unit: string) => `manual:${name.toLowerCase()}|${unit.toLowerCase()}`;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** An Inventory item with 5 on hand at 7.000 and an Item Code. */
async function material(label: string, unit = "Nos", extra: Record<string, unknown> = {}) {
  const name = `${RUN} ${label}`;
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "OPENING_STOCK", movement_date: new Date("2026-12-01"), manual_material_name: name, manual_part_number: `PN-${label}`, category: "Other", quantity: 5, unit, unit_cost: 7, total_cost: 35, created_by: de.userId },
  });
  await prisma.inventory_material_settings.create({ data: { manual_material_name: name, unit, item_code: `${RUN}-${label}`.slice(0, 40), created_by: de.userId, ...extra } });
  return { name, unit, key: key(name, unit) };
}

/** An open Job Card; it lists no materials, like JOB/0007. */
async function jobCard() {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ intent: "submit_for_approval", asset_id: assetId, ordered_by: RUN, date_of_order: "2026-12-29", maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", operator_complaint: RUN, req_parts_inventory_first: "1" })) fd.set(k, v);
  const jc = await createJobCardFromForm(de, fd, { submissionId: randomUUID(), correlationId: randomUUID(), route: "test" });
  assert.ok(jc.ok, JSON.stringify(jc));
  return jc.jobCard.id;
}

/** A request on an open Job Card, approved by the Manager: nothing can be received before that. */
async function request(workOrderId: string, line: Partial<Item> & { description: string; quantity_requested: number }) {
  const r = await createPartsRequest(de, {
    workOrderId,
    remarks: RUN,
    items: [{ part_id: null, part_number: null, ss_rec_code: null, unit_price: null, remarks: null, unit: null, inventory_material_key: null, purchase_unit: null, conversion_quantity: null, entered_unit_price: null, price_basis: null, ...line } as Item],
  });
  const item = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: r.partsRequestId }, select: { id: true } });
  await assert.rejects(issueMaterials(de, { partsRequestId: r.partsRequestId, items: [{ itemId: item.id, quantity: 1 }] }), /waiting for the Manager's approval/);
  // Some of these materials are in stock already, so the Manager gives a reason.
  const { updated_at } = await prisma.parts_requests.findUniqueOrThrow({ where: { id: r.partsRequestId }, select: { updated_at: true } });
  await approvePartsRequest(manager, { partsRequestId: r.partsRequestId, expectedVersion: updated_at.toISOString(), quantities: [{ itemId: item.id, outstanding: line.quantity_requested }], comments: "Another delivery is coming." });
  return { id: r.partsRequestId, itemId: item.id, receive: (quantity: number) => issueMaterials(de, { partsRequestId: r.partsRequestId, items: [{ itemId: item.id, quantity }] }) };
}

const requiredLine = (workOrderId: string, description: string, unit: string, extra: Record<string, unknown> = {}) =>
  prisma.workOrderRequiredPart.create({ data: { work_order_id: workOrderId, description, unit_of_measure: unit, quantity_required: 1, created_by: de.userId, ...extra } as never });

const rows = async (name: string) => (await getOfflineInventoryBalance()).balanceItems.filter((b) => b.display_name.toLowerCase() === name.toLowerCase());
const receipts = (name: string) => prisma.offline_inventory_movements.findMany({ where: { manual_material_name: { equals: name, mode: "insensitive" }, movement_type: "RECEIVED", deleted_at: null } });

async function assertOneItem(m: { name: string; unit: string }, balance: number, label: string) {
  const found = await rows(m.name);
  assert.deepEqual(found.map((f) => [f.unit, f.balance, f.item_code, num(f.last_unit_cost)]), [[m.unit, balance, `${RUN}-${label}`, 7]]);
}
async function assertRefused(run: () => Promise<unknown>, name: string, message: RegExp) {
  await assert.rejects(run, (e: Error) => message.test(e.message) && /Nothing was received/.test(e.message));
  assert.equal((await receipts(name)).length, 0);
}

before(async () => {
  manager = await signIn("maintenance_manager");
  de = await signIn("maintenance_data_entry");
  assetId = (await prisma.assets.findFirstOrThrow({ where: { deleted_at: null }, select: { id: true } })).id;
});
after(async () => {
  await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
  await prisma.$disconnect();
});

describe("receiving a Job Card Materials Request", () => {
  it("PR/0071: 15 Nos goes to the linked coded item once, with no PCS duplicate and the same cost", async () => {
    const m = await material("light");
    const r = await request(await jobCard(), { description: m.name, quantity_requested: 15, unit: "Nos", inventory_material_key: m.key });
    await r.receive(15);
    await assertOneItem(m, 20, "light");
    const [movement, ...more] = await receipts(m.name);
    assert.equal(more.length, 0);
    assert.deepEqual([num(movement.quantity), movement.unit, movement.manual_part_number, movement.parts_request_id, num(movement.unit_cost)], [15, "Nos", "PN-light", r.id, null]);
    assert.equal((await prisma.parts_requests.findUniqueOrThrow({ where: { id: r.id } })).status, "Issued");
  });

  it("does not take the unit of another Job Card line with the same name", async () => {
    const m = await material("samename");
    const wo = await jobCard();
    await requiredLine(wo, m.name, "PCS");
    await (await request(wo, { description: m.name, quantity_requested: 2, unit: "Nos", inventory_material_key: m.key })).receive(2);
    await assertOneItem(m, 7, "samename");
  });

  it("an existing pending request without a saved unit follows its link", async () => {
    const m = await material("pending");
    const r = await request(await jobCard(), { description: m.name, quantity_requested: 4, unit: "Nos", inventory_material_key: m.key });
    await prisma.parts_request_items.update({ where: { id: r.itemId }, data: { unit: null } });
    await r.receive(4);
    await assertOneItem(m, 9, "pending");
  });

  it("a request made with its Job Card follows the Job Card line's link", async () => {
    const m = await material("auto");
    const wo = await jobCard();
    await requiredLine(wo, m.name, "Nos", { inventory_material_key: m.key });
    await (await request(wo, { description: m.name, quantity_requested: 3, unit: "Nos" })).receive(3);
    await assertOneItem(m, 8, "auto");
    assert.equal((await receipts(m.name))[0].manual_part_number, "PN-auto");
  });

  it("a genuine conversion (2 BOX of 12) adds 24 stock units, not 288", async () => {
    const m = await material("box", "PCS", { purchase_unit: "BOX", conversion_quantity: 12 });
    const r = await request(await jobCard(), { description: m.name, quantity_requested: 24, unit: "PCS", inventory_material_key: m.key, purchase_unit: "BOX", conversion_quantity: 12 });
    await r.receive(24);
    await assertOneItem(m, 29, "box");
  });

  it("partial deliveries, a retry and two receipts at the same moment add the stock once", async () => {
    const m = await material("retry");
    const r = await request(await jobCard(), { description: m.name, quantity_requested: 10, unit: "Nos", inventory_material_key: m.key });
    await r.receive(4);
    await assert.rejects(() => r.receive(4));
    await assertOneItem(m, 9, "retry");
    const both = await Promise.allSettled([r.receive(10), r.receive(10)]);
    assert.equal(both.filter((b) => b.status === "fulfilled").length, 1);
    await assert.rejects(() => r.receive(10));
    await assertOneItem(m, 15, "retry");
  });

  it("a material new to Inventory is received in the request's own unit", async () => {
    const name = `${RUN} brand new`;
    await (await request(await jobCard(), { description: name, quantity_requested: 6, unit: "LITER" })).receive(6);
    assert.deepEqual((await rows(name)).map((r) => [r.unit, r.balance]), [["LITER", 6]]);
  });
});

describe("a link, unit or conversion that does not agree stops the receipt", () => {
  it("unit, conversion, name, archived and missing items", async () => {
    const wo = await jobCard();
    const change = async (label: string, data: Record<string, unknown>, message: RegExp, extra: Record<string, unknown> = {}) => {
      const m = await material(label, "Nos", extra);
      const r = await request(await jobCard(), { description: m.name, quantity_requested: 5, unit: "Nos", inventory_material_key: m.key });
      await prisma.parts_request_items.update({ where: { id: r.itemId }, data });
      await assertRefused(() => r.receive(5), m.name, message);
      assert.equal(num((await prisma.parts_request_items.findUniqueOrThrow({ where: { id: r.itemId } })).issued_quantity), 0);
    };
    await change("unit", { unit: "PCS" }, /request is in PCS, but the linked Inventory item is kept in Nos/);
    await change("half", { purchase_unit: "BOX" }, /conversion on the request is incomplete/);
    await change("same", { purchase_unit: "Nos", conversion_quantity: 3 }, /cannot be right/);
    await change("conv", { purchase_unit: "BOX", conversion_quantity: 10 }, /Inventory now says 1 BOX = 12 Nos/, { purchase_unit: "BOX", conversion_quantity: 12 });
    await change("renamed", { description: `${RUN} something else` }, /linked to a different Inventory item/);
    await change("gone", { inventory_material_key: key(`${RUN} never existed`, "Nos") }, /was not found/);
    await change("archived", {}, /archived/, { archived_at: new Date(), archived_by: de.userId });

    const none = `${RUN} no unit`;
    await assertRefused((await request(wo, { description: none, quantity_requested: 1 })).receive.bind(null, 1), none, /no Inventory item and no unit/);
  });

  it("a deleted Job Card receives nothing", async () => {
    const m = await material("deleted");
    const wo = await jobCard();
    const r = await request(wo, { description: m.name, quantity_requested: 5, unit: "Nos", inventory_material_key: m.key });
    await prisma.work_orders.update({ where: { id: wo }, data: { deleted_at: new Date() } });
    await assert.rejects(() => r.receive(5), /deleted/);
    await assertOneItem(m, 5, "deleted");
  });
});

describe("the Store Keeper", () => {
  it("has no uncounted route: the typed receipt action is gone", () => {
    assert.ok("storeIssueAction" in phase4);
    assert.ok(!("receiveMaterialFromRequestAction" in phase4));
  });

  it("receives a material new to Inventory once, through the counted receipt", async () => {
    const name = `${RUN} store keeper`;
    const r = await request(await jobCard(), { description: name, quantity_requested: 15, unit: "Nos" });
    const store = await signIn("store_keeper");
    const receive = () => issueMaterials(store, { partsRequestId: r.id, items: [{ itemId: r.itemId, quantity: 15 }] });
    await receive();
    await assert.rejects(receive);
    await assert.rejects(() => r.receive(15));
    assert.deepEqual((await receipts(name)).map((x) => [num(x.quantity), x.unit, x.parts_request_id]), [[15, "Nos", r.id]]);
    assert.equal(num((await prisma.parts_request_items.findUniqueOrThrow({ where: { id: r.itemId } })).issued_quantity), 15);
  });
});
