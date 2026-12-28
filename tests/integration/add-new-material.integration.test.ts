// Add New Material and the receipt that follows it, against a REAL,
// DISPOSABLE PostgreSQL database. Refuses any database not ending in "_test".
//
//   DATABASE_URL=postgresql://.../some_test npm run test:integration
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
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
const { addNewMaterialAction, addOpeningStockAction } = await import("@/app/actions/offline-inventory");
const { recordOpeningStock } = await import("@/lib/backend/store/register-material");
const requests = await import("@/lib/backend/general-inventory-requests/service");
const { getOfflineInventoryBalance } = await import("@/lib/store/offline-inventory-data");
const { getMaterialForEdit } = await import("@/lib/backend/store/material-master");
const { getJobCardCostTotalsBulk } = await import("@/lib/work-orders/job-card-cost-summary");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
// Each call started with as() keeps its own sign-in, so different users can
// save at the same moment.
const ownToken = new AsyncLocalStorage<string>();
let sharedToken: string | undefined;
Object.defineProperty(g, "__TEST_SESSION_TOKEN", { get: () => ownToken.getStore() ?? sharedToken, set: (v?: string) => { sharedToken = v; } });
const as = <T>(slug: string, call: () => T) => ownToken.run(tokens[slug], call);
const RUN = `${Date.now()}`.slice(-7);
const label = (n: string) => `ANM ${RUN} ${n}`;
const code = (n: string) => `ANM${RUN}${n}`;
const tokens: Record<string, string> = {};
const users: Record<string, Ctx> = {};
const sessionIds: string[] = [];

async function signIn(slug: string, seesCosts: boolean) {
  const profile = await prisma.profiles.findFirst({
    where: { is_active: true, can_view_costs: seesCosts, roles: { slug }, auth_users: { is_active: true } },
    include: { auth_users: true },
  });
  assert.ok(profile?.auth_users, `an active ${slug} account is required`);
  const token = randomBytes(32).toString("hex");
  const session = await prisma.auth_sessions.create({
    data: { user_id: profile.auth_users.id, profile_id: profile.id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3_600_000) },
  });
  sessionIds.push(session.id);
  g.__TEST_SESSION_TOKEN = token;
  tokens[slug] = token;
  users[slug] = await requireUser();
}

function form(values: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries({ category: "Other", purchase_unit: "PCS", ...values })) f.set(k, v);
  return f;
}
const save = (slug: string, values: Record<string, string>) => {
  g.__TEST_SESSION_TOKEN = tokens[slug];
  return addNewMaterialAction(null, form({ submission_id: randomUUID(), ...values }));
};
const item = async (name: string) => (await getOfflineInventoryBalance()).balanceItems.find((b) => b.display_name === name);
const rows = (name: string) =>
  prisma.offline_inventory_movements.findMany({ where: { manual_material_name: { equals: name, mode: "insensitive" }, deleted_at: null }, orderBy: { created_at: "asc" } });

async function closedTotals() {
  const cards = await prisma.work_orders.findMany({ where: { status: "Closed", deleted_at: null }, select: { id: true } });
  const totals = await getJobCardCostTotalsBulk(cards.map((c) => ({ id: c.id, total_labor_cost: 0, total_material_cost: 0 })));
  return JSON.stringify([...totals].sort(([a], [b]) => a.localeCompare(b)));
}
const jobCardPrices = async () =>
  JSON.stringify(await prisma.workOrderRequiredPart.findMany({ orderBy: { id: "asc" }, select: { id: true, estimated_unit_cost: true, confirmed_unit_cost: true } }));
const balances = async () => {
  const { balanceItems, archivedItems } = await getOfflineInventoryBalance();
  return new Map([...balanceItems, ...archivedItems].map((b) => [b.key, `${b.balance}|${b.last_unit_cost}|${b.stock_value}`]));
};

