// Verify Price on pending standalone Materials Requests — REAL, DISPOSABLE
// PostgreSQL database only ("_test"). Switches and data are put back at the end.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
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
const general = await import("@/lib/backend/general-inventory-requests/service");
const verification = await import("@/lib/backend/general-inventory-requests/price-verification");
const actions = await import("@/app/actions/general-inventory-requests");
const { PRICE_PERMISSION_CHANGED_MESSAGE: CHANGED } = await import("@/lib/permissions/material-prices");
const { VERIFY_PRICE_FIRST_MESSAGE: ASK } = await import("@/lib/materials/receipt-price");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `RPV-${Date.now()}`;
const DE = "maintenance_data_entry";
const MM = "maintenance_manager";
const STALE = /changed while you were checking it/;
const tokens = new Map<string, string>();
const sessionIds: string[] = [];
let admin: Ctx;
let managerCosts: { id: string; can_view_costs: boolean };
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
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** A request as saved before price verification existed: priced lines without a stamp. */
async function oldRequest(lines: { price: number | null; barrel?: boolean; qty?: number }[] = [{ price: 8.888 }]) {
  const de = await signInAs(DE);
  const row = await prisma.general_inventory_requests.create({
    data: {
      request_number: `${RUN}-${++seq}`,
      purpose: RUN,
      requested_by_id: de.userId,
      items: {
        create: lines.map((l, i) => ({
          material_name: `${RUN} M${seq}-${i}`,
          quantity_requested: l.qty ?? (l.barrel ? 1 : 2),
          unit: l.barrel ? "BARREL" : "Nos",
          unit_price: l.price,
          entered_unit_price: l.price,
          price_basis: l.price === null ? null : "purchase_unit",
          ...(l.barrel ? { inventory_unit: "LITER", conversion_quantity: 200, request_unit: "LITER", request_quantity: 200 } : { request_unit: "Nos", request_quantity: l.qty ?? 2 }),
        })),
      },
    },
  });
  return row.id;
}
const itemsOf = (id: string) => prisma.general_inventory_request_items.findMany({ where: { request_id: id }, orderBy: { material_name: "asc" } });
const requestOf = (id: string) => prisma.general_inventory_requests.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { material_name: "asc" } } } });
/** What a form opened now would send. */
async function form(id: string, price?: string): Promise<Parameters<typeof verification.verifyGeneralInventoryRequestPrices>[1]> {
  return {
    requestId: id,
    items: (await itemsOf(id))
      .filter((i) => i.unit_price !== null)
      .map((i) => ({ itemId: i.id, confirmedPrice: price ?? Number(i.unit_price).toFixed(3), shown: { unitPrice: Number(i.unit_price), unit: i.unit, inventoryUnit: i.inventory_unit, conversionQuantity: num(i.conversion_quantity) } })),
  };
}
const verify = async (ctx: Ctx, id: string, price?: string) => verification.verifyGeneralInventoryRequestPrices(ctx, await form(id, price));
const receive = async (ctx: Ctx, id: string, qty?: number) =>
  general.receiveGeneralInventoryRequest(ctx, { requestId: id, items: (await itemsOf(id)).map((i) => ({ itemId: i.id, receivedQuantity: qty ?? Number(i.quantity_requested) })) });
const movementsOf = async (id: string) => {
  const names = (await itemsOf(id)).map((i) => i.material_name);
  return (await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: { in: names } }, orderBy: { manual_material_name: "asc" } })).map((m) => [Number(m.quantity), m.unit, num(m.unit_cost), num(m.total_cost)]);
};
const auditsOf = (id: string) => prisma.audit_logs.findMany({ where: { entity_id: id, action: verification.REQUEST_PRICE_VERIFIED_AUDIT_ACTION }, orderBy: { created_at: "asc" } });

/** Everything these tests must never touch. */
async function outsideState() {
  const rows = await prisma.$queryRaw<Array<{ h: string }>>`
    SELECT md5(coalesce(string_agg(md5(m::text), '' ORDER BY m.id), '')) h FROM offline_inventory_movements m WHERE coalesce(m.manual_material_name, '') NOT LIKE ${RUN + "%"}
    UNION ALL SELECT md5(coalesce(string_agg(md5(i::text), '' ORDER BY i.id), '')) FROM general_inventory_request_items i WHERE i.material_name NOT LIKE ${RUN + "%"}
    UNION ALL SELECT md5(coalesce(string_agg(md5(p::text), '' ORDER BY p.id), '')) FROM parts_request_items p`;
  return JSON.stringify(rows);
}

