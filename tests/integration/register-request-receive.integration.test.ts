// Register, request with the PO total, receive in parts — through the real
// server actions, as Data Entry, Manager and Super Admin.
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
const { createGeneralInventoryRequestAction } = await import("@/app/actions/general-inventory-requests");
const requests = await import("@/lib/backend/general-inventory-requests/service");
const { setMaterialPriceRight } = await import("@/lib/backend/material-prices/permissions");
const { getOfflineInventoryBalance } = await import("@/lib/store/offline-inventory-data");
const { PRICE_PERMISSION_CHANGED_MESSAGE: CHANGED } = await import("@/lib/permissions/material-prices");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const DE = "maintenance_data_entry";
const MM = "maintenance_manager";
const RUN = `RMR${`${Date.now()}`.slice(-8)}`;
const name = (s: string) => `${RUN} ${s}`;
const tokens = new Map<string, string>();
const sessionIds: string[] = [];
let admin: Ctx;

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
async function addZero(slug: string, values: Record<string, string>) {
  const r = await add(slug, values);
  assert.ok(r?.ok && r.materialKey, JSON.stringify(r));
  return r.materialKey;
}
const item = async (n: string) => (await getOfflineInventoryBalance()).balanceItems.find((b) => b.display_name === n)!;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const received = (n: string) => prisma.offline_inventory_movements.findMany({ where: { manual_material_name: n, movement_type: "RECEIVED", deleted_at: null }, orderBy: { created_at: "asc" } });
const requestOf = (id: string) => prisma.general_inventory_requests.findUniqueOrThrow({ where: { id }, include: { items: true } });
async function receive(ctx: Ctx, requestId: string, extra: { receivedQuantity: number; receivedUnitPrice?: number; invoiceAmount?: number; amountChoice?: "invoice" | "calculated" }, closeRemaining = false) {
  const [line] = (await requestOf(requestId)).items;
  return requests.receiveGeneralInventoryRequest(ctx, { requestId, items: [{ itemId: line.id, ...extra }], closeRemaining });
}

type Line = { key: string; name: string; quantity: string; price?: string; basis?: string; poTotal?: string; choice?: string };
const DRUM = { purchase_unit: "DRUM", use_conversion: "on", inventory_unit: "LITER", conversion_quantity: "208" };
const submission = (lines: Line[], id: string = randomUUID()) =>
  fd({
    submission_id: id,
    purpose: "Order total test",
    preset_material_key: lines[0].key,
    ...Object.fromEntries(
      lines.flatMap((l, i) => [
        [`material_name_${i}`, l.name], [`material_key_${i}`, l.key], [`quantity_${i}`, l.quantity], [`purchase_unit_${i}`, "LITER"], [`unit_${i}`, "LITER"],
        [`unit_price_${i}`, l.price ?? ""], [`price_basis_${i}`, l.basis ?? ""], [`printed_total_${i}`, l.poTotal ?? ""], [`amount_choice_${i}`, l.choice ?? ""],
      ])
    ),
  });
async function request(slug: string, lines: Line[], id?: string) {
  await signInAs(slug);
  const r = await createGeneralInventoryRequestAction(submission(lines, id));
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(r.href, /submitted=arrived/);
  return new URLSearchParams(r.href.split("?")[1]).get("genPreview")!;
}
const refused = async (slug: string, lines: Line[]) => {
  await signInAs(slug);
  const r = await createGeneralInventoryRequestAction(submission(lines));
  return r.ok ? "saved" : r.error;
};
const requestsFor = (n: string) => prisma.general_inventory_request_items.count({ where: { material_name: n } });
const receipts = async (n: string) => (await received(n)).map((m) => [num(m.quantity), num(m.total_cost), num(m.unit_cost)]);
const coolant = (key: string, n: string, extra: Partial<Line> = {}): Line => ({ key, name: n, quantity: "3", price: "1.154", basis: "stock_unit", poTotal: "720.000", choice: "printed", ...extra });

