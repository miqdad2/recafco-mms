// The purchase document's figures from Add New Material to the receipt, the
// Job Card and the issue, as Data Entry and as Manager.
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
const inventory = await import("@/app/actions/offline-inventory");
const { saveCostEstimateAction, getUnitCostReviewAction } = await import("@/app/actions/material-master");
const requests = await import("@/lib/backend/general-inventory-requests/service");
const creation = await import("@/lib/backend/work-orders/job-card-creation");
const { getKnownUnitCosts } = await import("@/lib/backend/material-prices/known-costs");
const { setMaterialPriceRight } = await import("@/lib/backend/material-prices/permissions");
const { setDefaultJobCardPrice } = await import("@/lib/backend/material-prices/default-prices");
const { getOfflineInventoryBalance, buildBalanceKey } = await import("@/lib/store/offline-inventory-data");
const { getJobCardCostTotalsBulk, getJobCardCostSummary } = await import("@/lib/work-orders/job-card-cost-summary");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const { materialLineTotal } = await import("@/lib/work-orders/material-cost-rules");
const { PRICE_PERMISSION_CHANGED_MESSAGE: CHANGED } = await import("@/lib/permissions/material-prices");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const DE = "maintenance_data_entry";
const MM = "maintenance_manager";
const RUN = `PCR${`${Date.now()}`.slice(-8)}`;
const name = (s: string) => `${RUN} ${s}`;
const tokens = new Map<string, string>();
const sessionIds: string[] = [];
let admin: Ctx;
let assetId = "";
let closedBefore = "";
let pricesBefore = "";

async function signInAs(slug: string): Promise<Ctx> {
  if (!tokens.has(slug)) {
    const user = await prisma.auth_users.findFirst({ where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } }, select: { id: true, profile_id: true } });
    assert.ok(user, `an active ${slug} account is required`);
    const token = randomBytes(32).toString("hex");
    const s = await prisma.auth_sessions.create({
      data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) },
      select: { id: true },
    });
    sessionIds.push(s.id);
    tokens.set(slug, token);
  }
  g.__TEST_SESSION_TOKEN = tokens.get(slug);
  return requireUser();
}

const fd = (values: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
async function add(slug: string, values: Record<string, string>) {
  await signInAs(slug);
  return inventory.addNewMaterialAction(null, fd({ category: "Other", purchase_unit: "LITER", submission_id: randomUUID(), ...values }));
}
async function addOk(slug: string, values: Record<string, string>) {
  const r = await add(slug, values);
  assert.ok(r?.ok && r.materialKey, JSON.stringify(r));
  return { key: r.materialKey, requestId: r.receiveHref ? new URLSearchParams(r.receiveHref.split("?")[1]).get("genPreview")! : null };
}
const errorOf = (r: { ok: boolean; error?: string } | null) => (r && !r.ok ? r.error ?? "" : "saved");
const item = async (n: string) => (await getOfflineInventoryBalance()).balanceItems.find((b) => b.display_name === n)!;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const received = (n: string) => prisma.offline_inventory_movements.findMany({ where: { manual_material_name: n, movement_type: "RECEIVED", deleted_at: null }, orderBy: { created_at: "asc" } });
const requestOf = (id: string) => prisma.general_inventory_requests.findUniqueOrThrow({ where: { id }, include: { items: true } });
async function receive(ctx: Ctx, requestId: string, extra: { receivedQuantity: number; receivedUnitPrice?: number; invoiceAmount?: number; amountChoice?: "invoice" | "calculated" }, closeRemaining = false) {
  const [line] = (await requestOf(requestId)).items;
  return requests.receiveGeneralInventoryRequest(ctx, { requestId, items: [{ itemId: line.id, ...extra }], closeRemaining });
}
async function jobCard(ctx: Ctx, n: string, qty: string, cost?: string) {
  const key = (await item(n)).key;
  const r = await creation.createJobCardFromForm(
    ctx,
    fd({
      intent: "submit_for_approval", asset_id: assetId, ordered_by: name("card"), date_of_order: "2026-12-28", maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal",
      operator_complaint: "Purchase cost test", req_parts_inventory_first: "1", req_part_entry_type_0: "inventory", req_part_description_0: n, req_part_material_key_0: key,
      req_part_quantity_0: qty, req_part_entered_unit_0: (await item(n)).unit, ...(cost !== undefined ? { req_part_unit_cost_0: cost } : {}),
    }),
    { submissionId: randomUUID(), correlationId: randomUUID(), route: "test" }
  );
  return r;
}
async function jobCardOk(ctx: Ctx, n: string, qty: string, cost?: string) {
  const r = await jobCard(ctx, n, qty, cost);
  assert.ok(r.ok, r.ok ? "" : r.message);
  const [line] = await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: r.jobCard.id } });
  return { id: r.jobCard.id, price: num(line.estimated_unit_cost) };
}
async function issue(n: string, qty: string, workOrderId: string) {
  const r = await inventory.issueOfflineMaterialAction(null, fd({ submission_id: randomUUID(), movement_date: "2026-12-28", manual_material_name: n, category: "Other", quantity: qty, unit: (await item(n)).unit, counterparty: "Workshop", related_work_order_id: workOrderId }));
  assert.ok(r?.ok, JSON.stringify(r));
}
const cardMaterialCost = async (id: string) => (await getJobCardCostSummary(admin, id, await getMaterialFulfillmentForWorkOrder(prisma, id)))!.materialCostTotal;
const estimateRight = (role: string, right: string, enabled: boolean) => setMaterialPriceRight(admin, { role, right, enabled });