describe("Verify Price on standalone Materials Requests (disposable DB)", () => {
  before(async () => {
    admin = await signInAs("super_admin");
    original = (await getMaterialPriceSettings(admin)).settings;
    const mm = await signInAs(MM);
    managerCosts = { id: mm.userId, can_view_costs: mm.profile.can_view_costs };
    outside = await outsideState();
  });
  beforeEach(async () => {
    await set(MM, "receipt", true);
    await prisma.profiles.update({ where: { id: managerCosts.id }, data: { can_view_costs: true } });
  });
  after(async () => {
    for (const role of [DE, MM]) await set(role, "receipt", original[role as typeof MM].receipt);
    await prisma.profiles.update({ where: { id: managerCosts.id }, data: { can_view_costs: managerCosts.can_view_costs } });
    await prisma.offline_inventory_movements.deleteMany({ where: { manual_material_name: { startsWith: RUN } } });
    await prisma.general_inventory_requests.deleteMany({ where: { purpose: RUN } });
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    g.__TEST_SESSION_TOKEN = undefined;
    await prisma.$disconnect();
  });

  it("8.888 confirmed: receipt is blocked before, Data Entry receives at 8.888 after; verifying receives nothing", async () => {
    const id = await oldRequest();
    const de = await signInAs(DE);
    await assert.rejects(receive(de, id), { message: ASK });
    await assert.rejects(receive(admin, id), { message: ASK });
    const before = await requestOf(id);
    const mm = await signInAs(MM);
    await verify(mm, id);
    const after = await requestOf(id);
    assert.deepEqual(await movementsOf(id), [], "no stock");
    assert.deepEqual([after.status, after.completed_at, after.updated_at], [before.status, before.completed_at, before.updated_at]);
    const stamp = { authorized_unit_price: null, price_authorized_by: null, price_authorized_at: null };
    assert.deepEqual({ ...after.items[0], ...stamp }, before.items[0], "only the stamp was written");
    assert.deepEqual([num(after.items[0].authorized_unit_price), after.items[0].price_authorized_by], [8.888, mm.userId]);
    const [audit] = await auditsOf(id);
    const m = audit.metadata as Record<string, unknown>;
    assert.deepEqual([audit.actor_id, m.original_unit_price, m.confirmed_unit_price, m.purchase_unit, m.stock_unit, m.conversion_quantity, m.corrected, m.verified_by_name], [mm.userId, 8.888, 8.888, "Nos", "Nos", 1, false, mm.profile.full_name]);
    await receive(await signInAs(DE), id);
    assert.deepEqual(await movementsOf(id), [[2, "Nos", 8.888, 17.776]]);
  });

  it("corrected to 5.555: original kept in the record; Data Entry cannot replace it", async () => {
    const id = await oldRequest();
    await verify(await signInAs(MM), id, "5.555");
    const [item] = await itemsOf(id);
    assert.deepEqual([num(item.unit_price), num(item.authorized_unit_price), num(item.quantity_requested)], [5.555, 5.555, 2]);
    const shown = (await verification.getRequestPriceVerifications(prisma, id)).get(item.id)!;
    assert.deepEqual([shown.original, shown.confirmed], [8.888, 5.555]);
    const de = await signInAs(DE);
    await assert.rejects(general.receiveGeneralInventoryRequest(de, { requestId: id, items: [{ itemId: item.id, receivedQuantity: 2, receivedUnitPrice: 8.888 }] }), { message: CHANGED });
    await receive(de, id);
    assert.deepEqual(await movementsOf(id), [[2, "Nos", 5.555, 11.11]]);
  });

  it("25.000 per 200 L barrel: Data Entry receives at 0.125 per litre, conversion recorded", async () => {
    const id = await oldRequest([{ price: 25, barrel: true }]);
    await verify(await signInAs(MM), id);
    const m = (await auditsOf(id))[0].metadata as Record<string, unknown>;
    assert.deepEqual([m.purchase_unit, m.stock_unit, m.conversion_quantity, m.confirmed_price_per_stock_unit], ["BARREL", "LITER", 200, 0.125]);
    await receive(await signInAs(DE), id);
    assert.deepEqual(await movementsOf(id), [[200, "LITER", 0.125, 25]]);
  });

  it("several lines: only the priced ones wait; all are confirmed together or none", async () => {
    const id = await oldRequest([{ price: 8.888 }, { price: null }, { price: 25, barrel: true }]);
    const mm = await signInAs(MM);
    const f = await form(id);
    await assert.rejects(verification.verifyGeneralInventoryRequestPrices(mm, { ...f, items: f.items.slice(0, 1) }), STALE);
    await assert.rejects(verification.verifyGeneralInventoryRequestPrices(mm, { ...f, items: [f.items[0], f.items[0]] }), STALE);
    assert.equal((await auditsOf(id)).length, 0);
    await verification.verifyGeneralInventoryRequestPrices(mm, f);
    await receive(await signInAs(DE), id);
    assert.deepEqual(await movementsOf(id), [[2, "Nos", 8.888, 17.776], [2, "Nos", null, null], [200, "LITER", 0.125, 25]]);
  });

  it("a request that never had a price is received as before; there is nothing to verify", async () => {
    const id = await oldRequest([{ price: null }]);
    const [item] = await itemsOf(id);
    const f = { requestId: id, items: [{ itemId: item.id, confirmedPrice: "4", shown: { unitPrice: 0, unit: "Nos", inventoryUnit: null, conversionQuantity: null } }] };
    await assert.rejects(verification.verifyGeneralInventoryRequestPrices(await signInAs(MM), f), STALE);
    await receive(await signInAs(DE), id);
    assert.deepEqual(await movementsOf(id), [[2, "Nos", null, null]]);
  });

  it("Data Entry can never verify, even directly, with the receiving switch on and cost access", async () => {
    const id = await oldRequest();
    await set(DE, "receipt", true);
    const de = await signInAs(DE);
    const f = await form(id);
    assert.deepEqual(await actions.verifyGeneralInventoryRequestPricesAction(f), { ok: false, error: "Only the Maintenance Manager can verify request prices." });
    const costly = { ...de, profile: { ...de.profile, can_view_costs: true }, permissions: [...de.permissions, "costs.view", "material_prices.edit_receipt"] } as Ctx;
    await assert.rejects(verification.verifyGeneralInventoryRequestPrices(costly, f), /Only the Maintenance Manager/);
    // A context that only claims to be the Manager is checked against the database.
    const forged = { ...costly, role: { ...(await signInAs(MM)).role! } } as Ctx;
    await assert.rejects(verification.verifyGeneralInventoryRequestPrices(forged, f), { message: CHANGED });
    await set(DE, "receipt", false);
    assert.equal(num((await itemsOf(id))[0].authorized_unit_price), null);
  });

  it("Manager without cost access, or with the switch turned off (also while the form was open), is refused", async () => {
    const id = await oldRequest();
    const open = await signInAs(MM);
    const f = await form(id);
    await prisma.profiles.update({ where: { id: managerCosts.id }, data: { can_view_costs: false } });
    await assert.rejects(verification.verifyGeneralInventoryRequestPrices(open, f), { message: CHANGED });
    await signInAs(MM);
    assert.deepEqual(await actions.verifyGeneralInventoryRequestPricesAction(f), { ok: false, error: CHANGED });
    await prisma.profiles.update({ where: { id: managerCosts.id }, data: { can_view_costs: true } });
    await set(MM, "receipt", false);
    await assert.rejects(verification.verifyGeneralInventoryRequestPrices(open, f), { message: CHANGED });
    await signInAs(MM);
    assert.deepEqual(await actions.verifyGeneralInventoryRequestPricesAction(f), { ok: false, error: CHANGED });
    assert.equal(num((await itemsOf(id))[0].authorized_unit_price), null);
    await verification.verifyGeneralInventoryRequestPrices(admin, f); // Super Admin needs no switch
  });

  it("a price, unit or conversion changed afterwards needs verification again; other edits do not", async () => {
    const mm = await signInAs(MM);
    for (const data of [{ unit_price: 9 }, { unit: "DRUM" }, { inventory_unit: "GALLON" }, { conversion_quantity: 100 }, { unit: "DRUM", conversion_quantity: null, inventory_unit: null }]) {
      const id = await oldRequest([{ price: 25, barrel: true }]);
      await verify(mm, id);
      await prisma.general_inventory_request_items.updateMany({ where: { request_id: id }, data: { remarks: "note", quantity_requested: 3 } });
      assert.equal(num((await itemsOf(id))[0].authorized_unit_price), 25);
      await prisma.general_inventory_request_items.updateMany({ where: { request_id: id }, data });
      const [item] = await itemsOf(id);
      assert.deepEqual([item.authorized_unit_price, item.price_authorized_by, item.price_authorized_at], [null, null, null], JSON.stringify(data));
      await assert.rejects(receive(await signInAs(DE), id), { message: ASK });
      await verify(mm, id);
      await receive(await signInAs(DE), id);
      assert.equal((await auditsOf(id)).length, 2);
    }
  });

  it("a stale form is refused: price, unit or conversion changed since it was opened", async () => {
    const mm = await signInAs(MM);
    for (const data of [{ unit_price: 9 }, { unit: "DRUM" }, { conversion_quantity: 100 }]) {
      const id = await oldRequest([{ price: 25, barrel: true }]);
      const f = await form(id, "24");
      await prisma.general_inventory_request_items.updateMany({ where: { request_id: id }, data });
      await assert.rejects(verification.verifyGeneralInventoryRequestPrices(mm, f), STALE);
      assert.equal(num((await itemsOf(id))[0].authorized_unit_price), null);
    }
  });

  it("two confirmations at once: one is saved, the other is told; repeated 5 times", async () => {
    const mm = await signInAs(MM);
    for (let i = 0; i < 5; i++) {
      const id = await oldRequest();
      const [a, b] = [await form(id, "5.555"), await form(id, "6.666")];
      const results = await Promise.allSettled([verification.verifyGeneralInventoryRequestPrices(mm, a), verification.verifyGeneralInventoryRequestPrices(admin, b)]);
      assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
      assert.match(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.message), STALE);
      const winner = results[0].status === "fulfilled" ? 5.555 : 6.666;
      assert.equal(num((await itemsOf(id))[0].unit_price), winner);
      assert.equal((await auditsOf(id)).length, 1);
    }
  });

  it("verifying and receiving at once never mix; two receipts at once add the stock once", async () => {
    const mm = await signInAs(MM);
    const de = await signInAs(DE);
    for (let i = 0; i < 4; i++) {
      const id = await oldRequest();
      const f = await form(id, "5.555");
      const [v, r] = await Promise.allSettled([verification.verifyGeneralInventoryRequestPrices(mm, f), receive(de, id)]);
      assert.equal(v.status, "fulfilled");
      if (r.status === "rejected") {
        assert.equal(r.reason.message, ASK);
        const both = await Promise.allSettled([receive(de, id), receive(de, id)]);
        assert.deepEqual(both.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
      }
      assert.deepEqual(await movementsOf(id), [[2, "Nos", 5.555, 11.11]]);
    }
  });

  it("a request already received cannot be verified and its receipt stays as it is", async () => {
    const id = await oldRequest();
    await prisma.general_inventory_requests.update({ where: { id }, data: { status: "Completed", completed_at: new Date() } });
    const before = JSON.stringify(await requestOf(id));
    await assert.rejects(verify(await signInAs(MM), id, "5.555"), /already been received or cancelled/);
    assert.equal(JSON.stringify(await requestOf(id)), before);
    assert.equal((await auditsOf(id)).length, 0);
  });

  it("only a valid price is accepted; zero is a real price", async () => {
    const mm = await signInAs(MM);
    const id = await oldRequest();
    for (const bad of ["", "abc", "-1", "1.2345", "NaN", "1e3x"]) await assert.rejects(verify(mm, id, bad), /Enter a price of 0 or more/, bad);
    await verify(mm, id, "0");
    await receive(await signInAs(DE), id);
    assert.deepEqual(await movementsOf(id), [[2, "Nos", 0, 0]]);
  });

  it("receiving less than requested completes the request; the rest moves to a new request at the verified price", async () => {
    const id = await oldRequest([{ price: 8.888, qty: 5 }]);
    await verify(await signInAs(MM), id);
    const de = await signInAs(DE);
    const itemId = (await requestOf(id)).items[0].id;
    await assert.rejects(receive(de, id, 2), /Confirm the amount for 2: 17\.776 KWD/);
    const done = await general.receiveGeneralInventoryRequest(de, { requestId: id, items: [{ itemId, receivedQuantity: 2, amountChoice: "calculated" }] });
    const next = await requestOf(done.followUp!.id);
    assert.deepEqual([next.status, num(next.items[0].quantity_requested), num(next.items[0].unit_price), num(next.items[0].authorized_unit_price)], ["Pending", 3, 8.888, 8.888]);
    const r = await requestOf(id);
    assert.deepEqual([r.status, num(r.items[0].quantity_requested), num(r.items[0].received_quantity)], ["Completed", 5, 2]);
    await assert.rejects(receive(de, id, 3), /already been received or cancelled/);
    assert.deepEqual(await movementsOf(id), [[2, "Nos", 8.888, 17.776]]);
  });

  it("earlier movements, other requests and Job Card requests are untouched", async () => {
    assert.equal(await outsideState(), outside);
  });
});
