// Price rights for stock issues, standalone Materials Requests and receiving
// — REAL, DISPOSABLE PostgreSQL database only ("_test"). The switches it turns
// are put back at the end.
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
const { setMaterialPriceRight, getMaterialPriceSettings } = await import("@/lib/backend/material-prices/permissions");
const { issueOfflineMaterialAction } = await import("@/app/actions/offline-inventory");
const { processJobCardMaterialsAction, getJobCardMaterialsModalDataAction } = await import("@/app/actions/daily-activity-materials");
const general = await import("@/lib/backend/general-inventory-requests/service");
const generalActions = await import("@/app/actions/general-inventory-requests");
const creation = await import("@/lib/backend/work-orders/job-card-creation");
const { buildBalanceKey, getOfflineInventoryBalance } = await import("@/lib/store/offline-inventory-data");
const { getJobCardCostTotalsBulk } = await import("@/lib/work-orders/job-card-cost-summary");
const { MATERIAL_PRICE_RIGHTS, MATERIAL_PRICE_ROLES, isMaterialPriceRightAvailable, PRICE_PERMISSION_CHANGED_MESSAGE: CHANGED } = await import("@/lib/permissions/material-prices");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `MPI-${Date.now()}`;
const DE = "maintenance_data_entry";
const MM = "maintenance_manager";
const tokens = new Map<string, string>();
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
let admin: Ctx;
let assetId = "";
let original: Awaited<ReturnType<typeof getMaterialPriceSettings>>["settings"];
let outside = "";
let seq = 0;

async function signInAs(slug: string): Promise<Ctx> {
  if (!tokens.has(slug)) {
    const user = await prisma.auth_users.findFirst({ where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } }, select: { id: true, profile_id: true } });
    assert.ok(user, `an active ${slug} account is required`);
    const token = randomBytes(32).toString("hex");
    const s = await prisma.auth_sessions.create({ data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) } });
    sessionIds.push(s.id);
    tokens.set(slug, token);
  }
  g.__TEST_SESSION_TOKEN = tokens.get(slug);
  return requireUser();
}
const set = (role: string, right: string, enabled: boolean) => setMaterialPriceRight(admin, { role, right, enabled });
async function all(enabled: boolean) {
  for (const role of MATERIAL_PRICE_ROLES) for (const right of MATERIAL_PRICE_RIGHTS) if (isMaterialPriceRightAvailable(role, right)) await set(role, right, enabled);
}
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

async function material(cost: number | null = 1) {
  const name = `${RUN} M${++seq}`;
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "RECEIVED", movement_date: new Date(Date.now() - 86_400_000), manual_material_name: name, quantity: 20, unit: "Nos", unit_cost: cost, total_cost: cost === null ? null : cost * 20, created_by: admin.userId },
  });
  return name;
}
const keyOf = (name: string) => buildBalanceKey({ part_id: null, manual_material_name: name, unit: "Nos" });
async function jobCard(name: string, price: number | null, qty = 2, createdBy = admin.userId) {
  const wo = await prisma.work_orders.create({ data: { ordered_by: RUN, created_by: createdBy, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: "In Progress" } });
  workOrderIds.push(wo.id);
  const line = await prisma.workOrderRequiredPart.create({ data: { work_order_id: wo.id, description: name, quantity_required: qty, unit_of_measure: "Nos", estimated_unit_cost: price } });
  return { id: wo.id, lineId: line.id };
}
async function issue(name: string, price: string | undefined, workOrderId?: string) {
  const f = new FormData();
  const v = { submission_id: randomUUID(), movement_date: "2026-12-26", part_id: "__manual__", manual_material_name: name, quantity: "1", unit: "Nos", counterparty: RUN, ...(price !== undefined ? { unit_price: price } : {}), ...(workOrderId ? { related_work_order_id: workOrderId } : {}) };
  for (const [k, x] of Object.entries(v)) f.set(k, x);
  const before = await issues(name);
  const result = await issueOfflineMaterialAction(null, f);
  if (!result?.ok) assert.equal((await issues(name)).length, before.length, "a refused issue writes nothing");
  return result;
}
const issues = (name: string) => prisma.offline_inventory_movements.findMany({ where: { manual_material_name: name, movement_type: "ISSUED" }, orderBy: { created_at: "asc" } });
const lastIssuePrice = async (name: string) => {
  const m = (await issues(name)).at(-1)!;
  return [num(m.unit_cost), m.unit_cost_source];
};
const request = (ctx: Ctx, name: string, price?: number) =>
  general.createGeneralInventoryRequest(ctx, {
    purpose: RUN,
    items: [{ materialName: name, quantity: 1, unit: "Nos", purchaseUnit: "Nos", inventoryMaterialKey: keyOf(name), ...(price !== undefined ? { unitPrice: price, priceBasis: "purchase_unit" as const } : {}) }],
  });