describe("Register, request and receive (disposable DB)", () => {
  before(async () => {
    admin = await signInAs("super_admin");
  });
  after(async () => {
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  for (const slug of [DE, MM, "super_admin"]) {
    it(`${slug}: coolant, priced per litre: 1 drum then 2 drums cost 240.000 + 480.000 = 720.000`, async () => {
      const n = name(`coolant ${slug}`);
      const key = await addZero(slug, { manual_material_name: n, ...DRUM });
      assert.deepEqual([(await item(n)).balance, await requestsFor(n), await prisma.inventory_cost_estimates.count({ where: { material_key: key } })], [0, 0, 0], "registered at zero: no request, no zero-price estimate");

      assert.match(await refused(slug, [coolant(key, n, { choice: "" })]), /720\.000 KWD, but quantity × unit price is 720\.096 KWD/);
      assert.equal(await requestsFor(n), 0);
      const id = await request(slug, [coolant(key, n)]);
      const [line] = (await requestOf(id)).items;
      assert.deepEqual(
        [num(line.quantity_requested), line.unit, num(line.unit_price), num(line.entered_unit_price), line.price_basis, num(line.printed_total), line.amount_choice, num(line.authorized_unit_price)],
        [3, "DRUM", 240.032, 1.154, "stock_unit", 720, "printed", 240.032]
      );
      assert.equal((await item(n)).balance, 0, "stock only at the receipt");

      const ctx = await signInAs(slug);
      // The invoice shows 720 for the whole order.
      for (const amountChoice of ["invoice", "calculated"] as const) {
        await assert.rejects(receive(ctx, id, { receivedQuantity: 1, invoiceAmount: 720, amountChoice }), /total of the whole order \(720\.000 KWD\).*240\.000 KWD/);
      }
      assert.deepEqual([(await receipts(n)).length, (await requestOf(id)).status], [0, "Pending"], "nothing posted");
      const first = await receive(ctx, id, { receivedQuantity: 1, amountChoice: "calculated" });
      const rest = await requestOf(first.followUp!.id);
      assert.deepEqual([num(rest.items[0].quantity_requested), num(rest.items[0].printed_total)], [2, 480]);
      await assert.rejects(receive(ctx, rest.id, { receivedQuantity: 2, invoiceAmount: 720, amountChoice: "invoice" }), /whole order \(720\.000 KWD\)/, "nor on the last delivery");
      await receive(ctx, rest.id, { receivedQuantity: 2 });
      await assert.rejects(receive(ctx, rest.id, { receivedQuantity: 2 }), /already been received/);
      assert.deepEqual(await receipts(n), [[208, 240, 1.153846], [416, 480, 1.153846]]);
      const m = await item(n);
      assert.deepEqual([m.balance, m.received_value, m.stock_value.toFixed(3)], [624, 720, "720.000"]);
    });

    it(`${slug}: engine oil, 416 L for the PO total 410.000`, async () => {
      const n = name(`oil ${slug}`);
      const key = await addZero(slug, { manual_material_name: n });
      const id = await request(slug, [{ key, name: n, quantity: "416", price: "0.986", basis: "purchase_unit", poTotal: "410.000", choice: "printed" }]);
      await receive(await signInAs(slug), id, { receivedQuantity: 416 });
      assert.deepEqual([await receipts(n), (await item(n)).stock_value.toFixed(3)], [[[416, 410, 0.985577]], "410.000"]);
    });
  }

  it("the calculated amount, no PO total, and a PO total without a price", async () => {
    const lines: Line[] = [];
    for (const [n, extra] of [["calculated", { choice: "calculated" }], ["no total", { poTotal: "", choice: "" }], ["total only", { price: "", basis: "", choice: "" }]] as const) {
      const key = await addZero(DE, { manual_material_name: name(n), ...DRUM });
      lines.push(coolant(key, name(n), extra));
    }
    const id = await request(DE, lines);
    const saved = await requestOf(id);
    const by = (n: string) => saved.items.find((i) => i.material_name === name(n))!;
    assert.deepEqual(["calculated", "no total", "total only"].map((n) => [num(by(n).unit_price), num(by(n).printed_total), by(n).amount_choice]), [[240.032, 720, "calculated"], [240.032, null, null], [240, 720, "printed"]]);

    // Several materials on one delivery: one of them only in part.
    const de = await signInAs(DE);
    const row = (n: string, receivedQuantity: number, extra: object = {}) => ({ itemId: by(n).id, receivedQuantity, ...extra });
    await assert.rejects(
      requests.receiveGeneralInventoryRequest(de, { requestId: id, items: [row("calculated", 3), row("no total", 1, { invoiceAmount: 720, amountChoice: "invoice" }), row("total only", 3)] }),
      /whole order \(720\.096 KWD\)/
    );
    assert.equal((await receipts(name("calculated"))).length, 0, "all lines or none");
    const done = await requests.receiveGeneralInventoryRequest(de, { requestId: id, items: [row("calculated", 3), row("no total", 1, { amountChoice: "calculated" }), row("total only", 3)] });
    assert.deepEqual(await Promise.all(["calculated", "no total", "total only"].map((n) => receipts(name(n)))), [[[624, 720.096, 1.154]], [[208, 240.032, 1.154]], [[624, 720, 1.153846]]]);
    const rest = await requestOf(done.followUp!.id);
    assert.deepEqual(rest.items.map((i) => [i.material_name, num(i.quantity_requested), num(i.unit_price)]), [[name("no total"), 2, 240.032]]);
  });

  it("the first order is found through two partial deliveries", async () => {
    const n = name("three steps");
    const key = await addZero(DE, { manual_material_name: n, ...DRUM });
    const id = await request(DE, [coolant(key, n)]);
    const de = await signInAs(DE);
    const one = await receive(de, id, { receivedQuantity: 1, amountChoice: "calculated" });
    const two = await receive(de, one.followUp!.id, { receivedQuantity: 1, amountChoice: "calculated" });
    await assert.rejects(receive(de, two.followUp!.id, { receivedQuantity: 1, invoiceAmount: 720, amountChoice: "invoice" }), /whole order \(720\.000/);
    await receive(de, two.followUp!.id, { receivedQuantity: 1 });
    assert.deepEqual((await receipts(n)).map(([q, t]) => [q, t]), [[208, 240], [208, 240], [208, 240]]);
  });

  it("the same save sent again, also at the same moment, is one request; another user's id and a missing id are refused", async () => {
    const n = name("retry");
    const key = await addZero(DE, { manual_material_name: n, ...DRUM });
    const id = randomUUID();
    await signInAs(DE);
    const all = await Promise.all([1, 2, 3].map(() => createGeneralInventoryRequestAction(submission([coolant(key, n)], id))));
    const again = await createGeneralInventoryRequestAction(submission([coolant(key, n)], id));
    assert.equal(new Set([...all, again].map((r) => (r.ok ? r.href : r.error))).size, 1);
    assert.equal(await requestsFor(n), 1);
    await signInAs(MM);
    const other = await createGeneralInventoryRequestAction(submission([coolant(key, n)], id));
    assert.ok(!other.ok && /already used/.test(other.error));
    const none = await createGeneralInventoryRequestAction(submission([coolant(key, n)], ""));
    assert.ok(!none.ok && /out of date/.test(none.error));
    assert.equal(await requestsFor(n), 1);
  });

  it("a failed save writes nothing and can be corrected with the same id", async () => {
    const n = name("failed");
    const key = await addZero(DE, { manual_material_name: n, ...DRUM });
    const id = randomUUID();
    await signInAs(DE);
    for (const [extra, message] of [[{ poTotal: "0" }, /greater than 0/], [{ poTotal: "720.0001" }, /up to 3 decimals/], [{ poTotal: "abc" }, /must be a number/], [{ price: "0" }, /cannot be 0/], [{ quantity: "" }, /quantity/]] as const) {
      const r = await createGeneralInventoryRequestAction(submission([coolant(key, n, extra)], id));
      assert.ok(!r.ok && message.test(r.error), JSON.stringify(r));
    }
    assert.equal(await requestsFor(n), 0);
    await request(DE, [coolant(key, n)], id);
    assert.equal(await requestsFor(n), 1);
  });

  it("the request price right switched off: prices and PO totals are refused, a request without them is saved", async () => {
    const n = name("right off");
    const key = await addZero(DE, { manual_material_name: n, ...DRUM });
    await signInAs(DE);
    await setMaterialPriceRight(admin, { role: DE, right: "request", enabled: false });
    try {
      for (const extra of [{}, { price: "", basis: "", choice: "" }]) {
        const r = await createGeneralInventoryRequestAction(submission([coolant(key, n, extra)]));
        assert.ok(!r.ok && r.pricesRefused && r.error === CHANGED);
      }
      assert.equal(await requestsFor(n), 0);
      await request(DE, [{ key, name: n, quantity: "3" }]);
    } finally {
      await setMaterialPriceRight(admin, { role: DE, right: "request", enabled: true });
    }
    assert.equal(await requestsFor(n), 1);
  });

  it("an existing material: its open request is offered; the role without requests gets none", async () => {
    const n = name("open");
    const key = await addZero(DE, { manual_material_name: n, ...DRUM });
    await signInAs(DE);
    assert.deepEqual(await inventory.findOpenMaterialRequestsAction(key), []);
    const id = await request(DE, [coolant(key, n)]);
    const [open] = await inventory.findOpenMaterialRequestsAction(key);
    assert.deepEqual([open.id, open.quantity, open.unit], [id, 3, "DRUM"]);
    assert.match(open.href, new RegExp(`genPreview=${id}&receive=1`));
    const again = await add(DE, { manual_material_name: n, ...DRUM });
    assert.ok(again && !again.ok && again.existing?.key === key, "not registered twice");
  });

  it("99 of 100 PCS for 99.000, then 1 for 1.000: the correct amount is saved; the order total 100.000 is refused", async () => {
    const n = name("cutoff");
    const key = await addZero(DE, { manual_material_name: n, purchase_unit: "PCS" });
    const id = await request(DE, [{ key, name: n, quantity: "100", price: "1.000", basis: "purchase_unit", poTotal: "100.000" }]);
    const ctx = await signInAs(DE);
    for (const amountChoice of ["invoice", "calculated"] as const) {
      await assert.rejects(receive(ctx, id, { receivedQuantity: 99, invoiceAmount: 100, amountChoice }), /looks like the total of the whole order/);
    }
    assert.deepEqual(await receipts(n), []);
    await receive(ctx, id, { receivedQuantity: 99, invoiceAmount: 99, amountChoice: "invoice" });
    const rest = await prisma.general_inventory_requests.findFirstOrThrow({ where: { status: "Pending", items: { some: { material_name: n } } } });
    await assert.rejects(receive(ctx, rest.id, { receivedQuantity: 1, invoiceAmount: 100, amountChoice: "invoice" }), /looks like the total of the whole order/);
    await receive(ctx, rest.id, { receivedQuantity: 1, invoiceAmount: 1, amountChoice: "invoice" });
    assert.deepEqual(await receipts(n), [[99, 99, 1], [1, 1, 1]]);
  });
});
