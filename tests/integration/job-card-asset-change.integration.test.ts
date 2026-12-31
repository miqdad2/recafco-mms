// Edit Job Card — choosing another asset, against a REAL, DISPOSABLE
// PostgreSQL database: the asset link and the details copied from it are saved
// together, the server reads them from the asset, and nothing else changes.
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
const { getAssetHistory } = await import("@/lib/reports/asset-history");

const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `JCA-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
let creatorId = "";
type Asset = Awaited<ReturnType<typeof prisma.assets.create>>;
let first: Asset, second: Asset, bare: Asset;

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

const OLD_COPY = { asset_category: "Bobcat", serial_number: "OLD-SN", plate_number: "21099", job_location: "spare" };
async function jobCard(status = "In Progress") {
  const wo = await prisma.work_orders.create({
    data: {
      ordered_by: RUN, created_by: creatorId, asset_id: first.id, ...OLD_COPY, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status,
      date_of_order: new Date("2026-12-20T00:00:00Z"), operator_complaint: "Leak", running_hours: 120, total_labor_cost: 0, total_material_cost: 0,
    },
  });
  workOrderIds.push(wo.id);
  return wo;
}

type Fields = Record<string, string>;
/** What the old form sent: every copied field as it was, only the asset id is new. */
async function save(workOrderId: string, fields: Fields) {
  const wo = await prisma.work_orders.findUniqueOrThrow({ where: { id: workOrderId } });
  const f = new FormData();
  const base: Fields = {
    id: workOrderId, edit_version: wo.updated_at.toISOString(), ordered_by: wo.ordered_by, date_of_order: "2026-12-20", maintenance_type: "Repair", worker_type: "Mechanical",
    priority: "Normal", operator_complaint: "Leak", running_hours: "120", asset_id: wo.asset_id ?? "", ...OLD_COPY,
  };
  for (const [k, v] of Object.entries({ ...base, ...fields })) f.set(k, v);
  try {
    return await saveJobCardEditAction(null, f);
  } catch (error) {
    const digest = String((error as { digest?: string })?.digest ?? "");
    if (digest.startsWith("NEXT_REDIRECT")) return { redirected: digest };
    throw error;
  }
}
const read = (id: string) => prisma.work_orders.findUniqueOrThrow({ where: { id } });
const copied = (w: { asset_id: string | null; asset_category: string | null; serial_number: string | null; plate_number: string | null; job_location: string | null }) => [w.asset_id, w.asset_category, w.serial_number, w.plate_number, w.job_location];
const isSaved = (r: unknown) => assert.match(String((r as { redirected?: string } | null)?.redirected), /success=work-order-saved/, JSON.stringify(r));

describe("Edit Job Card — asset change (disposable DB)", () => {
  before(async () => {
    creatorId = (await signInAs("maintenance_data_entry")).userId;
    const make = (n: number, data: object) =>
      prisma.assets.create({ data: { asset_code: `${RUN}-${n}`, asset_name: "JCB Mini Loader", category: "Bobcat", created_by: creatorId, ...data } });
    first = await make(1, { plate_number: "21099", location: "spare" });
    second = await make(2, { category: "Loader", plate_number: "33121", serial_number: "NEW-SN", chassis_number: "CH-2", location: "Workshop" });
    bare = await make(3, { chassis_number: "CH-3" });
  });
  after(async () => {
    const ids = { in: workOrderIds };
    await prisma.audit_logs.deleteMany({ where: { entity_id: ids } }).catch(() => {});
    await prisma.notifications.deleteMany({ where: { entity_id: ids } }).catch(() => {});
    await prisma.work_orders.deleteMany({ where: { id: ids } });
    await prisma.asset_movements.deleteMany({ where: { assets: { asset_code: { startsWith: RUN } } } });
    await prisma.assets.deleteMany({ where: { asset_code: { startsWith: RUN } } });
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  for (const role of ["maintenance_data_entry", "maintenance_manager"]) {
    it(`${role}: the new asset's category, serial and plate are saved with it, whatever was posted`, async () => {
      await signInAs(role);
      const wo = await jobCard();
      const master = await prisma.assets.findMany({ where: { asset_code: { startsWith: RUN } }, orderBy: { asset_code: "asc" } });
      isSaved(await save(wo.id, { asset_id: second.id, job_location: "Workshop" }));
      const saved = await read(wo.id);
      assert.deepEqual(copied(saved), [second.id, "Loader", "NEW-SN", "33121", "Workshop"]);
      // Only the asset, its details and the edit stamp differ.
      const rest = ({ asset_id: _a, asset_category: _b, serial_number: _c, plate_number: _d, job_location: _e, updated_at: _f, updated_by: _g, ...r }: typeof saved) => r;
      assert.deepEqual(rest(saved), rest(wo));
      assert.deepEqual(await prisma.assets.findMany({ where: { asset_code: { startsWith: RUN } }, orderBy: { asset_code: "asc" } }), master, "the asset records stay as they were");
      const audit = await prisma.audit_logs.findFirstOrThrow({ where: { entity_id: wo.id, action: "work_order.update" } });
      const changes = (audit.metadata as { changes: Array<{ field: string; from: string; to: string }> }).changes;
      assert.deepEqual(changes.find((c) => c.field === "plate_number"), { field: "plate_number", label: "Plate number", from: "21099", to: "33121" });
      assert.match(changes.find((c) => c.field === "asset")!.to, new RegExp(`${RUN}-2`));
    });
  }

  it("a replacement without plate or serial clears both; the chassis number is not used as the serial", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    isSaved(await save(wo.id, { asset_id: bare.id, job_location: "" }));
    assert.deepEqual(copied(await read(wo.id)), [bare.id, "Bobcat", null, null, null]);
  });

  it("an unrelated edit keeps the details saved earlier, even after the asset record changed", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    await prisma.assets.update({ where: { id: first.id }, data: { plate_number: "99999", category: "Loader" } });
    try {
      isSaved(await save(wo.id, { operator_complaint: "Leak at the left hose" }));
      assert.deepEqual(copied(await read(wo.id)), [first.id, ...Object.values(OLD_COPY)]);
      isSaved(await save(wo.id, { plate_number: "21099-A" }));
      assert.equal((await read(wo.id)).plate_number, "21099-A", "a hand correction with the same asset is still saved");
    } finally {
      await prisma.assets.update({ where: { id: first.id }, data: { plate_number: "21099", category: "Bobcat" } });
    }
  });

  it("No asset selected: the old asset's identifiers are not kept", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    isSaved(await save(wo.id, { asset_id: "", job_location: "Bay 2" }));
    assert.deepEqual(copied(await read(wo.id)), [null, null, null, null, "Bay 2"]);
  });

  it("a removed asset, or one that changed since the page was opened, is refused and nothing is saved", async () => {
    await signInAs("maintenance_data_entry");
    const wo = await jobCard();
    const gone = await prisma.assets.create({ data: { asset_code: `${RUN}-9`, asset_name: "Gone", category: "Bobcat", deleted_at: new Date() } });
    for (const [asset, message] of [[gone.id, /no longer available/], ["11111111-1111-4111-8111-111111111111", /no longer available/]] as const) {
      const r = (await save(wo.id, { asset_id: asset })) as { error?: string; field?: string };
      assert.match(r.error ?? "", message);
      assert.equal(r.field, "asset_id");
    }
    const r = (await save(wo.id, { asset_id: second.id, asset_seen: JSON.stringify(["Loader", "NEW-SN", "OLD PLATE", "Workshop"]) })) as { error?: string; field?: string; freshAsset?: { plate: string } };
    assert.match(r.error ?? "", /changed since you opened/);
    assert.equal(r.freshAsset?.plate, "33121", "the form gets the latest details");
    assert.deepEqual(copied(await read(wo.id)), [first.id, ...Object.values(OLD_COPY)]);
  });

  it("closed or waiting for closure: refused; a user without the edit permission: refused", async () => {
    await signInAs("maintenance_data_entry");
    for (const status of ["Closed", "Closure Requested"]) {
      const wo = await jobCard(status);
      assert.match(String(((await save(wo.id, { asset_id: second.id })) as { redirected?: string }).redirected), /not-editable/);
      assert.equal((await read(wo.id)).asset_id, first.id);
    }
    const wo = await jobCard();
    await signInAs("technician");
    const r = (await save(wo.id, { asset_id: second.id }).catch((e: Error) => ({ redirected: e.message }))) as { redirected?: string } | null;
    assert.doesNotMatch(String(r?.redirected), /success/);
    assert.equal((await read(wo.id)).asset_id, first.id);
  });

  it("Asset Repair History: the Job Card is under the new asset only, once, with the same charges", async () => {
    const context = await signInAs("maintenance_manager");
    const wo = await jobCard();
    const history = async () => {
      const h = await getAssetHistory(context, { location: "", assetType: "", assetId: "", division: "", status: "", from: "", to: "" } as never);
      return h.assets.flatMap((a) => (a as unknown as { id: string; jobCards: Array<{ id: string; charges?: unknown }> }).jobCards.filter((c) => c.id === wo.id).map((c) => ({ asset: a.id, charges: c.charges })));
    };
    const before = await history();
    assert.deepEqual(before.map((x) => x.asset), [first.id]);
    isSaved(await save(wo.id, { asset_id: second.id }));
    assert.deepEqual(await history(), [{ asset: second.id, charges: before[0].charges }]);
  });
});