async function closedTotals() {
  const cards = await prisma.work_orders.findMany({ where: { status: "Closed", deleted_at: null }, select: { id: true } });
  const totals = await getJobCardCostTotalsBulk(cards.map((c) => ({ id: c.id, total_labor_cost: 0, total_material_cost: 0 })));
  return JSON.stringify([...totals].sort(([a], [b]) => a.localeCompare(b)));
}
const savedPrices = async (before: Date) =>
  JSON.stringify(await prisma.workOrderRequiredPart.findMany({ where: { created_at: { lt: before } }, orderBy: { id: "asc" }, select: { id: true, estimated_unit_cost: true, confirmed_unit_cost: true } }));
const startedAt = new Date();

const COOLANT = { order_quantity: "624", order_unit_price: "1.154", order_total: "720.000" };
const ENGINE_OIL = { order_quantity: "416", order_unit_price: "0.986", order_total: "410.000" };

describe("Purchase cost, receiving and Job Cards (disposable DB)", () => {
  before(async () => {
    admin = await signInAs("super_admin");
    assetId = (await prisma.assets.findFirstOrThrow({ where: { deleted_at: null }, select: { id: true } })).id;
    closedBefore = await closedTotals();
    pricesBefore = await savedPrices(startedAt);
  });
  after(async () => {
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  for (const slug of [DE, MM]) {
    it(`${slug}: Save Material with purchase figures registers at zero and keeps the cost as an estimate`, async () => {
      for (const [n, figures, unitCost, calculated] of [["coolant est", COOLANT, 1.153846, 720.096], ["oil est", ENGINE_OIL, 0.985577, 410.176]] as const) {
        const material = name(`${n} ${slug}`);
        const refused = await add(slug, { manual_material_name: material, ...figures });
        assert.match(errorOf(refused), /Choose the correct amount/, "never chosen silently");
        assert.equal(await prisma.offline_inventory_movements.count({ where: { manual_material_name: material } }), 0, "nothing saved");
        const { key, requestId } = await addOk(slug, { manual_material_name: material, ...figures, amount_choice: "printed" });
        assert.equal(requestId, null);
        const saved = await item(material);
        assert.deepEqual([saved.balance, saved.last_unit_cost, saved.stock_value], [0, null, 0]);
        const [estimate] = await prisma.inventory_cost_estimates.findMany({ where: { material_key: key } });
        assert.deepEqual(
          [num(estimate.unit_cost), num(estimate.ordered_quantity), num(estimate.unit_price), num(estimate.calculated_total), num(estimate.printed_total), estimate.amount_choice],
          [unitCost, Number(figures.order_quantity), Number(figures.order_unit_price), calculated, Number(figures.order_total), "printed"],
          "the entered figures and the choice are kept"
        );
        assert.equal(await prisma.general_inventory_request_items.count({ where: { material_name: material } }), 0, "no request, no receipt");
        assert.deepEqual((await getKnownUnitCosts(prisma, [key])).get(key), { unitCost, kind: "estimated" });
      }
      const plain = name(`no cost ${slug}`);
      const { key } = await addOk(slug, { manual_material_name: plain });
      assert.equal((await getKnownUnitCosts(prisma, [key])).get(key) ?? null, null, "registration without a cost is allowed");
    });

    it(`${slug}: 624 L for 720.000 → Job Card 8 L is 9.231 and moves no stock; issuing once leaves 616 L worth 710.769`, async () => {
      const ctx = await signInAs(slug);
      const material = name(`coolant ${slug}`);
      const submission = randomUUID();
      const values = { manual_material_name: material, ...COOLANT, amount_choice: "printed", after_save: "receive", submission_id: submission };
      const { requestId, key } = await addOk(slug, values);
      assert.equal((await addOk(slug, values)).requestId, requestId, "the same save sent again opens the same request");
      assert.equal(await prisma.general_inventory_request_items.count({ where: { material_name: material } }), 1);
      const [line] = (await requestOf(requestId!)).items;
      assert.deepEqual([num(line.quantity_requested), num(line.unit_price), num(line.printed_total), line.amount_choice], [624, 1.154, 720, "printed"]);
      assert.equal((await item(material)).balance, 0, "stock is posted only at the receipt");

      const both = await Promise.allSettled([receive(ctx, requestId!, { receivedQuantity: 624 }), receive(ctx, requestId!, { receivedQuantity: 624 })]);
      assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"], "received once");
      const [receipt, ...more] = await received(material);
      assert.deepEqual([more.length, num(receipt.quantity), num(receipt.total_cost), num(receipt.unit_cost)], [0, 624, 720, 1.153846]);
      assert.deepEqual([(await item(material)).balance, (await item(material)).stock_value.toFixed(3)], [624, "720.000"]);

      // A different default price is never used silently.
      await setDefaultJobCardPrice(admin, { key, price: "5.000", expected: null });
      const known = (await getKnownUnitCosts(prisma, [key])).get(key)!;
      assert.deepEqual(known, { unitCost: 1.153846, kind: "confirmed" });
      assert.equal(materialLineTotal(8, known.unitCost), 9.231);
      const card = await jobCardOk(ctx, material, "8");
      assert.equal(card.price, null, "follows the inventory cost");
      assert.equal((await item(material)).balance, 624, "a Job Card takes no stock");
      await issue(material, "8", card.id);
      const left = await item(material);
      assert.deepEqual([left.balance, left.stock_value.toFixed(3)], [616, "710.769"]);
      assert.equal((await cardMaterialCost(card.id)).toFixed(3), "9.231");
      assert.equal(await prisma.offline_inventory_movements.count({ where: { related_work_order_id: card.id } }), 1);
    });

    it(`${slug}: engine oil 416 L for 410.000`, async () => {
      const ctx = await signInAs(slug);
      const material = name(`oil ${slug}`);
      const { requestId } = await addOk(slug, { manual_material_name: material, ...ENGINE_OIL, amount_choice: "printed", after_save: "receive" });
      await receive(ctx, requestId!, { receivedQuantity: 416 });
      const [receipt] = await received(material);
      assert.deepEqual([num(receipt.total_cost), num(receipt.unit_cost), (await item(material)).stock_value.toFixed(3)], [410, 0.985577, "410.000"]);
      // The calculated amount chosen instead keeps the unit price.
      const other = name(`oil calculated ${slug}`);
      const second = await addOk(slug, { manual_material_name: other, ...ENGINE_OIL, amount_choice: "calculated", after_save: "receive" });
      await receive(await signInAs(slug), second.requestId!, { receivedQuantity: 416 });
      assert.deepEqual([num((await received(other))[0].total_cost), num((await received(other))[0].unit_cost)], [410.176, 0.986]);
    });

    it(`${slug}: a partial delivery needs its own amount; the rest goes to a new request`, async () => {
      const ctx = await signInAs(slug);
      const material = name(`partial ${slug}`);
      const { requestId } = await addOk(slug, { manual_material_name: material, ...COOLANT, amount_choice: "printed", after_save: "receive" });
      await assert.rejects(receive(ctx, requestId!, { receivedQuantity: 400 }), /Confirm the amount for 400: 461\.538 KWD/);
      assert.equal((await item(material)).balance, 0);
      const first = await receive(ctx, requestId!, { receivedQuantity: 400, amountChoice: "calculated" });
      assert.deepEqual([(await item(material)).balance, num((await received(material))[0].total_cost)], [400, 461.538], "never the full order amount");
      const rest = await requestOf(first.followUp!.id);
      assert.deepEqual([rest.status, num(rest.items[0].quantity_requested), num(rest.items[0].printed_total)], ["Pending", 224, 258.462]);
      // The next delivery has its own invoice amount; nothing more is coming.
      const second = await receive(ctx, rest.id, { receivedQuantity: 200, invoiceAmount: 231, amountChoice: "invoice" }, true);
      assert.equal(second.followUp, null);
      const all = await received(material);
      assert.deepEqual(all.map((m) => [num(m.quantity), num(m.total_cost), num(m.unit_cost)]), [[400, 461.538, 1.153846], [200, 231, 1.155]]);
      assert.equal((await item(material)).balance, 600);
      assert.equal((await requests.findOpenRequestsForMaterial(prisma, { key: (await item(material)).key, name: material })).length, 0);
    });

    it(`${slug}: bought in drums, stocked in litres`, async () => {
      const ctx = await signInAs(slug);
      const material = name(`drum ${slug}`);
      const { requestId, key } = await addOk(slug, {
        manual_material_name: material, purchase_unit: "DRUM", use_conversion: "on", inventory_unit: "LITER", conversion_quantity: "208",
        order_quantity: "3", order_unit_price: "240.032", order_total: "720.000", amount_choice: "printed", after_save: "receive",
      });
      assert.deepEqual((await getKnownUnitCosts(prisma, [key])).get(key), { unitCost: 1.153846, kind: "estimated" }, "cost per stock unit");
      await receive(ctx, requestId!, { receivedQuantity: 3 });
      const m = await item(material);
      assert.deepEqual([m.unit, m.balance, m.last_unit_cost, m.stock_value.toFixed(3)], ["LITER", 624, 1.153846, "720.000"]);
    });

    it(`${slug}: an existing material is found while typing and received without a duplicate; an open request is offered first`, async () => {
      await signInAs(slug);
      const material = name(`known ${slug}`);
      const code = `${RUN}${slug === DE ? "D" : "M"}`;
      const { key } = await addOk(slug, { manual_material_name: material, item_code: code });
      const [byName] = await inventory.findExistingMaterialsAction({ name: material.toLowerCase(), itemCode: "" });
      const [byCode] = await inventory.findExistingMaterialsAction({ name: "", itemCode: code });
      assert.deepEqual([byName.key, byCode.key], [key, key]);
      assert.match(errorOf(await add(slug, { manual_material_name: material, ...COOLANT, amount_choice: "printed", after_save: "receive" })), /already exists/);

      const start = { materialKey: key, purchaseUnit: "LITER", figures: { quantity: "624", unitPrice: "1.154", printedTotal: "720", choice: "printed" }, submissionId: randomUUID(), createAnother: false };
      const first = await inventory.startExistingMaterialDeliveryAction(start);
      assert.ok(first.ok, JSON.stringify(first));
      const again = await inventory.startExistingMaterialDeliveryAction({ ...start, submissionId: randomUUID() });
      assert.ok(!again.ok && again.openRequests?.length === 1 && again.openRequests[0].href === first.href, "the open request is offered, not a second one");
      const wrongUnit = await inventory.startExistingMaterialDeliveryAction({ ...start, purchaseUnit: "BOX", createAnother: true, submissionId: randomUUID() });
      assert.match(errorOf(wrongUnit), /is bought in LITER/);
    });

    it(`${slug}: missing and zero cost leave the Job Card price blank; a typed price never becomes stock cost`, async () => {
      const ctx = await signInAs(slug);
      for (const cost of [null, 0]) {
        const material = name(`${cost === null ? "missing" : "zero"} ${slug}`);
        const { key } = await addOk(slug, { manual_material_name: material });
        await prisma.offline_inventory_movements.create({ data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: material, category: "Other", quantity: 10, unit: "LITER", unit_cost: cost, total_cost: cost, created_by: admin.userId } });
        assert.equal((await getKnownUnitCosts(prisma, [key])).get(key) ?? null, null);
        assert.equal((await jobCardOk(ctx, material, "2")).price, null);
        const priced = await jobCardOk(ctx, material, "2", "3.500");
        assert.equal(priced.price, 3.5);
        await issue(material, "2", priced.id);
        const m = await item(material);
        assert.deepEqual([m.balance, m.last_unit_cost, m.stock_value], [8, cost, 0], "inventory cost and value do not follow the Job Card price");
      }
    });
  }

  it("a known cost is read-only for Data Entry; the Manager may still set a Job Card price", async () => {
    const material = name(`coolant ${DE}`);
    const refused = await jobCard(await signInAs(DE), material, "1", "9.000");
    assert.ok(!refused.ok && refused.pricePermissionChanged, "refused");
    const { price } = await jobCardOk(await signInAs(MM), material, "1", "9.000");
    assert.equal(price, 9);
    assert.equal((await item(material)).last_unit_cost, 1.153846);
  });

  it("an estimate starts the Job Card price; the first receipt replaces it for later cards and saved cards keep theirs", async () => {
    const material = name(`coolant est ${DE}`);
    const de = await signInAs(DE);
    const before = await jobCardOk(de, material, "8");
    assert.equal(before.price, 1.153846, "copied with 6 decimals");
    const start = await inventory.startExistingMaterialDeliveryAction({ materialKey: (await item(material)).key, purchaseUnit: "LITER", figures: { quantity: "100", unitPrice: "2.000", printedTotal: "", choice: null }, submissionId: randomUUID(), createAnother: false });
    assert.ok(start.ok);
    const delivery = new URLSearchParams(start.href.split("?")[1]).get("genPreview")!;
    // The open card is short of it and its request is not approved: only a Manager may record this delivery.
    await assert.rejects(receive(de, delivery, { receivedQuantity: 100 }), /is not approved yet/);
    assert.equal((await received(material)).length, 0);
    await receive(await signInAs(MM), delivery, { receivedQuantity: 100 });
    assert.deepEqual((await getKnownUnitCosts(prisma, [(await item(material)).key])).get((await item(material)).key), { unitCost: 2, kind: "confirmed" });
    assert.equal(num((await prisma.workOrderRequiredPart.findFirstOrThrow({ where: { work_order_id: before.id } })).estimated_unit_cost), 1.153846);
  });

  it("Material Details: both roles add and correct an estimate, with history; a stale or repeated save changes nothing", async () => {
    const material = name("estimate only");
    const { key } = await addOk(DE, { manual_material_name: material });
    const first = { key, unitCost: "1.250", expected: null, submissionId: randomUUID() };
    await signInAs(DE);
    assert.ok((await saveCostEstimateAction(first)).ok);
    assert.ok((await saveCostEstimateAction(first)).ok, "sent twice");
    assert.match(errorOf(await saveCostEstimateAction({ ...first, unitCost: "0", expected: 1.25, submissionId: randomUUID() })), /greater than 0/);
    await signInAs(MM);
    assert.match(errorOf(await saveCostEstimateAction({ key, unitCost: "1.4", expected: null, submissionId: randomUUID() })), /changed since you opened/);
    assert.ok((await saveCostEstimateAction({ key, unitCost: "1.4", expected: 1.25, submissionId: randomUUID() })).ok);
    const review = await getUnitCostReviewAction(key);
    assert.ok(review.ok);
    assert.deepEqual(review.data.estimates.map((e) => [e.previous, e.next]), [[1.25, 1.4], [null, 1.25]]);
    assert.ok(review.data.estimates.every((e) => e.by !== "Unknown" && e.at));
    assert.equal((await item(material)).stock_value, 0);
    const [row] = await prisma.inventory_cost_estimates.findMany({ where: { material_key: key } });
    await assert.rejects(prisma.inventory_cost_estimates.update({ where: { id: row.id }, data: { unit_cost: 9 } }), "history cannot be rewritten");
  });

  it("a right removed while the form is open: the whole save is refused, and without costs it works", async () => {
    const material = name("right removed");
    const partial = name("right removed receipt");
    const { requestId } = await addOk(DE, { manual_material_name: partial, ...COOLANT, amount_choice: "printed", after_save: "receive" });
    const open = await signInAs(DE);
    await estimateRight(DE, "inventory_cost", false);
    await estimateRight(DE, "request", false);
    try {
      assert.equal(errorOf(await add(DE, { manual_material_name: material, ...COOLANT, amount_choice: "printed" })), CHANGED);
      assert.equal(errorOf(await saveCostEstimateAction({ key: buildBalanceKey({ part_id: null, manual_material_name: name("estimate only"), unit: "LITER" }), unitCost: "3", expected: 1.4, submissionId: randomUUID() })), CHANGED);
      assert.equal(await prisma.offline_inventory_movements.count({ where: { manual_material_name: material } }), 0);
      await assert.rejects(receive(open, requestId!, { receivedQuantity: 100, invoiceAmount: 1, amountChoice: "invoice" }), { message: CHANGED });
      assert.equal((await received(partial)).length, 0);
      await addOk(DE, { manual_material_name: material });
      // Receiving goes on, at the order's own price.
      await receive(await signInAs(DE), requestId!, { receivedQuantity: 100 });
      assert.deepEqual([num((await received(partial))[0].total_cost), num((await received(partial))[0].unit_cost)], [115.385, 1.153846]);
    } finally {
      await estimateRight(DE, "inventory_cost", true);
      await estimateRight(DE, "request", true);
    }
  });

  it("closed Job Card totals and earlier Job Card prices are unchanged", async () => {
    assert.equal(await closedTotals(), closedBefore);
    assert.equal(await savedPrices(startedAt), pricesBefore);
  });
});
