// Default Job Card Price and material price permissions — switches, every
// write path, already-open forms, conflicts, closure, history, and proof that
// stock, valuation and closed Job Cards never change.
// REAL, DISPOSABLE PostgreSQL database only (DATABASE_URL must end in "_test").
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { register } from "node:module";
import { after, afterEach, before, describe, it } from "node:test";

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
const creation = await import("@/lib/backend/work-orders/job-card-creation");
const { setDefaultJobCardPrice, getDefaultPriceHistory, getDefaultJobCardPrices } = await import("@/lib/backend/material-prices/default-prices");
const { withBackendTransaction } = await import("@/lib/backend/shared/transaction");
const { setMaterialPriceRight, getMaterialPriceSettings, hasPriceRightNow } = await import("@/lib/backend/material-prices/permissions");
const { saveJobCardMaterialPrices } = await import("@/lib/backend/work-orders/material-cost-review");
const { getClosureReviewDetailAction } = await import("@/app/actions/closure-requests");
const inventoryActions = await import("@/app/actions/offline-inventory");
const masterActions = await import("@/app/actions/material-master");
const { saveJobCardEditAction } = await import("@/app/actions/maintenance");
const { saveMaterialsWizard } = await import("@/app/actions/phase4");
const { getOfflineInventoryBalance, buildBalanceKey } = await import("@/lib/store/offline-inventory-data");
const { getJobCardCostSummary } = await import("@/lib/work-orders/job-card-cost-summary");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const hours = await import("@/lib/backend/work-orders/manager-work-hours");
const service = await import("@/lib/backend/work-orders/service");
const { MATERIAL_PRICE_RIGHTS, MATERIAL_PRICE_ROLES, PRICE_PERMISSION_CHANGED_MESSAGE: CHANGED } = await import("@/lib/permissions/material-prices");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `MPP-${Date.now()}`;
const startedAt = new Date();
const sessionIds: string[] = [];
const workOrderIds = new Set<string>();
const tokens = new Map<string, string>();
let assetId = "";
let creatorId = "";
let admin: Ctx;
let snapshot = "";

async function signInAs(slug: string): Promise<Ctx> {
  if (!tokens.has(slug)) {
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
    tokens.set(slug, token);
  }
  g.__TEST_SESSION_TOKEN = tokens.get(slug);
  return requireUser();
}
// The starting switches: Data Entry has no issue / receipt price right.
const startsOn = (role: string, r: string) => !(role === "maintenance_data_entry" && (r === "issue" || r === "receipt"));
const right = (role: string, r: string, enabled: boolean) => setMaterialPriceRight(admin, { role, right: r, enabled });
const DE = "maintenance_data_entry";
const MM = "maintenance_manager";

const name = (s: string) => `${RUN} ${s}`;
const keyOf = (n: string) => buildBalanceKey({ part_id: null, manual_material_name: n, unit: "Nos" });
const receive = (n: string, qty: number, unitCost: number | null) =>
  prisma.offline_inventory_movements.create({
    data: { movement_type: "RECEIVED", movement_date: new Date(Date.now() - 86_400_000), manual_material_name: n, quantity: qty, unit: "Nos", unit_cost: unitCost, total_cost: unitCost !== null ? qty * unitCost : null, created_by: creatorId },
  });
const defaultOf = async (n: string) => (await getDefaultJobCardPrices(prisma, [keyOf(n)])).get(keyOf(n)) ?? null;
const setDefault = (ctx: Ctx, n: string, price: string, expected: number | null) => setDefaultJobCardPrice(ctx, { key: keyOf(n), price, expected });

