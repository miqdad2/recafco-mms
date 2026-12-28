// Import Opening Stock and Needs Verification are Super Admin only for
// anything that posts stock. Goes through the real server actions as signed-in
// users, against a DISPOSABLE database (name ending in "_test").
//
//   DATABASE_URL=postgresql://.../some_test npm run test:integration
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";

import ExcelJS from "exceljs";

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
const imports = await import("@/app/actions/opening-stock-import");
const review = await import("@/app/actions/opening-stock-verification");
const importSvc = await import("@/lib/backend/store/opening-stock-import");
const reviewSvc = await import("@/lib/backend/store/opening-stock-verification");
const requests = await import("@/lib/backend/general-inventory-requests/service");
const data = await import("@/lib/store/offline-inventory-data");
const matching = await import("@/lib/store/opening-stock-matching");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const ownToken = new AsyncLocalStorage<string>();
Object.defineProperty(globalThis, "__TEST_SESSION_TOKEN", { get: () => ownToken.getStore() });
const tokens: Record<string, string> = {};
const users: Record<string, Ctx> = {};
const sessionIds: string[] = [];
const as = <T>(slug: string, call: () => T) => ownToken.run(tokens[slug], call);

const OTHERS = ["maintenance_manager", "maintenance_data_entry", "store_keeper"];
const REFUSED = /^Only (a Super Admin|Maintenance Data Entry or a Super Admin) .*Nothing was saved\.$/;
const REFUSED_ERROR = (e: { safeMessage?: string }) => REFUSED.test(e.safeMessage ?? "");
const runNo = String(Date.now()).slice(-6);
const tag = runNo.replace(/\d/g, (d) => "ABCDEFGHIJ"[Number(d)]);
const label = (s: string) => `OSA ${tag} ${s}`;
const uuid = () => crypto.randomUUID();

async function signIn(slug: string) {
  const profile = await prisma.profiles.findFirstOrThrow({ where: { is_active: true, roles: { slug }, auth_users: { is_active: true } }, include: { auth_users: true } });
  const token = randomBytes(32).toString("hex");
  const session = await prisma.auth_sessions.create({
    data: { user_id: profile.auth_users!.id, profile_id: profile.id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3_600_000) },
  });
  sessionIds.push(session.id);
  tokens[slug] = token;
  users[slug] = await as(slug, () => requireUser());
}

type SheetRow = [string, string, string, string, string | number, string];
async function xlsx(rows: SheetRow[]): Promise<File> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Opening Stock");
  ws.addRow(["Material Name", "Category", "Part Number", "SS Rec. Code", "Opening Quantity", "Unit", "Location / Bin", "Remarks"]);
  for (const r of rows) ws.addRow(r);
  return new File([await wb.xlsx.writeBuffer()], "mixed.xlsx");
}
function form(values: Record<string, string | File>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
}
const confirmForm = (file: File, fingerprint: string, sub = uuid()) => form({ file, fingerprint, client_submission_id: sub, decisions: "{}" });

async function untouched(unit: string, take: number) {
  const rows = await prisma.$queryRaw<{ name: string; unit: string }[]>`
    select m.manual_material_name as name, m.unit from offline_inventory_movements m
    where m.deleted_at is null and m.part_id is null and m.unit = ${unit}
    group by m.manual_material_name, m.unit
    having bool_and(m.movement_type = 'OPENING_STOCK') and sum(m.quantity) = 0
    order by md5(m.manual_material_name) limit ${take}`;
  return rows.map((r) => ({ key: data.buildBalanceKey({ part_id: null, manual_material_name: r.name, unit: r.unit }), ...r }));
}

// Everything a refused submission must leave alone.
async function state() {
  const [movements, stock, materials, batches, rowStates, events, audits] = await Promise.all([
    prisma.offline_inventory_movements.count(),
    prisma.offline_inventory_movements.aggregate({ where: { deleted_at: null }, _sum: { quantity: true } }),
    prisma.inventory_material_settings.count(),
    prisma.opening_stock_import_batches.count(),
    prisma.$queryRaw<{ h: string | null }[]>`select md5(string_agg(id::text || outcome || coalesce(verification_status, '') || row_version::text, ',' order by id)) as h from opening_stock_import_rows`,
    prisma.opening_stock_row_events.count(),
    prisma.audit_logs.count({ where: { action: { startsWith: "offline_inventory." } } }),
  ]);
  return { movements, stock: String(stock._sum.quantity), materials, batches, rows: rowStates[0].h, events, audits };
}

