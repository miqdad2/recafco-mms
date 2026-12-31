// Add Asset / Edit Asset through the real server actions, per role, against a
// REAL, DISPOSABLE database ("*_test" only).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";

if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) {
  throw new Error("Refusing to run: DATABASE_URL must point at a disposable *_test database.");
}
register("./session-stub-hooks.mjs", import.meta.url);

const { prisma } = await import("@/lib/db/prisma");
const { requireUser } = await import("@/lib/auth/context");
const { saveAssetAction, addAssetTypeAction } = await import("@/app/actions/assets");
const { getAssetTypeChoices } = await import("@/lib/backend/assets/asset-types");
const imports = await import("@/app/actions/asset-import");
const categories = await import("@/app/actions/asset-categories");
const movements = await import("@/app/actions/asset-movements");
const locations = await import("@/app/actions/asset-locations");
const { uploadAssetFileAction } = await import("@/app/actions/files");
const permissions = await import("@/lib/security/permissions");
const { assetFormValues } = await import("@/lib/assets/asset-form-rules");

const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `AF ${Date.now()}`;
const sessions: string[] = [];
const people: Record<string, string> = {};

async function as(slug: string) {
  const user = await prisma.auth_users.findFirstOrThrow({
    where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } },
    select: { id: true, profile_id: true },
    orderBy: { email: "asc" },
  });
  const token = randomBytes(32).toString("hex");
  sessions.push((await prisma.auth_sessions.create({
    data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) },
  })).id);
  g.__TEST_SESSION_TOKEN = token;
  people[slug] = user.profile_id;
  return requireUser();
}

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}
const car = (extra: Record<string, string> = {}) => ({ submission_id: randomUUID(), category: "Car", asset_name: `${RUN} Toyota - Camry`, status: "Active", ...extra });

async function added(values: Record<string, string>) {
  const result = await saveAssetAction(form(values));
  assert.ok(result.ok, JSON.stringify(result));
  return prisma.assets.findUniqueOrThrow({ where: { id: result.asset.id } });
}
async function edit(id: string, change: Record<string, string>) {
  const row = await prisma.assets.findUniqueOrThrow({ where: { id } });
  return saveAssetAction(form({ id, version: row.updated_at.toISOString(), ...change }));
}
const refused = (result: Awaited<ReturnType<typeof saveAssetAction>>) => {
  assert.equal(result.ok, false);
  return result as Extract<typeof result, { ok: false }>;
};
async function redirected(promise: Promise<unknown>) {
  await assert.rejects(promise, (error: unknown) => String((error as { digest?: string })?.digest ?? error).includes("NEXT_REDIRECT"));
}
const auditOf = (id: string, action: string) => prisma.audit_logs.findMany({ where: { entity_id: id, action }, orderBy: { created_at: "desc" } });