async function order(key: string, name: string, unit: string, quantity: number, unitPrice?: number) {
  return requests.createGeneralInventoryRequest(users.maintenance_manager, {
    purpose: "PO test",
    items: [{ materialName: name, quantity, purchaseUnit: unit, unit, inventoryMaterialKey: key, ...(unitPrice !== undefined ? { unitPrice, priceBasis: "purchase_unit" as const } : {}) }],
  });
}
const lineId = async (requestId: string) => (await prisma.general_inventory_request_items.findFirstOrThrow({ where: { request_id: requestId } })).id;

let balancesBefore: Map<string, string>;
let closedBefore: string;
let jobPricesBefore: string;

describe("Add New Material (disposable DB)", () => {
  before(async () => {
    await signIn("maintenance_manager", true);
    await signIn("maintenance_data_entry", false);
    await signIn("super_admin", true);
    await signIn("store_keeper", false);
    await signIn("technician", false);
    balancesBefore = await balances();
    closedBefore = await closedTotals();
    jobPricesBefore = await jobCardPrices();
  });

  after(async () => {
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("each allowed role registers at zero, with Item Code, Part Number and SS Rec. Code kept apart", async () => {
    for (const [i, slug] of ["maintenance_manager", "maintenance_data_entry", "super_admin"].entries()) {
      const name = label(`role ${i}`);
      const r = await save(slug, { manual_material_name: `  ANM  ${RUN} role ${i} `, item_code: ` ${code(`R${i}`)} `, manual_part_number: `PN-${i}`, ss_rec_code: `SS-${i}` });
      assert.equal(r?.ok, true, JSON.stringify(r));
      const saved = await item(name);
      assert.ok(saved, "spaces in the name are collapsed");
      assert.deepEqual([saved.balance, saved.item_code, saved.part_number, saved.ss_rec_code, saved.last_unit_cost], [0, code(`R${i}`), `PN-${i}`, `SS-${i}`, null]);
    }
    const edit = await getMaterialForEdit(users.super_admin, (await item(label("role 0")))!.key);
    assert.deepEqual([edit.values.itemCode, edit.values.partNumber, edit.values.ssRecCode], [code("R0"), "PN-0", "SS-0"]);
  });

  it("a user without inventory rights is refused and nothing is saved", async () => {
    await assert.rejects(save("technician", { manual_material_name: label("refused") }), /NEXT_REDIRECT/);
    assert.equal((await rows(label("refused"))).length, 0);
  });

  it("switched back to Register only: a left-over quantity and cost are ignored", async () => {
    const name = label("switched back");
    const r = await save("super_admin", { manual_material_name: name, purchase_quantity: "50", purchase_unit_cost: "2" });
    assert.equal(r?.ok, true);
    const [row] = await rows(name);
    assert.deepEqual([Number(row.quantity), row.unit_cost, row.total_cost], [0, null, null]);
  });

  it("Super Admin: opening stock with a barrel-to-litre conversion", async () => {
    const units = { purchase_unit: "BARREL", use_conversion: "on", inventory_unit: "LITER", conversion_quantity: "200", add_opening_stock: "on", purchase_quantity: "2", purchase_unit_cost: "45" };
    assert.equal((await save("super_admin", { ...units, manual_material_name: label("barrel M") }))?.ok, true);
    const [m] = await rows(label("barrel M"));
    assert.deepEqual([Number(m.quantity), m.unit, Number(m.unit_cost), Number(m.total_cost)], [400, "LITER", 0.225, 90]);
    const b = await item(label("barrel M"));
    assert.deepEqual([b?.purchase_unit, b?.conversion_quantity, b?.unit], ["BARREL", 200, "LITER"]);
  });

  it("unit rules still apply: reversed, same unit, missing conversion", async () => {
    const base = { manual_material_name: label("units"), use_conversion: "on" };
    const refused: Record<string, string>[] = [
      { purchase_unit: "PCS", inventory_unit: "BOX", conversion_quantity: "9" },
      { purchase_unit: "PCS", inventory_unit: "PCS", conversion_quantity: "9" },
      { purchase_unit: "BOX", inventory_unit: "PCS" },
      { purchase_unit: "BOX", conversion_quantity: "9" },
    ];
    for (const v of refused) assert.equal((await save("super_admin", { ...base, ...v }))?.ok, false, JSON.stringify(v));
    assert.equal((await rows(label("units"))).length, 0);
  });

  it("an existing material is offered to every role, by name or by Item Code", async () => {
    for (const slug of ["maintenance_manager", "maintenance_data_entry", "super_admin"]) {
      const r = await save(slug, { manual_material_name: label("role 0").toUpperCase(), item_code: code("OTHER") });
      assert.ok(r && !r.ok && r.existing, slug);
      assert.deepEqual([r.existing.name, r.existing.matchedBy, r.existing.itemCode], [label("role 0"), "name", code("R0")]);
      const c = await save(slug, { manual_material_name: label("new name"), item_code: code("r1").toLowerCase() });
      assert.ok(c && !c.ok && c.existing);
      assert.deepEqual([c.existing.name, c.existing.matchedBy], [label("role 1"), "item_code"]);
    }
    assert.equal((await rows(label("role 0"))).length, 1);
    assert.equal((await rows(label("new name"))).length, 0);
  });

  it("an Item Code that only looks alike (\"_\") is not taken for a duplicate", async () => {
    assert.equal((await save("super_admin", { manual_material_name: label("under A"), item_code: code("XAY") }))?.ok, true);
    assert.equal((await save("super_admin", { manual_material_name: label("under B"), item_code: code("X_Y") }))?.ok, true);
  });

  it("five saves at once make one material", async () => {
    const name = label("double click");
    const all = await Promise.all(Array.from({ length: 5 }, () => save("super_admin", { manual_material_name: name, item_code: code("DC"), add_opening_stock: "on", purchase_quantity: "7" })));
    assert.equal(all.filter((r) => r?.ok).length, 1);
    assert.equal((await rows(name)).length, 1);
    assert.equal((await item(name))?.balance, 7);
  });

  it("one Item Code raced by two different names: one is saved, the other names it", async () => {
    const all = await Promise.all(["race A", "race B"].map((n) => save("super_admin", { manual_material_name: label(n), item_code: code("RACE") })));
    assert.equal(all.filter((r) => r?.ok).length, 1);
    const lost = all.find((r) => r && !r.ok);
    assert.ok(lost && !lost.ok && lost.existing?.matchedBy === "item_code", JSON.stringify(lost));
    assert.equal((await rows(label("race A"))).length + (await rows(label("race B"))).length, 1);
  });

  it("Save and receive: allowed roles only, never together with opening stock", async () => {
    const ok = await save("maintenance_data_entry", { manual_material_name: label("receive next"), after_save: "receive", order_quantity: "5" });
    assert.ok(ok?.ok && ok.receiveHref && ok.materialKey);
    const match = await requests.getInventoryMaterialForRequest(users.maintenance_data_entry, ok.materialKey);
    assert.deepEqual([match?.display_name, match?.unit, match?.balance], [label("receive next"), "PCS", 0]);
    assert.equal(await prisma.general_inventory_requests.count({ where: { id: new URLSearchParams(ok.receiveHref.split("?")[1]).get("genPreview")!, status: "Pending" } }), 1);
    const noQuantity = await save("maintenance_data_entry", { manual_material_name: label("no quantity"), after_save: "receive" });
    assert.match(noQuantity && !noQuantity.ok ? noQuantity.error : "", /quantity ordered/);
    // Store Keeper manages stock but cannot create Materials Requests.
    assert.equal((await save("store_keeper", { manual_material_name: label("store"), after_save: "receive", order_quantity: "5" }))?.ok, false);
    assert.equal((await save("super_admin", { manual_material_name: label("both"), after_save: "receive", add_opening_stock: "on", purchase_quantity: "5" }))?.ok, false);
    assert.equal((await rows(label("store"))).length + (await rows(label("both"))).length, 0);
  });

  it("PO examples: difference refused, then the confirmed invoice amount is kept exactly", async () => {
    for (const [name, qty, price, invoice, calculated, unitCost] of [
      ["Redicool", 624, 1.154, 720, 720.096, "1.153846"],
      ["GTX", 416, 0.986, 410, 410.176, "0.985577"],
    ] as const) {
      const material = label(name);
      const saved = await save("maintenance_manager", { manual_material_name: material, item_code: code(name), purchase_unit: "LITER" });
      assert.ok(saved?.ok && saved.materialKey);
      const req = await order(saved.materialKey, material, "LITER", qty, price);
      const itemId = await lineId(req.id);
      assert.equal((await item(material))?.balance, 0, "a request never adds stock");
      const receive = (slug: string, extra: object) => requests.receiveGeneralInventoryRequest(users[slug], { requestId: req.id, items: [{ itemId, receivedQuantity: qty, ...extra }] });
      await assert.rejects(receive("maintenance_manager", { receivedUnitPrice: price, invoiceAmount: invoice }), /Check the invoice/);
      await assert.rejects(receive("store_keeper", { invoiceAmount: invoice, amountChoice: "invoice" }), /permission/);
      assert.equal((await item(material))?.balance, 0, "a refused receipt adds nothing");
      await receive("maintenance_manager", { receivedUnitPrice: price, invoiceAmount: invoice, amountChoice: "invoice" });
      const received = (await rows(material)).find((r) => r.movement_type === "RECEIVED");
      assert.deepEqual([Number(received?.quantity), received?.total_cost?.toFixed(3), received?.unit_cost?.toFixed(6)], [qty, invoice.toFixed(3), unitCost]);
      const line = await prisma.general_inventory_request_items.findUniqueOrThrow({ where: { id: itemId } });
      assert.equal(Number(line.received_unit_price), price, "the invoice's unit price is kept on the request");
      const log = await prisma.audit_logs.findFirst({ where: { entity_id: req.id, action: "general_inventory_request.receipt_amount_confirmed" } });
      assert.deepEqual([(log?.metadata as Record<string, unknown>).calculated_amount, (log?.metadata as Record<string, unknown>).confirmed], [calculated, "invoice"]);
    }
  });

  it("existing material: record and balance shown; opening stock offered to Super Admin only, and only while none is recorded", async () => {
    const name = label("existing");
    const saved = await save("super_admin", { manual_material_name: name, item_code: code("EX"), manual_part_number: "PN-EX", purchase_unit: "LITER" });
    assert.ok(saved?.ok && saved.materialKey);
    const again = async (slug: string) => {
      const r = await save(slug, { manual_material_name: name, purchase_unit: "LITER", ...(slug === "super_admin" ? { add_opening_stock: "on", purchase_quantity: "30" } : {}) });
      assert.ok(r && !r.ok && r.existing, slug);
      return r.existing;
    };
    assert.deepEqual([(await again("super_admin")).canAddOpeningStock, (await again("maintenance_manager")).canAddOpeningStock, (await again("maintenance_data_entry")).canAddOpeningStock], [true, false, false]);
    assert.equal((await item(name))?.balance, 0, "a refused save adds no stock");

    const open = (slug: string, quantity: string) => {
      g.__TEST_SESSION_TOKEN = tokens[slug];
      const f = new FormData();
      f.set("material_key", saved.materialKey!);
      f.set("manual_material_name", "Something else");
      f.set("unit", "BOX");
      f.set("quantity", quantity);
      return addOpeningStockAction(null, f);
    };
    for (const slug of ["maintenance_manager", "maintenance_data_entry", "store_keeper"]) assert.equal((await open(slug, "30"))?.ok, false, slug);
    assert.equal((await rows(name)).length, 1);
    const all = await Promise.all(Array.from({ length: 4 }, () => open("super_admin", "30")));
    assert.equal(all.filter((r) => r?.ok).length, 1, JSON.stringify(all));
    const b = await item(name);
    assert.deepEqual([b?.balance, b?.unit, b?.item_code, b?.part_number], [30, "LITER", code("EX"), "PN-EX"]);
    const now = await again("super_admin");
    assert.deepEqual([now.balance, now.openingStock, now.canAddOpeningStock], [30, 30, false]);
  });

  // Add Opening Stock as the server receives it, from either way in.
  const opening = (slug: string, values: Record<string, string>) => {
    g.__TEST_SESSION_TOKEN = tokens[slug];
    const f = new FormData();
    for (const [k, v] of Object.entries({ category: "Other", quantity: "10", ...values })) f.set(k, v);
    return addOpeningStockAction(null, f);
  };
  const posted = async (name: string) => (await rows(name)).filter((r) => r.movement_type === "OPENING_STOCK" && Number(r.quantity) > 0);
  const registerAt0 = async (name: string, unit = "PCS", extra: Record<string, string> = {}) => {
    const r = await save("super_admin", { manual_material_name: name, purchase_unit: unit, ...extra });
    assert.ok(r?.ok && r.materialKey, JSON.stringify(r));
    return r.materialKey;
  };

  it("Add Opening Stock typed on the page: finds the registered material, posts once, then shows it", async () => {
    const name = label("Typed Direct");
    const key = await registerAt0(name, "BOX", { item_code: code("TD"), manual_part_number: "PN-TD" });
    const typed = { manual_material_name: `  anm   ${RUN}  typed DIRECT `, unit: "BOX", category: "Mechanical Materials", manual_part_number: "PN-OTHER" };
    assert.equal((await opening("super_admin", typed))?.ok, true, "a registration at zero is not opening stock");
    const [row] = await posted(name);
    assert.deepEqual([row.manual_material_name, row.unit, row.manual_part_number, row.category, row.created_by], [name, "BOX", "PN-TD", "Other", users.super_admin.userId]);
    assert.equal((await rows(name)).length, 2, "the registration row stays");
    for (const again of [typed, { material_key: key }]) {
      const r = await opening("super_admin", again);
      assert.ok(r && !r.ok && r.existing, JSON.stringify(r));
      assert.match(r.error, /already recorded.*10 BOX.*Receive Materials/);
      assert.deepEqual([r.existing.key, r.existing.name, r.existing.itemCode, r.existing.openingStock, r.existing.canAddOpeningStock], [key, name, code("TD"), 10, false]);
    }
    assert.equal((await item(name))?.balance, 10);
  });

  it("typed and linked saves at the same moment post once", async () => {
    for (let round = 0; round < 3; round++) {
      const name = label(`mixed ${round}`);
      const key = await registerAt0(name);
      const all = await Promise.all([
        opening("super_admin", { manual_material_name: name.toUpperCase(), unit: "PCS" }),
        opening("super_admin", { material_key: key }),
        opening("super_admin", { manual_material_name: name.replace(" mixed", "   mixed"), unit: "PCS" }),
        opening("super_admin", { material_key: key }),
      ]);
      assert.equal(all.filter((r) => r?.ok).length, 1, JSON.stringify(all));
      assert.ok(all.every((r) => r?.ok || (r && !r.ok && r.existing?.key === key)));
      assert.equal((await posted(name)).length, 1);
      assert.equal((await item(name))?.balance, 10);
    }
  });

  it("a material not registered yet: two typed saves at once, even with other spacing or PCS / NOS, post once", async () => {
    const name = label("brand new");
    const all = await Promise.all([
      opening("super_admin", { manual_material_name: name, unit: "PCS" }),
      opening("super_admin", { manual_material_name: name.replace("brand", " brand "), unit: "PCS" }),
      opening("super_admin", { manual_material_name: name, unit: "NOS" }),
    ]);
    assert.equal(all.filter((r) => r?.ok).length, 1, JSON.stringify(all));
    assert.equal((await rows(name)).length, 1);
  });

  it("same name in different stock units: each has its own opening stock; PCS and Nos are one material to confirm", async () => {
    const name = label("Two Units");
    await registerAt0(name, "BOX");
    await registerAt0(name, "ROLL");
    await registerAt0(name + " B", "BOX");
    assert.equal((await opening("super_admin", { manual_material_name: name, unit: "BOX", quantity: "4" }))?.ok, true);
    const unitBalances = async () => (await getOfflineInventoryBalance()).balanceItems.filter((b) => b.display_name.startsWith(name)).map((b) => `${b.display_name.slice(name.length)}${b.unit}:${b.balance}`).sort();
    assert.deepEqual(await unitBalances(), [" BBOX:0", "BOX:4", "ROLL:0"]);
    assert.equal((await opening("super_admin", { manual_material_name: name, unit: "ROLL", quantity: "6" }))?.ok, true);
    assert.equal((await opening("super_admin", { manual_material_name: name, unit: "BOX", quantity: "4" }))?.ok, false);
    assert.deepEqual(await unitBalances(), [" BBOX:0", "BOX:4", "ROLL:6"]);

    const nos = label("counted");
    const key = await registerAt0(nos, "NOS");
    const r = await opening("super_admin", { manual_material_name: nos, unit: "PCS" });
    assert.ok(r && !r.ok && r.existing);
    assert.deepEqual([r.existing.key, r.existing.unit, r.existing.canAddOpeningStock], [key, "NOS", true]);
    assert.equal((await rows(nos)).length, 1, "nothing posted, no second material");
  });

  it("names that only look alike to a pattern match (_ and \\) stay apart", async () => {
    const exact = label("1_2\\3");
    const other = label("1x2\\3");
    const key = await registerAt0(exact);
    await registerAt0(other);
    assert.equal((await opening("super_admin", { material_key: key }))?.ok, true);
    assert.deepEqual([(await item(exact))?.balance, (await item(other))?.balance], [10, 0]);
    assert.equal((await opening("super_admin", { material_key: key }))?.ok, false);
    assert.equal((await opening("super_admin", { manual_material_name: other, unit: "PCS" }))?.ok, true);
    assert.deepEqual([(await item(exact))?.balance, (await item(other))?.balance], [10, 10]);
  });

  it("whole numbers above zero only; an unknown key, an archived material and other roles are refused", async () => {
    const name = label("refusals");
    const key = await registerAt0(name);
    for (const quantity of ["", "0", "-3", "2.5"]) assert.equal((await opening("super_admin", { material_key: key, quantity }))?.ok, false, quantity);
    assert.equal((await opening("super_admin", { material_key: "manual:not there|pcs" }))?.ok, false);
    for (const slug of ["maintenance_manager", "maintenance_data_entry", "store_keeper"]) {
      const r = await opening(slug, { manual_material_name: name, unit: "PCS" });
      assert.ok(r && !r.ok && /Only a Super Admin/.test(r.error), slug);
      assert.equal((await opening(slug, { material_key: key }))?.ok, false, slug);
    }
    await prisma.inventory_material_settings.create({ data: { manual_material_name: name, unit: "PCS", archived_at: new Date(), archived_by: users.super_admin.userId, created_by: users.super_admin.userId } });
    const both: Record<string, string>[] = [{ manual_material_name: name, unit: "PCS" }, { material_key: key }];
    for (const v of both) {
      const r = await opening("super_admin", v);
      assert.ok(r && !r.ok && /archived/.test(r.error), JSON.stringify(r));
    }
    assert.equal((await rows(name)).length, 1);
  });

  it("opening stock removed by an approved reversal can be entered again", async () => {
    const name = label("reversed");
    const key = await registerAt0(name);
    assert.equal((await opening("super_admin", { material_key: key }))?.ok, true);
    await prisma.offline_inventory_movements.update({ where: { id: (await posted(name))[0].id }, data: { deleted_at: new Date() } });
    assert.equal((await opening("super_admin", { manual_material_name: name, unit: "PCS", quantity: "8" }))?.ok, true);
    assert.equal((await item(name))?.balance, 8);
  });

  // Changes a user's role the way User Management does, and puts it back.
  async function withRole(from: string, to: string, run: () => Promise<void>) {
    const id = users[from].userId;
    const { role_id } = await prisma.profiles.findUniqueOrThrow({ where: { id }, select: { role_id: true } });
    const role = await prisma.roles.findFirstOrThrow({ where: { slug: to } });
    await prisma.profiles.update({ where: { id }, data: { role_id: role.id } });
    try {
      await run();
    } finally {
      await prisma.profiles.update({ where: { id }, data: { role_id } });
    }
  }
  const counts = async () => [await prisma.offline_inventory_movements.count(), await prisma.inventory_material_settings.count()];
  const roles = ["maintenance_manager", "maintenance_data_entry", "store_keeper", "technician"];

  it("opening stock from any other role refuses the whole save, new or existing, on both actions", async () => {
    const name = label("not allowed");
    const known = label("known at zero");
    const key = await registerAt0(known);
    const before = await counts();
    for (const slug of roles) {
      for (const sent of [
        { add_opening_stock: "on", purchase_quantity: "5" },
        { add_opening_stock: "on" },
        { add_opening_stock: "true", purchase_quantity: "5" },
        { purchase_quantity: "5" },
        { purchase_quantity: "abc" },
        { purchase_unit_cost: "2" },
        { add_opening_stock: "on", purchase_quantity: "5", after_save: "receive" },
      ] as Record<string, string>[]) {
        const r = await save(slug, { manual_material_name: name, item_code: code("NA"), minimum_stock_quantity: "3", ...sent });
        assert.ok(r && !r.ok && /Only a Super Admin can add opening stock\. Nothing was saved\./.test(r.error), `${slug} ${JSON.stringify(sent)} ${JSON.stringify(r)}`);
      }
      for (const sent of [{ manual_material_name: name, unit: "PCS" }, { manual_material_name: known, unit: "PCS" }, { material_key: key }] as Record<string, string>[]) {
        const r = await opening(slug, sent);
        assert.ok(r && !r.ok && /Only a Super Admin/.test(r.error), `${slug} ${JSON.stringify(r)}`);
      }
    }
    assert.deepEqual(await counts(), before, "no material, setting or movement was created");
  });

  it("many refused and one allowed save at the same moment: one opening stock", async () => {
    const name = label("mixed roles");
    const all = await Promise.all([
      as("maintenance_manager", () => save("maintenance_manager", { manual_material_name: name, add_opening_stock: "on", purchase_quantity: "5" })),
      as("maintenance_data_entry", () => opening("maintenance_data_entry", { manual_material_name: name, unit: "PCS" })),
      as("super_admin", () => save("super_admin", { manual_material_name: name, add_opening_stock: "on", purchase_quantity: "5" })),
      as("super_admin", () => opening("super_admin", { manual_material_name: name, unit: "PCS", quantity: "5" })),
      as("maintenance_manager", () => opening("maintenance_manager", { manual_material_name: name, unit: "PCS" })),
    ]);
    assert.deepEqual([all[0]?.ok, all[1]?.ok, all[4]?.ok], [false, false, false]);
    assert.equal(all.filter((r) => r?.ok).length, 1, JSON.stringify(all));
    assert.deepEqual([(await rows(name)).length, (await item(name))?.balance], [1, 5]);
  });

  it("role taken away while the form is open: the next save is refused, Register only still works", async () => {
    const name = label("demoted");
    const key = await registerAt0(label("demoted known"));
    await withRole("super_admin", "maintenance_manager", async () => {
      const before = await counts();
      const r = await save("super_admin", { manual_material_name: name, add_opening_stock: "on", purchase_quantity: "5" });
      assert.ok(r && !r.ok && /choose Register only/.test(r.error), JSON.stringify(r));
      assert.equal((await opening("super_admin", { material_key: key }))?.ok, false);
      // A save that started with the old role still in memory.
      const stale = { key: { key }, typed: { typed: { name, unit: "PCS", category: "Other", partNumber: null, ssRecCode: null } } };
      const rest = { quantity: 5, movementDate: new Date(), location: null, reference: null, remarks: null };
      for (const material of Object.values(stale)) await assert.rejects(recordOpeningStock(users.super_admin, { material, ...rest }), /Only a Super Admin/);
      assert.deepEqual(await counts(), before);
      assert.equal((await save("super_admin", { manual_material_name: name }))?.ok, true);
      assert.equal((await item(name))?.balance, 0);
    });
    await withRole("maintenance_manager", "super_admin", async () => {
      assert.equal((await opening("maintenance_manager", { manual_material_name: name, unit: "PCS", quantity: "5" }))?.ok, true, "a new Super Admin may");
    });
    assert.equal((await opening("maintenance_manager", { manual_material_name: label("after"), unit: "PCS" }))?.ok, false);
  });

  it("role taken away at the same moment as the save: the save waits for it and is refused", async () => {
    const id = users.super_admin.userId;
    const { role_id } = await prisma.profiles.findUniqueOrThrow({ where: { id }, select: { role_id: true } });
    const manager = await prisma.roles.findFirstOrThrow({ where: { slug: "maintenance_manager" } });
    const name = label("same moment");
    let result: ReturnType<typeof save> | undefined;
    try {
      await prisma.$transaction(async (tx) => {
        await tx.profiles.update({ where: { id }, data: { role_id: manager.id } });
        result = save("super_admin", { manual_material_name: name, add_opening_stock: "on", purchase_quantity: "5" });
        await new Promise((done) => setTimeout(done, 1500));
      }, { timeout: 10_000 });
      const r = await result;
      assert.ok(r && !r.ok && /Only a Super Admin/.test(r.error), JSON.stringify(r));
    } finally {
      await prisma.profiles.update({ where: { id }, data: { role_id } });
    }
    assert.equal((await rows(name)).length, 0);
  });

  it("Manager and Data Entry still register at zero and receive the delivery", async () => {
    for (const slug of ["maintenance_manager", "maintenance_data_entry"]) {
      const name = label(`delivery ${slug}`);
      const r = await save(slug, { manual_material_name: name });
      assert.ok(r?.ok && !r.receiveHref && r.materialKey, slug);
      const req = await requests.createGeneralInventoryRequest(users[slug], { purpose: "Stock", items: [{ materialName: name, quantity: 12, purchaseUnit: "PCS", unit: "PCS", inventoryMaterialKey: r.materialKey }] });
      assert.equal((await item(name))?.balance, 0);
      await requests.receiveGeneralInventoryRequest(users[slug], { requestId: req.id, items: [{ itemId: await lineId(req.id), receivedQuantity: 9 }] });
      assert.equal((await item(name))?.balance, 9, slug);
      assert.deepEqual((await rows(name)).map((m) => [m.movement_type, Number(m.quantity)]), [["OPENING_STOCK", 0], ["RECEIVED", 9]]);
    }
  });

  it("two receipts at once post the stock once", async () => {
    const material = label("role 1");
    const saved = await item(material);
    const req = await order(saved!.key, material, "PCS", 10);
    const itemId = await lineId(req.id);
    const all = await Promise.allSettled(Array.from({ length: 4 }, () => requests.receiveGeneralInventoryRequest(users.super_admin, { requestId: req.id, items: [{ itemId, receivedQuantity: 6 }] })));
    assert.equal(all.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal((await item(material))?.balance, 6);
  });

  it("no other material's balance or cost and no closed Job Card total changed; no Job Card price was written", async () => {
    const now = await balances();
    for (const [key, value] of balancesBefore) assert.equal(now.get(key), value, key);
    assert.equal(await closedTotals(), closedBefore);
    assert.equal(await jobCardPrices(), jobPricesBefore);
  });
});