// Runs a call at the moment the Super Admin's role is being taken away: the
// page was opened, and the server action started, while the role was still held.
async function whileRoleIsRemoved<T>(call: () => Promise<T>): Promise<T> {
  const id = users.super_admin.userId;
  const manager = await prisma.roles.findFirstOrThrow({ where: { slug: "maintenance_manager" } });
  const previous = (await prisma.profiles.findUniqueOrThrow({ where: { id } })).role_id;
  let pending: Promise<T> | undefined;
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.profiles.update({ where: { id }, data: { role_id: manager.id } });
        pending = call();
        pending.catch(() => {});
        // Hold the change until the call is waiting for it.
        for (let i = 0; i < 100; i += 1) {
          const [w] = await prisma.$queryRaw<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
          if (w.n > 0) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error("the submission never waited for the role change");
      },
      { timeout: 20_000 }
    );
    return await pending!;
  } finally {
    await prisma.profiles.update({ where: { id }, data: { role_id: previous } });
  }
}

let clear: { key: string; name: string; unit: string };
let sets: { key: string; name: string; unit: string }[];
let fuel: { key: string; name: string; unit: string };
let oilName: string;
let mixed: File;
let fingerprint: string;
let batchReference: string;
const rowId = new Map<number, string>();

const entry = async (n: number, slug = "super_admin") => (await reviewSvc.listVerificationEntries(users[slug])).entries.find((e) => e.id === rowId.get(n))!;
const balance = async (key: string) => (await data.getOfflineInventoryBalance()).balanceItems.find((b) => b.key === key)?.balance ?? 0;