const itemOf = (id: string) => prisma.general_inventory_request_items.findFirstOrThrow({ where: { request_id: id } });
async function receive(ctx: Ctx, id: string, price?: number) {
  const item = await itemOf(id);
  return general.receiveGeneralInventoryRequest(ctx, { requestId: id, items: [{ itemId: item.id, receivedQuantity: 1, receivedUnitPrice: price }] });
}
const receiptCost = async (name: string) => num((await prisma.offline_inventory_movements.findFirstOrThrow({ where: { manual_material_name: name, movement_type: "RECEIVED", purpose: RUN }, orderBy: { created_at: "desc" } })).unit_cost);
const refused = (p: Promise<unknown>) => assert.rejects(p, (e: Error) => e.message === CHANGED);
const cardMaterialCost = async (id: string) => (await getJobCardCostTotalsBulk([{ id, total_labor_cost: 0, total_material_cost: 0 }])).get(id)!.materialCost;

/** Everything these tests must never touch: earlier movements, closed cards, other permissions. */
async function outsideState() {
  const [m] = await prisma.$queryRaw<Array<{ h: string }>>`SELECT md5(coalesce(string_agg(md5(m::text), '' ORDER BY m.id), '')) h FROM offline_inventory_movements m WHERE coalesce(m.manual_material_name, '') NOT LIKE ${RUN + "%"}`;
  const [p] = await prisma.$queryRaw<Array<{ h: string }>>`SELECT md5(string_agg(rp.role_id::text || p.key, '' ORDER BY rp.role_id, p.key)) h FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE p.key NOT LIKE 'material_prices.%'`;
  const closed = await prisma.work_orders.findMany({ where: { status: "Closed" }, select: { id: true, total_labor_cost: true, total_material_cost: true }, orderBy: { id: "asc" } });
  const totals = await getJobCardCostTotalsBulk(closed);
  return JSON.stringify([m.h, p.h, closed.map((c) => [c.id, totals.get(c.id)])]);
}