type Line = { name?: string; manual?: string; qty?: string; cost?: string; useDefault?: boolean; seen?: string };
function wizardForm(label: string, lines: Line[]) {
  const fd = new FormData();
  const base = { intent: "submit_for_approval", asset_id: assetId, ordered_by: `${RUN} ${label}`, date_of_order: "2026-12-26", maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", operator_complaint: "Material price test", req_parts_inventory_first: "1" };
  for (const [k, v] of Object.entries(base)) fd.set(k, v);
  lines.forEach((l, i) => {
    fd.set(`req_part_entry_type_${i}`, l.manual ? "manual" : "inventory");
    fd.set(`req_part_description_${i}`, l.manual ?? l.name!);
    if (!l.manual) fd.set(`req_part_material_key_${i}`, keyOf(l.name!));
    fd.set(`req_part_quantity_${i}`, l.qty ?? "1");
    fd.set(`req_part_entered_unit_${i}`, l.manual ? "JOB" : "Nos");
    if (l.cost !== undefined) fd.set(`req_part_unit_cost_${i}`, l.cost);
    if (l.useDefault) fd.set(`req_part_use_default_${i}`, "1");
    if (l.useDefault) fd.set(`req_part_default_seen_${i}`, l.seen ?? "");
  });
  return fd;
}
async function create(ctx: Ctx, label: string, lines: Line[]) {
  const r = await creation.createJobCardFromForm(ctx, wizardForm(label, lines), { submissionId: randomUUID(), correlationId: randomUUID(), route: "test" });
  if (r.ok) workOrderIds.add(r.jobCard.id);
  return r;
}
async function createOk(ctx: Ctx, label: string, lines: Line[]) {
  const r = await create(ctx, label, lines);
  assert.ok(r.ok, !r.ok ? r.message : "");
  return r.jobCard.id;
}
async function refusedCreate(ctx: Ctx, label: string, lines: Line[]) {
  const r = await create(ctx, label, lines);
  assert.ok(!r.ok, "must be refused");
  assert.equal(await prisma.work_orders.count({ where: { ordered_by: `${RUN} ${label}` } }), 0, "nothing saved");
  return r;
}
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const rowsOf = (id: string) => prisma.workOrderRequiredPart.findMany({ where: { work_order_id: id }, orderBy: [{ created_at: "asc" }, { id: "asc" }] });
const pricesOf = async (id: string) => (await rowsOf(id)).map((r) => num(r.estimated_unit_cost));

async function edit(id: string, fields: Record<string, string>) {
  const wo = await prisma.work_orders.findUniqueOrThrow({ where: { id } });
  const f = new FormData();
  const base = { id, edit_version: wo.updated_at.toISOString(), ordered_by: wo.ordered_by!, date_of_order: "2026-12-26", maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", operator_complaint: "Material price test" };
  for (const [k, v] of Object.entries({ ...base, ...fields })) f.set(k, v);
  try {
    return await saveJobCardEditAction(null, f);
  } catch (error) {
    if (String((error as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT")) return "saved" as const;
    throw error;
  }
}
/** The Edit form's fields for existing inventory rows, with an optional new price per row. */
async function editFields(id: string, prices: Record<number, string>, opts: { postPrices?: boolean } = {}) {
  const rows = (await rowsOf(id)).filter((r) => r.entry_type !== "manual");
  const f: Record<string, string> = { inv_req_present: "1" };
  if (opts.postPrices !== false) f.inv_req_price_present = "1";
  rows.forEach((r, i) => {
    Object.assign(f, { [`inv_req_id_${i}`]: r.id, [`inv_req_qty_${i}`]: String(Number(r.quantity_required)), [`inv_req_unit_${i}`]: r.unit_of_measure });
    if (opts.postPrices !== false) f[`inv_req_price_${i}`] = prices[i] ?? (r.estimated_unit_cost === null ? "" : Number(r.estimated_unit_cost).toFixed(3));
  });
  return f;
}
async function issue(id: string, n: string, qty: number, unitCost: number | null) {
  return prisma.offline_inventory_movements.create({
    data: {
      movement_type: "ISSUED", movement_date: new Date(), manual_material_name: n, quantity: qty, unit: "Nos", related_work_order_id: id, created_by: creatorId,
      unit_cost: unitCost, total_cost: unitCost !== null ? qty * unitCost : null, unit_cost_source: unitCost !== null ? "manual" : null,
    },
  });
}
async function readyForClosure(id: string, by: Ctx) {
  await prisma.jobCardRequirementConfirmation.create({ data: { work_order_id: id, requirement: "workers", reason: "test", confirmed_by: by.userId } });
  await prisma.work_orders.update({ where: { id }, data: { status: "Closure Requested" } });
}
const fp = (id: string) => hours.getWorkTimeFingerprint(prisma, id);
const summary = async (ctx: Ctx, id: string) => (await getJobCardCostSummary(ctx, id, await getMaterialFulfillmentForWorkOrder(prisma, id)))!;

/** Stock, valuation, movements, closed cards and other permissions — everything outside this run. */
async function fingerprintOfEverythingElse() {
  const [movements, closed, perms, balance] = await Promise.all([
    prisma.$queryRaw`select md5(string_agg(m::text, '|' order by m.id)) h from offline_inventory_movements m where coalesce(m.manual_material_name,'') not like ${RUN + "%"}`,
    prisma.$queryRaw`select md5(coalesce(string_agg(w::text || coalesce(r::text,''), '|' order by w.id, r.id),'')) h from work_orders w left join work_order_required_parts r on r.work_order_id = w.id where w.ordered_by not like ${RUN + "%"}`,
    prisma.$queryRaw`select md5(string_agg(rp.role_id::text || rp.permission_id::text, '|' order by rp.role_id, rp.permission_id)) h from role_permissions rp join permissions p on p.id = rp.permission_id where p.key not like 'material_prices.%'`,
    getOfflineInventoryBalance(),
  ]);
  const others = balance.balanceItems.filter((b) => !b.display_name.startsWith(RUN)).map((b) => [b.key, b.balance, b.stock_value, b.last_unit_cost]);
  return JSON.stringify([movements, closed, perms, others]);
}

describe("Default Job Card Price and price permissions (disposable DB)", () => {
  before(async () => {
    admin = await signInAs("super_admin");
    creatorId = admin.userId;
    assetId = (await prisma.assets.findFirstOrThrow({ where: { deleted_at: null }, select: { id: true } })).id;
    snapshot = await fingerprintOfEverythingElse();
    for (const n of ["Filter", "Belt", "Hose", "Pump", "Lamp", "Race"]) await receive(name(n), 50, n === "Belt" ? 7 : null);
  });
  afterEach(async () => {
    // Every test starts from the default switches.
    for (const role of MATERIAL_PRICE_ROLES) for (const r of MATERIAL_PRICE_RIGHTS) if (!(role === DE && r === "closure")) await right(role, r, startsOn(role, r));
  });
  after(async () => {
    g.__TEST_SESSION_TOKEN = undefined;
    const ids = [...workOrderIds];
    const w = { work_order_id: { in: ids } };
    await prisma.inventory_default_price_changes.deleteMany({ where: { material_name: { startsWith: RUN } } });
    await prisma.job_card_material_cost_changes.deleteMany({ where: w });
    await prisma.offline_inventory_movements.deleteMany({ where: { manual_material_name: { startsWith: RUN } } });
    await prisma.inventory_material_settings.deleteMany({ where: { manual_material_name: { startsWith: RUN } } });
    const requests = await prisma.parts_requests.findMany({ where: w, select: { id: true } });
    await prisma.parts_request_items.deleteMany({ where: { parts_request_id: { in: requests.map((r) => r.id) } } });
    await prisma.parts_requests.deleteMany({ where: w });
    await prisma.approvals.deleteMany({ where: w });
    await prisma.jobCardRequirementConfirmation.deleteMany({ where: w });
    await prisma.workOrderRequiredPart.deleteMany({ where: w });
    await prisma.audit_logs.deleteMany({ where: { OR: [{ entity_id: { in: ids } }, { action: "settings.material_price_permission.update", created_at: { gte: startedAt } }] } }).catch(() => {});
    await prisma.notifications.deleteMany({ where: { entity_id: { in: ids } } }).catch(() => {});
    await prisma.workflowInstance.deleteMany({ where: { entity_id: { in: ids } } }).catch(() => {});
    await prisma.work_orders.deleteMany({ where: { id: { in: ids } } });
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("starting state: both roles edit defaults and Job Card prices, only the Manager edits at closure, no default is filled in", async () => {
    const { settings } = await getMaterialPriceSettings(admin);
    assert.deepEqual(settings, {
      [DE]: { default: true, job_card: true, closure: false, issue: false, request: true, receipt: false, inventory_cost: true },
      [MM]: { default: true, job_card: true, closure: true, issue: true, request: true, receipt: true, inventory_cost: true },
    });
    assert.equal(await defaultOf(name("Belt")), null, "a receipt cost is never copied into the default");
  });

  it("no default → 2.500 for two filters is 5.000; without the tick the default stays blank, with it the next card starts at 2.500", async () => {
    const de = await signInAs(DE);
    const first = await createOk(de, "first", [{ name: name("Filter"), qty: "2", cost: "2.500" }]);
    assert.deepEqual(await pricesOf(first), [2.5]);
    assert.equal(await defaultOf(name("Filter")), null);
    const second = await createOk(de, "second", [{ name: name("Filter"), qty: "2", cost: "2.500", useDefault: true }]);
    assert.equal(await defaultOf(name("Filter")), 2.5);
    const found = await inventoryActions.searchOfflineInventoryMaterialsAction(name("Filter"));
    assert.equal(found[0].default_job_card_price, 2.5, "offered to the next Job Card");
    assert.equal(found[0].last_unit_cost, null, "Data Entry still receives no stock cost");
    const manager = await signInAs(MM);
    assert.equal((await setDefault(manager, name("Filter"), "3.000", 2.5)).status, "saved");
    assert.deepEqual([await pricesOf(first), await pricesOf(second)], [[2.5], [2.5]], "saved cards keep their price");
    await issue(first, name("Filter"), 2, null);
    const s = await summary(manager, first);
    assert.equal(s.materialCostTotal, 5, "the saved price is used, not the new default");
    const history = await getDefaultPriceHistory(manager, keyOf(name("Filter")));
    assert.deepEqual(history.map((h) => [h.previous, h.next, h.source, h.jobCard?.id ?? null]), [[2.5, 3, "inventory_control", null], [null, 2.5, "job_card", second]]);
    assert.ok(history.every((h) => h.by !== "Unknown" && h.at));
  });

  it("an inventory default never enters closure costs: a line without a price stays unknown", async () => {
    const de = await signInAs(DE);
    const id = await createOk(de, "no live default", [{ name: name("Hose"), qty: "1", cost: "" }]);
    await setDefault(admin, name("Hose"), "9.000", null);
    await issue(id, name("Hose"), 1, null);
    const manager = await signInAs(MM);
    const s = await summary(manager, id);
    assert.deepEqual([s.materialCostTotal, s.hasUnpricedMaterial], [0, true]);
    await setDefault(admin, name("Hose"), "", 9);
  });

  it("default price values: zero, clearing, invalid, limits, no-op, unknown material", async () => {
    const de = await signInAs(DE);
    const n = name("Pump");
    assert.equal((await setDefault(de, n, "0", null)).status, "saved");
    assert.equal(await defaultOf(n), 0, "an explicit zero is a price");
    assert.equal((await setDefault(de, n, "0.000", 0)).status, "unchanged");
    assert.deepEqual(await pricesOf(await createOk(de, "zero", [{ name: n }])), [null], "a default is never used silently");
    assert.equal((await setDefault(de, n, "", 0)).status, "saved");
    assert.equal(await defaultOf(n), null, "cleared");
    for (const bad of ["-1", "1.2345", "abc", "1e3", "1000000"]) await assert.rejects(setDefault(de, n, bad, null), /Price/i, bad);
    assert.equal((await setDefault(de, n, "999999.999", null)).status, "saved");
    assert.equal(await defaultOf(n), 999999.999);
    await setDefault(de, n, "", 999999.999);
    await assert.rejects(setDefault(de, name("Never existed"), "1", null), /not found/i);
    for (const slug of ["store_keeper", "maintenance_engineer"]) {
      const other = await signInAs(slug);
      await assert.rejects(setDefault(other, n, "1", null), { message: CHANGED });
      assert.deepEqual(await getDefaultPriceHistory(other, keyOf(n)), []);
    }
  });

  it("two users changing a default: the second is shown the latest price and must confirm (Inventory and Job Card)", async () => {
    const de = await signInAs(DE);
    const n = name("Race");
    const results = await Promise.all([setDefault(admin, n, "4.000", null), setDefault(de, n, "5.000", null)]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["conflict", "saved"]);
    const latest = await defaultOf(n);
    const loser = results.find((r) => r.status === "conflict")!;
    assert.equal(loser.status === "conflict" && loser.conflict.latest, latest);
    // Job Card form opened when there was no default.
    const line = { name: n, cost: "6.000", useDefault: true };
    const r = await refusedCreate(de, "conflict", [line]);
    assert.deepEqual(!r.ok && r.defaultPriceConflicts?.map((c) => [c.key, c.latest]), [[keyOf(n), latest]]);
    assert.equal(await defaultOf(n), latest);
    await createOk(de, "conflict confirmed", [{ ...line, seen: latest!.toFixed(3) }]);
    assert.equal(await defaultOf(n), 6);
    // The same on Edit Job Card.
    const id = await createOk(de, "edit conflict", [{ name: n, cost: "6.000" }]);
    await setDefault(admin, n, "8.000", 6);
    const fields = { ...(await editFields(id, { 0: "7.000" })), inv_req_use_default_0: "1", inv_req_default_seen_0: "6.000", operator_complaint: "Changed text" };
    const refused = await edit(id, fields);
    assert.ok(refused !== "saved" && refused?.defaultPriceConflicts?.[0].latest === 8);
    assert.deepEqual(await pricesOf(id), [6]);
    assert.equal(await edit(id, { ...fields, inv_req_default_seen_0: "8.000" }), "saved");
    assert.deepEqual([await pricesOf(id), await defaultOf(n)], [[7], 7]);
  });

  it("manual materials: priced under the Job Card right, never touch an inventory default", async () => {
    const de = await signInAs(DE);
    const before = await prisma.inventory_default_price_changes.count();
    const id = await createOk(de, "manual", [{ manual: name("Filter"), cost: "12.000", useDefault: true }]);
    assert.deepEqual(await pricesOf(id), [12]);
    assert.equal(await prisma.inventory_default_price_changes.count(), before);
  });

  for (const slug of [DE, MM]) {
    it(`${slug}: default-price editing off — direct request, tick on a Job Card; on again works`, async () => {
      const open = await signInAs(slug); // the form is already open
      const n = name("Lamp");
      const now = await defaultOf(n);
      await right(slug, "default", false);
      await assert.rejects(setDefault(open, n, "1.500", now), { message: CHANGED });
      const r = await refusedCreate(open, `${slug} tick`, [{ name: n, cost: "1.500", useDefault: true, seen: now?.toFixed(3) }]);
      assert.equal(!r.ok && r.message, CHANGED);
      assert.equal(!r.ok && r.pricePermissionChanged, true);
      const fresh = await signInAs(slug);
      const action = await masterActions.saveDefaultJobCardPriceAction({ key: keyOf(n), price: "1.500", expected: now });
      assert.deepEqual(action, { ok: false, error: CHANGED, fieldErrors: undefined });
      assert.deepEqual(await inventoryActions.getMaterialPriceFlagsAction(), { canView: true, canEditJobCard: true, canEditDefault: false, canReplaceKnownCost: slug === MM });
      assert.deepEqual(await pricesOf(await createOk(fresh, `${slug} job price`, [{ name: n, cost: "1.500" }])), [1.5], "the Job Card right is separate");
      assert.equal(await defaultOf(n), now);
      await right(slug, "default", true);
      assert.equal((await setDefault(await signInAs(slug), n, slug === DE ? "1.100" : "1.200", now)).status, "saved");
    });

    it(`${slug}: Job Card price editing off — create, edit, manual, linked Materials Request; on again works`, async () => {
      const open = await signInAs(slug);
      const n = name("Lamp"); // no cost in Inventory
      const seen = await defaultOf(n);
      if (seen !== 2.5) await setDefault(admin, n, "2.500", seen);
      const id = await createOk(open, `${slug} before`, [{ name: n, cost: "3.000" }]);
      const manualId = await createOk(open, `${slug} manual before`, [{ manual: name("Welding"), cost: "20.000" }]);
      await right(slug, "job_card", false);

      // New Job Card: a client price is refused, an an absent one stays blank; the default is never used silently.
      const r = await refusedCreate(open, `${slug} off`, [{ name: n, cost: "3.000" }]);
      assert.equal(!r.ok && r.message, CHANGED);
      await refusedCreate(open, `${slug} off default`, [{ name: n, cost: "2.500" }]);
      await refusedCreate(open, `${slug} off manual`, [{ manual: name("Welding"), cost: "5.000" }]);
      const fresh = await signInAs(slug);
      assert.deepEqual(await inventoryActions.getMaterialPriceFlagsAction(), { canView: true, canEditJobCard: false, canEditDefault: true, canReplaceKnownCost: slug === MM });
      assert.deepEqual(await pricesOf(await createOk(fresh, `${slug} no price`, [{ name: n }, { manual: name("Welding") }])), [null, null]);
      assert.deepEqual(await pricesOf(await createOk(fresh, `${slug} blank`, [{ name: n, cost: "" }])), [null]);

      // Edit Job Card: price change refused as a whole; other edits still save and keep the price.
      const refused = await edit(id, { ...(await editFields(id, { 0: "4.000" })), job_location: "Bay 9" });
      assert.ok(refused !== "saved" && refused);
      assert.deepEqual([refused.error, refused.pricePermissionChanged], [CHANGED, true]);
      const wo = await prisma.work_orders.findUniqueOrThrow({ where: { id } });
      assert.equal(wo.job_location, null, "no partial save");
      assert.equal(await edit(id, { ...(await editFields(id, {}, { postPrices: false })), job_location: "Bay 9" }), "saved");
      assert.equal(await edit(id, { ...(await editFields(id, {})), job_location: "Bay 8" }), "saved", "unchanged posted prices are fine");
      assert.deepEqual(await pricesOf(id), [3]);
      const manualRow = (await rowsOf(manualId))[0];
      const manualFields = { manual_req_present: "1", manual_req_price_present: "1", manual_req_id_0: manualRow.id, manual_req_description_0: manualRow.description, manual_req_quantity_0: "1", manual_req_unit_0: "JOB" };
      const manualRefused = await edit(manualId, { ...manualFields, manual_req_price_0: "21.000" });
      assert.ok(manualRefused !== "saved" && manualRefused?.error === CHANGED);
      assert.deepEqual(await pricesOf(manualId), [20]);
      // A material added while read-only has no price.
      const f = { ...(await editFields(manualId, {}, { postPrices: false })), inv_req_key_0: keyOf(n), inv_req_description_0: n, inv_req_qty_0: "1" };
      assert.equal(await edit(manualId, f), "saved");
      assert.deepEqual(await pricesOf(manualId), [20, null]);

      // Linked Materials Request.
      const mr = new FormData();
      const mrFields = { work_order_id: manualId, description_0: n, inventory_material_key_0: keyOf(n), purchase_quantity_0: "1", unit_price_0: "3.300", price_basis_0: "stock_unit" };
      for (const [k, v] of Object.entries(mrFields)) mr.set(k, v);
      assert.equal((await saveMaterialsWizard(mr, randomUUID())).error, CHANGED);
      assert.equal(await prisma.parts_requests.count({ where: { work_order_id: manualId } }), 0);
      assert.equal((await inventoryActions.getPartsRequestWizardFlagsAction()).canEnterPrices, false);

      await right(slug, "job_card", true);
      await signInAs(slug);
      const ok = await saveMaterialsWizard(mr, randomUUID());
      assert.ok("id" in ok && ok.id, JSON.stringify(ok));
      assert.equal(await edit(id, await editFields(id, { 0: "4.000" })), "saved");
      assert.deepEqual(await pricesOf(id), [4]);
      assert.equal(await edit(id, await editFields(id, { 0: "" })), "saved");
      assert.deepEqual(await pricesOf(id), [null], "blank = unknown");
    });
  }

  it("closure editing off: review read-only, Save Prices and Approve with changes refused, approval alone still works and saves no price", async () => {
    const de = await signInAs(DE);
    const id = await createOk(de, "closure", [{ name: name("Filter"), qty: "5", cost: "2.500" }, { manual: name("Machining"), cost: "10.000" }]);
    const a = await issue(id, name("Filter"), 2, 2.75); // partial issue, price typed at issue
    const b = await issue(id, name("Filter"), 1, null); // no price: Job Card price
    await readyForClosure(id, de);
    const manager = await signInAs(MM);
    let detail = (await getClosureReviewDetailAction(id))!;
    assert.equal(detail.canEditMaterialCosts, true);
    assert.deepEqual(detail.materials[0].issues.map((i) => i.unitCost), [2.75, 2.5], "each issue keeps its own price");
    const edits = [{ kind: "issue" as const, movementId: b.id, unitCost: 9 }];
    const stale = await fp(id);
    await right(MM, "closure", false);
    await signInAs(MM);
    detail = (await getClosureReviewDetailAction(id))!;
    assert.equal(detail.canEditMaterialCosts, false);
    assert.equal(detail.materialCostTotal, 18, "prices stay visible: 2×2.750 + 1×2.500 + 10");
    await assert.rejects(saveJobCardMaterialPrices(manager, id, { edits, reason: "x", expectedFingerprint: stale }), { message: CHANGED });
    await assert.rejects(service.approveJobCardClosure(manager, id, undefined, { expectedTimeFingerprint: stale, materialPrices: { edits, reason: "test" } }), { message: CHANGED });
    assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status, "Closure Requested", "the whole approval is refused");
    // Back on: works; the other issue is untouched.
    await right(MM, "closure", true);
    await saveJobCardMaterialPrices(manager, id, { edits: [{ ...edits[0], unitCost: 2.6 }], reason: "invoice", expectedFingerprint: await fp(id) });
    assert.equal(num((await prisma.offline_inventory_movements.findUniqueOrThrow({ where: { id: a.id } })).unit_cost), 2.75);
    // Off again: approving without changes closes the card and writes no price.
    await right(MM, "closure", false);
    const written = await prisma.job_card_material_cost_changes.count({ where: { work_order_id: id } });
    await service.approveJobCardClosure(await signInAs(MM), id, undefined, { expectedTimeFingerprint: await fp(id), materialPrices: { edits: [], reason: null } });
    assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status, "Closed");
    assert.equal(await prisma.job_card_material_cost_changes.count({ where: { work_order_id: id } }), written);
    // The closed card keeps its cost when the default changes later.
    const total = (await summary(manager, id)).materialCostTotal;
    assert.equal(total, 18.1);
    await setDefault(admin, name("Filter"), "50.000", await defaultOf(name("Filter")));
    assert.equal((await summary(manager, id)).materialCostTotal, total);
  });

  it("Data Entry never edits prices at closure, and the closure right cannot be given to it", async () => {
    const de = await signInAs(DE);
    await assert.rejects(right(DE, "closure", true), /no access to Closure Review/);
    await assert.rejects(saveJobCardMaterialPrices(de, [...workOrderIds][0], { edits: [], reason: null, expectedFingerprint: null }), /Only the Maintenance Manager/);
  });

  it("only the System Administrator changes the switches; each change is recorded with old and new value; Super Admin keeps every right", async () => {
    for (const slug of [DE, MM, "store_keeper"]) {
      const other = await signInAs(slug);
      await assert.rejects(setMaterialPriceRight(other, { role: DE, right: "default", enabled: false }), /Only the System Administrator/);
      const viaAction = await masterActions.setMaterialPriceRightAction({ role: DE, right: "default", enabled: false });
      assert.equal(viaAction.ok, false);
      await assert.rejects(getMaterialPriceSettings(other), /Only the System Administrator/);
    }
    // A context that only claims to be Super Admin is checked against the database.
    const forged = { ...(await signInAs(DE)), role: { ...admin.role! } } as Ctx;
    await assert.rejects(setMaterialPriceRight(forged, { role: DE, right: "default", enabled: false }), /Only the System Administrator/);
    await assert.rejects(right("super_admin", "default", false), /cannot be changed/);
    await assert.rejects(right(DE, "constructor", true), /cannot be changed/);
    assert.deepEqual(await right(DE, "default", true), { changed: false });
    for (const role of MATERIAL_PRICE_ROLES) for (const r of MATERIAL_PRICE_RIGHTS) if (!(role === DE && r === "closure")) await right(role, r, false);
    const { history } = await getMaterialPriceSettings(admin);
    assert.deepEqual([history[0].role, history[0].right, history[0].from, history[0].to, history[0].by], [MM, MATERIAL_PRICE_RIGHTS.at(-1), true, false, admin.profile.full_name]);
    await signInAs("super_admin");
    assert.deepEqual(await inventoryActions.getMaterialPriceFlagsAction(), { canView: true, canEditJobCard: true, canEditDefault: true, canReplaceKnownCost: true });
    const n = name("Lamp");
    assert.equal((await setDefault(admin, n, "7.000", await defaultOf(n))).status, "saved");
  });

  it("switching a right off waits for a price save already under way, and every later save is refused", async () => {
    const de = await signInAs(DE);
    let switched = false;
    let pending: Promise<unknown> = Promise.resolve();
    await withBackendTransaction(de.userId, async (tx) => {
      assert.equal(await hasPriceRightNow(tx, de, "default"), true);
      pending = right(DE, "default", false).then(() => (switched = true));
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(switched, false, "the switch waits while the save is open");
    });
    await pending;
    assert.equal(switched, true);
    await assert.rejects(setDefault(de, name("Pump"), "2.000", await defaultOf(name("Pump"))), { message: CHANGED });
  });

  it("roles without price access never receive a default price", async () => {
    await signInAs("maintenance_engineer");
    const found = await inventoryActions.searchOfflineInventoryMaterialsAction(name("Belt"));
    assert.ok(found.length > 0 && !("default_job_card_price" in found[0]));
    const page = await inventoryActions.browseInventoryForJobCardAction({ search: name("Belt"), category: "", location: "", stock: "all", page: 1 });
    assert.ok(page.items.length > 0 && !("default_job_card_price" in page.items[0].match));
    assert.deepEqual(await inventoryActions.getDefaultJobCardPricesAction([keyOf(name("Belt"))]), {});
    // Their new Inventory line still gets the default, without showing it.
    const { balanceItems } = await getOfflineInventoryBalance();
    assert.ok(balanceItems.every((b) => !("default_job_card_price" in b)), "shared balance data never carries it");
  });

  it("nothing else changed: stock, valuation, movements, other Job Cards and unrelated permissions", async () => {
    const { balanceItems } = await getOfflineInventoryBalance();
    const belt = balanceItems.find((b) => b.key === keyOf(name("Belt")))!;
    assert.deepEqual([belt.balance, belt.last_unit_cost, belt.stock_value], [50, 7, 350], "a default never becomes a stock cost");
    assert.equal(await fingerprintOfEverythingElse(), snapshot);
  });
});