describe("Opening stock through Excel and Needs Verification: Super Admin only (disposable DB)", () => {
  before(async () => {
    for (const slug of ["super_admin", ...OTHERS]) await signIn(slug);
    const probe = async (rows: SheetRow[]) => (await importSvc.previewOpeningStockImport(users.super_admin, await xlsx(rows))).rows;
    const nos = await untouched("Nos", 60);
    const c = (await probe(nos.map((m) => [m.name, "Automotive", "", "", 1, "PCS"]))).find((r) => r.classification === "existing");
    clear = nos.find((m) => m.key === c!.match!.key)!;
    const setRows = await untouched("Set", 60);
    const okSets = new Set((await probe(setRows.map((m) => [m.name, "Mechanical", "", "", 1, "SET"]))).filter((r) => r.classification === "existing").map((r) => r.match!.key));
    sets = setRows.filter((m) => okSets.has(m.key)).slice(0, 2);
    assert.equal(sets.length, 2, "two Set materials are required");
    // An oil filter carrying the part number of an existing fuel filter: a
    // different material with the same reference, always held.
    for (const m of (await untouched("Nos", 2000)).filter((x) => /FUEL FILTER/i.test(x.name) && x.key !== clear.key)) {
      const ref = matching.extractReferences(m.name).find((r) => r.length >= 6);
      if (!ref) continue;
      oilName = `${label("OIL FILTER")} ${ref}`;
      const [p] = await probe([[oilName, "Automotive", "", "", 1, "PCS"]]);
      if (p.classification !== "existing" && p.classification !== "new" && p.candidates.some((x) => x.key === m.key)) {
        fuel = m;
        break;
      }
    }
    assert.ok(fuel, "a fuel filter with a part number is required");
    mixed = await xlsx([
      [clear.name, "Automotive", "", "", 6, "PCS"], // row 2: matches automatically
      [label("CLEAR NEW BRACKET"), "Mechanical", "", "", 4, "PCS"], // row 3: clearly new
      [sets[0].name, "Mechanical", "", "", 3, "PCS"], // row 4: unit mismatch, held
      [oilName, "Automotive", "", "", 2, "PCS"], // row 5: same part number, held
      [sets[1].name, "Mechanical", "", "", 5, "PCS"], // row 6: unit mismatch, held
    ]);
  });

  after(async () => {
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("Manager, Data Entry and Store Keeper cannot check or submit an import, even rows that match clearly", async () => {
    const p = await as("super_admin", () => imports.previewOpeningStockImportAction(form({ file: mixed })));
    assert.ok(p.ok, JSON.stringify(p));
    fingerprint = p.data.fingerprint;
    assert.deepEqual([p.data.rows[0].classification, p.data.rows[1].classification], ["existing", "new"]);
    const onlyClear = await xlsx([[clear.name, "Automotive", "", "", 6, "PCS"]]);
    const clearPrint = (await importSvc.previewOpeningStockImport(users.super_admin, onlyClear)).fingerprint;
    const s0 = await state();
    for (const slug of OTHERS) {
      for (const r of [
        await as(slug, () => imports.previewOpeningStockImportAction(form({ file: mixed }))),
        await as(slug, () => imports.confirmOpeningStockImportAction(confirmForm(mixed, fingerprint))),
        await as(slug, () => imports.confirmOpeningStockImportAction(confirmForm(onlyClear, clearPrint))),
      ]) {
        assert.equal(r.ok, false, slug);
        assert.match(r.ok ? "" : r.error, REFUSED);
      }
      assert.deepEqual(await as(slug, () => imports.searchOpeningStockMaterialsAction("filter")), []);
    }
    assert.deepEqual(await state(), s0);
  });

  it("role removed after the preview: the whole import is refused, and works again unchanged once restored", async () => {
    const id = users.super_admin.userId;
    const previous = (await prisma.profiles.findUniqueOrThrow({ where: { id } })).role_id;
    const manager = await prisma.roles.findFirstOrThrow({ where: { slug: "maintenance_manager" } });
    const s0 = await state();
    await prisma.profiles.update({ where: { id }, data: { role_id: manager.id } });
    try {
      const r = await as("super_admin", () => imports.confirmOpeningStockImportAction(confirmForm(mixed, fingerprint)));
      assert.match(r.ok ? "" : r.error, REFUSED);
      // Even with the role as it was when the page opened.
      await assert.rejects(importSvc.confirmOpeningStockImport(users.super_admin, mixed, {}, uuid(), fingerprint), REFUSED_ERROR);
    } finally {
      await prisma.profiles.update({ where: { id }, data: { role_id: previous } });
    }
    assert.deepEqual(await state(), s0);
  });

  it("role removed at the same moment as the import: nothing is posted, created or held", async () => {
    const s0 = await state();
    const r = await whileRoleIsRemoved(() => as("super_admin", () => imports.confirmOpeningStockImportAction(confirmForm(mixed, fingerprint))));
    assert.match(r.ok ? "" : r.error, REFUSED);
    assert.deepEqual(await state(), s0);
  });

  it("a deactivated Super Admin cannot import either", async () => {
    const id = users.super_admin.userId;
    const s0 = await state();
    await prisma.profiles.update({ where: { id }, data: { is_active: false } });
    try {
      await assert.rejects(importSvc.confirmOpeningStockImport(users.super_admin, mixed, {}, uuid(), fingerprint), REFUSED_ERROR);
    } finally {
      await prisma.profiles.update({ where: { id }, data: { is_active: true } });
    }
    assert.deepEqual(await state(), s0);
  });

  it("Super Admin imports the mixed file: clear rows post once, uncertain rows are held without stock", async () => {
    const sub = uuid();
    const results = await Promise.all([1, 2].map(() => as("super_admin", () => imports.confirmOpeningStockImportAction(confirmForm(mixed, fingerprint, sub)))));
    for (const r of results) assert.ok(r.ok, JSON.stringify(r));
    const [first, second] = results.map((r) => (r.ok ? r.data : null)!);
    batchReference = first.batchReference;
    assert.equal(second.batchReference, batchReference, "a double click is one import");
    assert.deepEqual([first.postedExisting, first.registeredNew, first.held], [1, 1, 3]);
    assert.equal(await prisma.offline_inventory_movements.count({ where: { reference_number: batchReference } }), 2);
    assert.deepEqual([await balance(clear.key), await balance(sets[0].key), await balance(fuel.key)], [6, 0, 0]);
    const batch = await prisma.opening_stock_import_batches.findUniqueOrThrow({ where: { batch_reference: batchReference } });
    for (const r of await prisma.opening_stock_import_rows.findMany({ where: { batch_id: batch.id } })) rowId.set(r.row_number, r.id);
  });

  it("Manager and Store Keeper still read the held rows, with no rights to change them", async () => {
    for (const slug of ["maintenance_manager", "store_keeper"]) {
      const list = await reviewSvc.listVerificationEntries(users[slug]);
      assert.deepEqual(list.roles, { canView: true, canEdit: false, canApprove: false }, slug);
      assert.ok(list.entries.some((e) => e.id === rowId.get(4)), slug);
    }
    assert.deepEqual((await reviewSvc.listVerificationEntries(users.maintenance_data_entry)).roles, { canView: true, canEdit: true, canApprove: false });
    const view = await as("maintenance_manager", () => imports.getOpeningStockBatchAction(batchReference));
    assert.equal(view.ok && view.data.canResolve, false);
  });

  it("no other role can approve, register, register as different, exclude, return or hold a row", async () => {
    const e4 = await entry(4);
    const e5 = await entry(5);
    const s0 = await state();
    const reason = "A physically different filter for another machine";
    const evidence = { confirmed: true, evidenceType: "physical_evidence" as const, evidence: "Measured both filters side by side in the store" };
    for (const slug of OTHERS) {
      const attempts: Record<string, () => Promise<{ ok: boolean; error?: string }>> = {
        use_existing: () => review.resolveVerificationAction({ rowId: e4.id, version: e4.version, decision: { action: "use_existing", materialKey: sets[0].key } }),
        register_new: () => review.resolveVerificationAction({ rowId: e5.id, version: e5.version, decision: { action: "register_new" } }),
        register_different: () => review.resolveVerificationAction({ rowId: e5.id, version: e5.version, decision: { action: "register_different", confirmedDifferent: true, reason, comparedKeys: e5.sameReference.map((c) => c.key), exactMatchOverride: evidence } }),
        exclude: () => review.resolveVerificationAction({ rowId: e4.id, version: e4.version, decision: { action: "exclude", reason: "Counted elsewhere in the store" } }),
        return: () => review.returnVerificationAction({ rowId: e4.id, version: e4.version, note: "Please check the unit" }),
        hold: () => review.keepVerificationOnHoldAction({ rowId: e4.id, version: e4.version, note: "Later" }),
        batch_resolve: () => imports.resolveHeldOpeningStockRowsAction(batchReference, { 5: { action: "register_new" } }),
        batch_exclude: () => imports.resolveHeldOpeningStockRowsAction(batchReference, { 4: { action: "exclude", reason: "Counted elsewhere in the store" } }),
      };
      if (slug !== "maintenance_data_entry") {
        attempts.save = () => review.saveVerificationCorrectionAction({ rowId: e4.id, version: e4.version, values: { materialName: null, partNumber: null, category: null, unit: "SET", quantity: null, remarks: null }, proposedMaterialKey: null, reason: "Sold as sets", submit: true });
      }
      for (const [name, call] of Object.entries(attempts)) {
        const r = await as(slug, call);
        assert.equal(r.ok, false, `${slug} ${name}`);
        assert.match(r.error ?? "", REFUSED, `${slug} ${name}`);
      }
    }
    assert.deepEqual(await state(), s0);
  });

  it("Data Entry corrects and submits: no stock, and the row waits for a Super Admin", async () => {
    for (const [n, m] of [[4, sets[0]], [6, sets[1]]] as const) {
      const e = await entry(n);
      const before = (await state()).movements;
      const r = await as("maintenance_data_entry", () => review.saveVerificationCorrectionAction({ rowId: e.id, version: e.version, values: { materialName: null, partNumber: null, category: null, unit: "SET", quantity: null, remarks: null }, proposedMaterialKey: m.key, reason: "Sold as sets", submit: true }));
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal((await entry(n)).status, "waiting_for_manager");
      assert.equal((await state()).movements, before);
    }
  });

  it("role removed at the same moment as an approval: the row stays pending for a Super Admin", async () => {
    const e4 = await entry(4);
    const e5 = await entry(5);
    const s0 = await state();
    const decide = { rowId: e4.id, version: e4.version, decision: { action: "use_existing", materialKey: sets[0].key } };
    const calls: (() => Promise<{ ok: boolean; error?: string }>)[] = [
      () => review.resolveVerificationAction(decide),
      () => review.resolveVerificationAction({ rowId: e5.id, version: e5.version, decision: { action: "register_different", confirmedDifferent: true, reason: "A physically different filter for another machine", comparedKeys: e5.sameReference.map((c) => c.key) } }),
      () => review.returnVerificationAction({ rowId: e4.id, version: e4.version, note: "Please check the unit" }),
      () => imports.resolveHeldOpeningStockRowsAction(batchReference, { 4: { action: "exclude", reason: "Counted elsewhere in the store" } }),
    ];
    for (const call of calls) {
      const r = await whileRoleIsRemoved(() => as("super_admin", call));
      assert.equal(r.ok, false);
      assert.match(r.error ?? "", REFUSED);
    }
    assert.deepEqual(await state(), s0);
    assert.equal((await entry(4)).status, "waiting_for_manager");
  });

  it("simultaneous approvals of one row post it once", async () => {
    const e4 = await entry(4);
    const input = { rowId: e4.id, version: e4.version, decision: { action: "use_existing", materialKey: sets[0].key } };
    const results = await Promise.all([1, 2, 3, 4].map(() => as("super_admin", () => review.resolveVerificationAction(input))));
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    for (const r of results) if (!r.ok) assert.match(r.error, /already completed|changed by someone else/);
    assert.equal(await balance(sets[0].key), 3);
    assert.equal((await entry(4)).status, "completed");
  });

  it("one row approved from Needs Verification and from the import page together posts once", async () => {
    const e6 = await entry(6);
    const results = await Promise.all([
      as("super_admin", () => review.resolveVerificationAction({ rowId: e6.id, version: e6.version, decision: { action: "use_existing", materialKey: sets[1].key } })),
      as("super_admin", () => imports.resolveHeldOpeningStockRowsAction(batchReference, { 6: { action: "use_existing", materialKey: sets[1].key } })),
    ]);
    assert.ok(results.some((r) => r.ok), JSON.stringify(results));
    assert.equal(await balance(sets[1].key), 5);
  });

  it("only a Super Admin registers a held row as a different material, once", async () => {
    const e5 = await entry(5);
    const input = { rowId: e5.id, version: e5.version, decision: { action: "register_different", confirmedDifferent: true, reason: "An oil filter, not the fuel filter with this number", comparedKeys: e5.sameReference.map((c) => c.key) } };
    const results = await Promise.all([1, 2].map(() => as("super_admin", () => review.resolveVerificationAction(input))));
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    const posted = await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: oilName, deleted_at: null } });
    assert.deepEqual(posted.map((m) => [m.movement_type, Number(m.quantity)]), [["OPENING_STOCK", 2]]);
    assert.equal(await balance(fuel.key), 0, "the existing material is not touched");
    assert.equal(await prisma.offline_inventory_movements.count({ where: { reference_number: batchReference } }), 5, "each of the five rows posted once");
  });

  it("the other roles can still receive a delivery", async () => {
    for (const slug of OTHERS) {
      const before = await balance(clear.key);
      const request = await requests.createGeneralInventoryRequest(users.maintenance_manager, {
        purpose: "Delivery test",
        items: [{ materialName: clear.name, quantity: 2, purchaseUnit: clear.unit, unit: clear.unit, inventoryMaterialKey: clear.key }],
      });
      const line = await prisma.general_inventory_request_items.findFirstOrThrow({ where: { request_id: request.id } });
      await requests.receiveGeneralInventoryRequest(users[slug], { requestId: request.id, items: [{ itemId: line.id, receivedQuantity: 2 }] });
      assert.equal(await balance(clear.key), before + 2, slug);
    }
  });
});