describe("Price rights: issue, standalone request, receiving (disposable DB)", () => {
  before(async () => {
    admin = await signInAs("super_admin");
    original = (await getMaterialPriceSettings(admin)).settings;
    assetId = (await prisma.assets.findFirstOrThrow({ where: { deleted_at: null }, select: { id: true } })).id;
    outside = await outsideState();
  });
  beforeEach(() => all(false));
  after(async () => {
    for (const role of MATERIAL_PRICE_ROLES) for (const right of MATERIAL_PRICE_RIGHTS) if (isMaterialPriceRightAvailable(role, right)) await set(role, right, original[role][right]);
    await prisma.offline_inventory_movements.deleteMany({ where: { manual_material_name: { startsWith: RUN } } });
    await prisma.general_inventory_requests.deleteMany({ where: { purpose: RUN } });
    const cards = await prisma.work_orders.findMany({ where: { ordered_by: { startsWith: RUN } }, select: { id: true } });
    await prisma.notifications.deleteMany({ where: { entity_id: { in: cards.map((c) => c.id) } } }).catch(() => {});
    await prisma.work_orders.deleteMany({ where: { id: { in: cards.map((c) => c.id) } } });
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("all off: every typed price is refused, every quantity still goes through", async () => {
    for (const slug of [DE, MM]) {
      const ctx = await signInAs(slug);
      const name = await material(1);
      const card = await jobCard(name, 2.5, 2, ctx.userId);
      for (const wo of [undefined, card.id]) {
        assert.equal((await issue(name, "7.777", wo))?.ok, false, `${slug} priced issue`);
        assert.deepEqual(await issue(name, undefined, wo), { ok: true }, `${slug} unpriced issue`);
        assert.deepEqual(await lastIssuePrice(name), [1, "automatic"]);
      }
      const other = await jobCard(await material(1), 2.5, 2, ctx.userId);
      assert.equal((await processJobCardMaterialsAction(other.id, { [other.lineId]: "7.777" }))?.ok, false);
      assert.equal((await processJobCardMaterialsAction(other.id))?.ok, true);
      await refused(request(ctx, name, 8.888));
      const r = await request(ctx, name);
      await refused(receive(ctx, r.id, 5.555));
      assert.equal((await prisma.general_inventory_requests.findUniqueOrThrow({ where: { id: r.id } })).status, "Pending");
      await receive(ctx, r.id);
      assert.equal(await receiptCost(name), null, "no price = unknown, never 0");
    }
  });

  it("8.888 self-receipt: Data Entry cannot price it when off; when on it carries through unchanged", async () => {
    let de = await signInAs(DE);
    const name = await material(null);
    await refused(request(de, name, 8.888));
    assert.equal(await prisma.general_inventory_requests.count({ where: { purpose: RUN, items: { some: { material_name: name } } } }), 0);
    await set(DE, "request", true);
    de = await signInAs(DE); // every real request reads the rights again
    const r = await request(de, name, 8.888);
    const item = await itemOf(r.id);
    assert.deepEqual([num(item.unit_price), num(item.authorized_unit_price), item.price_authorized_by], [8.888, 8.888, de.userId]);
    // Later switched off: the saved, authorized price is still used, but cannot be replaced.
    await set(DE, "request", false);
    await refused(receive(de, r.id, 5.555));
    assert.equal((await receive(de, r.id)).status, "Completed");
    assert.equal(await receiptCost(name), 8.888);
  });

  it("sending back the shown price unchanged is not a change", async () => {
    await set(DE, "request", true);
    const de = await signInAs(DE);
    const name = await material(null);
    const r = await request(de, name, 8.888);
    await receive(de, r.id, 8.888);
    assert.equal(await receiptCost(name), 8.888);
  });

  it("an unverified or altered request price is never stock cost by itself, even if posted back", async () => {
    await set(DE, "request", true);
    const de = await signInAs(DE);
    for (const data of [{ authorized_unit_price: null, price_authorized_by: null, price_authorized_at: null }, { unit_price: 99 }]) {
      const name = await material(null);
      const r = await request(de, name, 8.888);
      await prisma.general_inventory_request_items.updateMany({ where: { request_id: r.id }, data });
      // With or without the price, by Data Entry or the Manager: verify first.
      for (const [ctx, price] of [[de, "unit_price" in data ? 99 : 8.888], [de, undefined], [admin, 8.888]] as const) {
        await assert.rejects(receive(ctx, r.id, price), { message: "Ask the Maintenance Manager to verify the price before receiving." });
      }
      assert.equal(await prisma.offline_inventory_movements.count({ where: { manual_material_name: name, purpose: RUN } }), 0);
    }
  });

  it("receiving right: only it lets the Manager enter a price; the override is audited; blank keeps the request price", async () => {
    await set(DE, "request", true);
    const de = await signInAs(DE);
    const [a, b] = [await material(null), await material(null)];
    const [ra, rb] = [await request(de, a, 8.888), await request(de, b, 8.888)];
    let mm = await signInAs(MM);
    await refused(receive(mm, ra.id, 5.555));
    await set(MM, "receipt", true);
    mm = await signInAs(MM);
    await receive(mm, ra.id, 5.555);
    assert.equal(await receiptCost(a), 5.555);
    const audit = await prisma.audit_logs.findFirstOrThrow({ where: { action: "general_inventory_request.receipt_price_entered", entity_id: ra.id } });
    assert.deepEqual([audit.actor_id, (audit.metadata as { request_unit_price: number }).request_unit_price], [mm.userId, 8.888]);
    await receive(mm, rb.id);
    assert.equal(await receiptCost(b), 8.888);
    await refused(request(mm, a, 1)); // the receiving right alone does not price requests
  });

  it("an issue linked to a Job Card needs both rights; an unlinked one only the issue right", async () => {
    await signInAs(MM);
    const name = await material(1);
    const card = await jobCard(name, 2.5, 3);
    await set(MM, "job_card", true);
    assert.deepEqual(await issue(name, "7.777", card.id), { ok: false, error: CHANGED });
    await set(MM, "job_card", false);
    await set(MM, "issue", true);
    assert.deepEqual(await issue(name, "7.777", card.id), { ok: false, error: CHANGED });
    assert.deepEqual(await issue(name, "7.777"), { ok: true });
    assert.deepEqual(await lastIssuePrice(name), [7.777, "manual"]);
    assert.deepEqual(await issue(name, undefined, card.id), { ok: true });
    assert.equal(await cardMaterialCost(card.id), 2.5, "the Job Card price still applies");
    await set(MM, "job_card", true);
    assert.deepEqual(await issue(name, "7.777", card.id), { ok: true });
    assert.equal(await cardMaterialCost(card.id), 10.277);
    assert.deepEqual(await issue(name, "0", card.id), { ok: true }, "zero is a real price");
    assert.equal(await cardMaterialCost(card.id), 10.277);
  });

  it("Process Materials: both rights, all or nothing, and the modal says so", async () => {
    await signInAs(MM);
    for (const [i, j] of [[true, false], [false, true]] as const) {
      await set(MM, "issue", i);
      await set(MM, "job_card", j);
      const name = await material(1);
      const card = await jobCard(name, 2.5);
      const data = (await getJobCardMaterialsModalDataAction(card.id))!;
      assert.deepEqual([data.canSeePrices, data.canSetPrices], [true, false]);
      assert.deepEqual(await processJobCardMaterialsAction(card.id, { [card.lineId]: "7.777" }), { ok: false, error: CHANGED });
      assert.equal((await issues(name)).length, 0);
      assert.equal((await processJobCardMaterialsAction(card.id))?.ok, true);
      assert.equal(await cardMaterialCost(card.id), 5, "2 x the Job Card price");
    }
    await set(MM, "issue", true);
    const name = await material(1);
    const card = await jobCard(name, 2.5);
    assert.equal((await getJobCardMaterialsModalDataAction(card.id))!.canSetPrices, true);
    assert.equal((await processJobCardMaterialsAction(card.id, { [card.lineId]: "7.777" }))?.ok, true);
    assert.equal(await cardMaterialCost(card.id), 15.554);
  });

  it("a switch never gives Data Entry what it lacked: issue and receipt still need cost access", async () => {
    await set(DE, "issue", true);
    await set(DE, "job_card", true);
    await set(DE, "receipt", true);
    const de = await signInAs(DE);
    assert.equal(de.profile.can_view_costs, false);
    const name = await material(1);
    const card = await jobCard(name, 2.5, 2, de.userId);
    assert.equal((await issue(name, "7.777"))?.ok, false);
    assert.equal((await processJobCardMaterialsAction(card.id, { [card.lineId]: "7.777" }))?.ok, false);
    const data = (await getJobCardMaterialsModalDataAction(card.id))!;
    assert.deepEqual([data.canSeePrices, data.canSetPrices, data.suggestedUnitCostByLineId], [false, false, {}]);
    const r = await request(de, name);
    await refused(receive(de, r.id, 5.555));
  });

  it("the standalone form actions return the message (the form stays open); a bad price is an error, not dropped", async () => {
    await signInAs(DE);
    const name = await material(1);
    const form = (price: string) => {
      const f = new FormData();
      for (const [k, v] of Object.entries({ submission_id: randomUUID(), purpose: RUN, material_name_0: name, material_key_0: keyOf(name), quantity_0: "1", unit_0: "Nos", purchase_unit_0: "Nos", unit_price_0: price, price_basis_0: "purchase_unit" })) f.set(k, v);
      return f;
    };
    assert.deepEqual(await generalActions.createGeneralInventoryRequestAction(form("8.888")), { ok: false, error: CHANGED, pricesRefused: true });
    await set(DE, "request", true);
    const bad = await generalActions.createGeneralInventoryRequestAction(form("abc"));
    assert.ok(!bad.ok && !bad.pricesRefused && bad.error);
    assert.equal(await prisma.general_inventory_requests.count({ where: { purpose: RUN, items: { some: { material_name: name } } } }), 0);
  });

  it("the older Job Card material rows cannot carry a price past the Job Card right", async () => {
    let de = await signInAs(DE);
    const form = (label: string, price: string) => {
      const f = new FormData();
      const v = { intent: "submit_for_approval", asset_id: assetId, ordered_by: `${RUN} ${label}`, date_of_order: "2026-12-26", maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", operator_complaint: "Price test", material_name_0: "Legacy row", material_quantity_0: "1", material_unit_price_0: price };
      for (const [k, x] of Object.entries(v)) f.set(k, x);
      return f;
    };
    const create = (label: string, price: string) => creation.createJobCardFromForm(de, form(label, price), { submissionId: randomUUID(), correlationId: randomUUID(), route: "test" });
    const r = await create("legacy off", "50");
    assert.ok(!r.ok && r.message === CHANGED);
    assert.equal(await prisma.work_orders.count({ where: { ordered_by: `${RUN} legacy off` } }), 0);
    assert.ok((await create("legacy zero", "0")).ok);
    await set(DE, "job_card", true);
    de = await signInAs(DE);
    assert.ok((await create("legacy on", "50")).ok);
  });

  it("switching the issue right off waits for a priced issue already under way", async () => {
    await set(MM, "issue", true);
    const mm = await signInAs(MM);
    const { withBackendTransaction } = await import("@/lib/backend/shared/transaction");
    const { assertMayTypeIssuePrice } = await import("@/lib/backend/material-prices/permissions");
    const order: string[] = [];
    let off: Promise<unknown> = Promise.resolve();
    await withBackendTransaction(mm.userId, async (tx) => {
      await assertMayTypeIssuePrice(tx, mm, false);
      off = set(MM, "issue", false).then(() => order.push("off"));
      await new Promise((r) => setTimeout(r, 400));
      order.push("saved");
    });
    await off;
    assert.deepEqual(order, ["saved", "off"]);
    assert.deepEqual(await issue(await material(1), "2"), { ok: false, error: CHANGED });
  });

  it("earlier movements, closed Job Cards and unrelated permissions are untouched; stock follows quantity only", async () => {
    assert.equal(await outsideState(), outside);
    const mine = (await getOfflineInventoryBalance()).balanceItems.filter((b) => b.key.includes(RUN.toLowerCase()));
    assert.ok(mine.length > 0 && mine.every((b) => b.balance > 0));
  });
});