describe("Add Asset / Edit Asset (disposable DB)", () => {
  before(async () => {
    for (const slug of ["maintenance_manager", "maintenance_data_entry"]) await as(slug);
  });
  after(async () => {
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessions } } });
    await prisma.$disconnect();
  });

  it("Data Entry adds a car and a generator; the right columns are filled", async () => {
    await as("maintenance_data_entry");
    const highest = async (prefix: string) => Math.max(...(await prisma.assets.findMany({ where: { asset_code: { startsWith: prefix } } })).map((a) => Number(a.asset_code.slice(prefix.length))));
    const last = await highest("AST-CAR-");
    const c = await added(car({ model_input: "2022", file_number: "61461", colour: "White", plate_number: "12/34567", chassis_number: "JT123", registration_expiry_date: "2026-12-30", location: "Factory", assigned_operator_driver: "Ahmad", remarks: "Pool car" }));
    assert.equal(c.asset_code, `AST-CAR-${String(last + 1).padStart(4, "0")}`);
    assert.deepEqual([c.model_year, c.model, c.notes, c.brand], [2022, null, "File #: 61461 | Colour: White", `${RUN} Toyota`]);
    assert.equal(c.registration_expiry_date?.toISOString(), "2026-12-30T00:00:00.000Z");
    assert.deepEqual([c.plate_number, c.chassis_number, c.location, c.assigned_operator_driver, c.remarks, c.status], ["12/34567", "JT123", "Factory", "Ahmad", "Pool car", "Active"]);
    assert.deepEqual([c.created_by, c.updated_by], [people.maintenance_data_entry, people.maintenance_data_entry]);
    const [audit] = await auditOf(c.id, "asset.create");
    assert.equal(audit.actor_id, people.maintenance_data_entry);

    const gen = await added({ submission_id: randomUUID(), category: "Generator", asset_name: `${RUN} Perkins`, model_input: "320 KVA" });
    assert.match(gen.asset_code, /^AST-GEN-\d{4}$/);
    assert.deepEqual([gen.model, gen.model_year, gen.registration_expiry_date, gen.plate_number, gen.notes, gen.status], ["320 KVA", null, null, null, null, "Active"]);
  });

  it("Data Entry edits an asset a Manager created; only the changed fields move, and history says what changed", async () => {
    await as("maintenance_manager");
    const made = await added(car({ colour: "Grey", plate_number: "1/1", status: "In Use" }));
    await prisma.assets.update({
      where: { id: made.id },
      data: {
        notes: "Excel Sr#: 9 | File #: 500 | Colour: Grey | Month: 3", serial_number: "SER-1", engine_number: "ENG-1", current_kilometer_reading: 1200, next_service_date: new Date("2027-02-01"),
        insurance_expiry_date: new Date("2027-03-01"), condition: "Good", criticality: "High", registration_expiry_date: new Date("2027-01-01"),
      },
    });
    const old = await prisma.assets.findUniqueOrThrow({ where: { id: made.id } });

    await as("maintenance_data_entry");
    const result = await edit(made.id, { ...assetFormValues(old), plate_number: "2/2", colour: "White", registration_expiry_date: "2027-01-31", location: "Yard 2" });
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.asset.changed, ["Plate No.", "Colour", "Registration Expires On", "Department / Location"]);
    const now = await prisma.assets.findUniqueOrThrow({ where: { id: made.id } });
    assert.deepEqual(
      { ...now, updated_at: null },
      { ...old, updated_at: null, plate_number: "2/2", location: "Yard 2", notes: "Excel Sr#: 9 | File #: 500 | Colour: White | Month: 3", registration_expiry_date: new Date("2027-01-31"), updated_by: people.maintenance_data_entry }
    );
    const [audit] = await auditOf(made.id, "asset.update");
    assert.equal(audit.actor_id, people.maintenance_data_entry);
    assert.match(audit.summary, /Plate No\. "1\/1" → "2\/2"/);
    assert.match(audit.summary, /"1 Jan 2027" → "31 Jan 2027"/);
  });

  it("Data Entry cannot change the status, by the form or a direct call", async () => {
    await as("maintenance_data_entry");
    const asset = await added(car());
    assert.ok(refused(await edit(asset.id, { status: "Breakdown", remarks: "x" })).fieldErrors.status);
    assert.ok(refused(await saveAssetAction(form(car({ status: "Retired" })))).fieldErrors.status);
    // Columns the form does not have are never written, whatever is sent.
    const result = await edit(asset.id, { remarks: "ok", deleted_at: "2026-01-01", current_kilometer_reading: "5", asset_code: "HACK", insurance_expiry_date: "2030-01-01", department_id: randomUUID(), notes: "HACK" });
    assert.ok(result.ok);
    const now = await prisma.assets.findUniqueOrThrow({ where: { id: asset.id } });
    assert.deepEqual([now.status, now.deleted_at, now.current_kilometer_reading, now.asset_code, now.insurance_expiry_date, now.department_id, now.notes, now.remarks], ["Active", null, null, asset.asset_code, null, null, null, "ok"]);
  });

  it("Data Entry cannot import, replace the register, manage categories or sites, move assets or upload documents", async () => {
    const context = await as("maintenance_data_entry");
    const asset = await prisma.assets.findFirstOrThrow({ where: { deleted_at: null } });
    const counts = () => Promise.all([prisma.assets.count(), prisma.asset_categories.count(), prisma.asset_movements.count(), prisma.asset_locations.count(), prisma.asset_documents.count()]);
    const start = await counts();
    await assert.rejects(imports.addAssetsFromExcelAction([]), /do not have permission/);
    await assert.rejects(imports.replaceAssetRegisterAction([]), /do not have permission/);
    assert.match((await imports.parseAssetExcelForImportAction(new FormData())).error ?? "", /do not have permission/);
    for (const action of [categories.createMainCategoryAction, categories.createSubcategoryAction, categories.toggleCategoryActiveAction, categories.renameCategoryAction]) await redirected(action(form({ name: "X" })));
    assert.equal((await movements.sendAssetToSiteAction(null as never, form({ asset_id: asset.id })))?.ok, false);
    assert.equal((await movements.receiveAssetBackAction(null as never, form({ asset_id: asset.id })))?.ok, false);
    assert.equal((await locations.createAssetLocationAction(null, form({ name: "X" })))?.ok, false);
    await redirected(uploadAssetFileAction(form({ asset_id: asset.id })));
    assert.deepEqual(await counts(), start);
    assert.deepEqual(
      [permissions.canEditAssetDetails, permissions.canManageAssets, permissions.canManageAssetDocuments, permissions.canImportAssets, permissions.canMoveAssets, permissions.canSetAssetStatus, permissions.canCreateJobCardFromAsset, permissions.canPrintAssets, permissions.canManageAssetLocations].map((check) => check(context)),
      [true, false, false, false, false, false, false, false, false]
    );
  });

  it("Manager and Super Admin keep full access; roles without the right are refused", async () => {
    for (const slug of ["maintenance_manager", "super_admin"]) {
      const context = await as(slug);
      assert.ok(permissions.canManageAssets(context) && permissions.canImportAssets(context) && permissions.canMoveAssets(context) && permissions.canManageAssetDocuments(context));
      const asset = await added(car({ status: "Under Maintenance" }));
      assert.ok((await edit(asset.id, { status: "Active" })).ok);
      assert.equal((await prisma.assets.findUniqueOrThrow({ where: { id: asset.id } })).status, "Active");
    }
    const target = await prisma.assets.findFirstOrThrow({ where: { deleted_at: null } });
    for (const slug of ["maintenance_engineer", "technician", "store_keeper"]) {
      await as(slug);
      const start = await prisma.assets.count();
      assert.match(refused(await saveAssetAction(form(car()))).error, /do not have permission/);
      assert.match(refused(await edit(target.id, { remarks: "no" })).error, /do not have permission/);
      assert.equal(await prisma.assets.count(), start);
    }
  });

  it("two clicks at once add one asset; two people at once get two numbers", async () => {
    await as("maintenance_data_entry");
    const once = car();
    const both = await Promise.all([saveAssetAction(form(once)), saveAssetAction(form(once))]);
    assert.ok(both.every((r) => r.ok));
    assert.equal(new Set(both.map((r) => (r.ok ? r.asset.id : ""))).size, 1);
    assert.equal((await auditOf(both[0].ok ? both[0].asset.id : "", "asset.create")).length, 1);
    const two = await Promise.all([added(car()), added(car())]);
    assert.notEqual(two[0].asset_code, two[1].asset_code);
  });

  it("Data Entry creates a missing type: listed, usable, recorded, and nothing else in the categories opens up", async () => {
    const context = await as("maintenance_data_entry");
    const name = `Air Dryer ${Date.now()}`;
    assert.deepEqual(await addAssetTypeAction(`  air   dryer ${name.slice(10)} `), { ok: true, name });
    const row = await prisma.asset_categories.findFirstOrThrow({ where: { name }, include: { parent: true } });
    assert.deepEqual([row.parent?.name, row.is_active], ["Other", true]);
    const [audit, ...more] = await auditOf(row.id, "asset_category.create");
    assert.deepEqual([audit.actor_id, more.length], [people.maintenance_data_entry, 0]);
    assert.match(audit.summary, new RegExp(name));
    assert.ok((await getAssetTypeChoices(prisma)).other.includes(name));
    const asset = await added(car({ category: name }));
    assert.match(asset.asset_code, /^AST-AIRDRYER\w*-\d{4}$/);
    assert.ok((await getAssetTypeChoices(prisma)).inUse.includes(name));

    // The very same person, on that very type: no rename, no switch-off, no main category.
    const before = await prisma.asset_categories.findMany({ orderBy: { id: "asc" } });
    await redirected(categories.renameCategoryAction(form({ id: row.id, name: "Renamed" })));
    await redirected(categories.toggleCategoryActiveAction(form({ id: row.id })));
    await redirected(categories.createMainCategoryAction(form({ name: `Main ${name}` })));
    await redirected(categories.createSubcategoryAction(form({ name: `Sub ${name}`, parent_id: row.parent_id! })));
    assert.deepEqual(await prisma.asset_categories.findMany({ orderBy: { id: "asc" } }), before);
    assert.deepEqual([permissions.canAddAssetType(context), permissions.canManageAssets(context)], [true, false]);
  });

  it("a type is never duplicated: capitals, spaces, two clicks, two people, switched off or main category", async () => {
    const name = `Vacuum Lifter ${Date.now()}`;
    const count = () => prisma.asset_categories.count({ where: { name: { equals: name, mode: "insensitive" } } });
    await as("maintenance_manager");
    const both = await Promise.all(Array.from({ length: 6 }, () => addAssetTypeAction(name)));
    assert.equal(both.filter((r) => r.ok).length, 1);
    assert.ok(both.every((r) => r.ok || r.existing === name), JSON.stringify(both));
    assert.equal(await count(), 1);
    await as("maintenance_data_entry");
    for (const typed of [name.toUpperCase(), `  ${name.toLowerCase().replaceAll(" ", "   ")}  `]) {
      const again = await addAssetTypeAction(typed);
      assert.deepEqual([again.ok, !again.ok && again.existing], [false, name]);
    }
    const start = await prisma.asset_categories.count();
    const said = async (typed: unknown) => {
      const result = await addAssetTypeAction(typed as string);
      assert.ok(!result.ok);
      return result;
    };
    await prisma.asset_categories.updateMany({ where: { name }, data: { is_active: false } });
    const off = await said(name);
    assert.deepEqual([off.existing, /switched off/.test(off.error)], [undefined, true]);
    assert.match((await said("heavy equipment")).error, /main category/);
    assert.match((await said(" needs  REVIEW ")).error, /imported assets/);
    for (const bad of ["", " ", "x", "--", null, { name: "x" }]) assert.match((await said(bad)).error, /at least 2/);
    assert.match((await said("y".repeat(81))).error, /80 characters/);
    assert.equal(await prisma.asset_categories.count(), start);
  });

  it("other roles cannot create a type; Needs Review is for imported assets only", async () => {
    const start = await prisma.asset_categories.count();
    for (const slug of ["maintenance_engineer", "technician", "store_keeper"]) {
      await as(slug);
      const result = await addAssetTypeAction(`Refused ${Date.now()}`);
      assert.ok(!result.ok && /do not have permission/.test(result.error));
    }
    assert.equal(await prisma.asset_categories.count(), start);

    await as("maintenance_data_entry");
    assert.ok(refused(await saveAssetAction(form(car({ category: "Needs Review" })))).fieldErrors.category);
    const other = await added(car());
    assert.ok(refused(await edit(other.id, { category: "Needs Review" })).fieldErrors.category);
    // An imported one stays as it is until someone picks its real type.
    await prisma.assets.update({ where: { id: other.id }, data: { category: "Needs Review" } });
    const choices = await getAssetTypeChoices(prisma);
    assert.ok(![...choices.inUse, ...choices.other].includes("Needs Review"));
    assert.ok((await edit(other.id, { category: "Needs Review", remarks: "checked" })).ok);
    assert.equal((await prisma.assets.findUniqueOrThrow({ where: { id: other.id } })).category, "Needs Review");
    assert.ok((await edit(other.id, { category: "Car" })).ok);
  });

  it("a repeated edit saves once; an edit made on an old version is refused", async () => {
    await as("maintenance_data_entry");
    const asset = await added(car());
    const values = form({ id: asset.id, version: asset.updated_at.toISOString(), remarks: "first" });
    const both = await Promise.all([saveAssetAction(values), saveAssetAction(values)]);
    assert.ok(both.every((r) => r.ok), JSON.stringify(both));
    assert.equal((await auditOf(asset.id, "asset.update")).length, 1);
    assert.match(refused(await saveAssetAction(form({ id: asset.id, version: asset.updated_at.toISOString(), remarks: "second" }))).error, /changed by someone else/);
    assert.equal((await prisma.assets.findUniqueOrThrow({ where: { id: asset.id } })).remarks, "first");
  });

  it("refuses bad input beside its field and saves nothing", async () => {
    await as("maintenance_data_entry");
    const start = await prisma.assets.count();
    const bad = refused(await saveAssetAction(form(car({ asset_name: " ", category: "", registration_expiry_date: "2026-02-31", colour: "a|b" }))));
    assert.deepEqual(Object.keys(bad.fieldErrors).sort(), ["asset_name", "category", "colour", "registration_expiry_date"]);
    assert.ok(refused(await saveAssetAction(form(car({ category: "Rocket" })))).fieldErrors.category);
    refused(await saveAssetAction(form({ category: "Car", asset_name: "No submission id" })));
    assert.equal(await prisma.assets.count(), start);
    const gone = await prisma.assets.findFirstOrThrow({ where: { deleted_at: null, asset_name: { startsWith: RUN } } });
    await prisma.assets.update({ where: { id: gone.id }, data: { deleted_at: new Date() } });
    assert.match(refused(await edit(gone.id, { remarks: "x" })).error, /no longer in the register/);
  });

  it("an asset with Job Cards, a Daftar document and a site movement keeps them all", async () => {
    await as("maintenance_data_entry");
    const asset = await added(car({ registration_expiry_date: "2027-05-05", location: "Factory" }));
    const by = people.maintenance_data_entry;
    const card = await prisma.work_orders.create({
      data: { asset_id: asset.id, ordered_by: "E2E-MMS-Test", created_by: by, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: "In Progress", operator_complaint: RUN, date_of_order: new Date() },
    });
    const doc = await prisma.asset_documents.create({
      data: { asset_id: asset.id, document_type: "Registration", document_category: "vehicle_registration", file_name: "daftar.pdf", file_path: `${asset.id}/daftar.pdf`, expiry_date: new Date("2027-05-05"), uploaded_by: by },
    });
    const move = await prisma.asset_movements.create({ data: { asset_id: asset.id, status: "ACTIVE", from_location: "Factory", to_location: "Site 9", sent_date: new Date("2026-12-01") } });
    await prisma.assets.update({ where: { id: asset.id }, data: { location: "Site 9" } });
    const total = await prisma.assets.count();

    assert.ok(refused(await edit(asset.id, { registration_expiry_date: "2028-01-01" })).fieldErrors.registration_expiry_date);
    assert.ok(refused(await edit(asset.id, { location: "Yard" })).fieldErrors.location);
    assert.ok((await edit(asset.id, { asset_name: `${RUN} Renamed`, category: "Pickup", chassis_number: "NEW" })).ok);

    const now = await prisma.assets.findUniqueOrThrow({ where: { id: asset.id }, include: { work_orders: true, asset_documents: true, asset_movements: true } });
    assert.deepEqual([now.asset_code, now.category, now.location, now.registration_expiry_date?.toISOString().slice(0, 10)], [asset.asset_code, "Pickup", "Site 9", "2027-05-05"]);
    assert.deepEqual([now.work_orders.map((w) => w.id), now.asset_documents.map((d) => d.id), now.asset_movements.map((m) => m.id)], [[card.id], [doc.id], [move.id]]);
    assert.equal(await prisma.assets.count(), total);
  });
});
