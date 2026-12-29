// Add Materials on an ordinary open Job Card (never submitted, never returned),
// e.g. REC/MD/MECH/JOB/0036 — the real save action against a REAL, DISPOSABLE
// PostgreSQL database, as the standard Data Entry role. Refuses to run unless
// DATABASE_URL names a database ending in "_test".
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
if (!dbName.endsWith("_test")) throw new Error(`Refusing to run: DATABASE_URL must point at a disposable *_test database (got "${dbName || "unset"}").`);
register("./session-stub-hooks.mjs", import.meta.url);

const { prisma } = await import("@/lib/db/prisma");
const { requireUser } = await import("@/lib/auth/context");
const { saveJobCardEditAction } = await import("@/app/actions/maintenance");
const { confirmRequirementNotRequired } = await import("@/lib/backend/work-orders/closure-requirements");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `ADDM-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
const tokens = new Map<string, string>();

async function as(slug: "maintenance_data_entry" | "technician"): Promise<Ctx> {
  if (!tokens.has(slug)) {
    const user = await prisma.auth_users.findFirst({
      // Standard role account: no personal permission overrides.
      where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug } } },
      select: { id: true, profile_id: true },
    });
    assert.ok(user, `an active ${slug} account is required`);
    assert.equal(await prisma.user_permission_overrides.count({ where: { profile_id: user.profile_id } }), 0, "no personal overrides");
    const token = randomBytes(32).toString("hex");
    const s = await prisma.auth_sessions.create({
      data: { user_id: user.id, profile_id: user.profile_id, session_token_hash: createHash("sha256").update(token).digest("hex"), expires_at: new Date(Date.now() + 3600_000) },
      select: { id: true },
    });
    sessionIds.push(s.id);
    tokens.set(slug, token);
  }
  g.__TEST_SESSION_TOKEN = tokens.get(slug)!;
  return requireUser();
}
const dataEntry = () => as("maintenance_data_entry");

const mat = (s: string) => `${RUN} ${s}`;
const keyOf = (name: string, unit: string) => `manual:${name.toLowerCase()}|${unit.toLowerCase()}`;
const movements = (name: string) => prisma.offline_inventory_movements.findMany({ where: { manual_material_name: name, deleted_at: null }, orderBy: { created_at: "asc" } });
async function balance(name: string, unit: string) {
  return (await movements(name)).filter((m) => m.unit === unit).reduce((n, m) => n + (m.movement_type === "ISSUED" ? -1 : 1) * Number(m.quantity), 0);
}
async function stock(name: string, qty: number, unit: string, unitCost: number | null = null) {
  const by = (await dataEntry()).userId;
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: name, quantity: qty, unit, unit_cost: unitCost, total_cost: unitCost !== null ? unitCost * qty : null, created_by: by, created_at: new Date(Date.now() - 86_400_000) },
  });
}

/** Created without workers or materials; two workers assigned afterwards, work Not Started. */
async function jobCard(opts: { status?: string; workers?: number } = {}) {
  const by = (await dataEntry()).userId;
  const wo = await prisma.work_orders.create({
    data: { ordered_by: RUN, created_by: by, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: opts.status ?? "Approved", date_of_order: new Date("2026-12-20T00:00:00Z"), job_card_start_date: new Date("2026-12-20T00:00:00Z") },
  });
  workOrderIds.push(wo.id);
  const workers = await prisma.workerProfile.findMany({ where: { is_active: true }, take: opts.workers ?? 2, select: { id: true } });
  for (const w of workers) await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: wo.id, worker_id: w.id, worker_role: "Technician", hourly_rate_snapshot: 2, estimated_hours: 3, status: "active", assigned_by: by } });
  return prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } });
}
async function openRequest(workOrderId: string, name: string, status: string) {
  const by = (await dataEntry()).userId;
  return prisma.parts_requests.create({
    data: { work_order_id: workOrderId, requested_by: by, created_by: by, status, parts_request_items: { create: [{ description: name, quantity_requested: 2, unit: "PCS" }] } },
  });
}

type Fields = Record<string, string>;
async function save(workOrderId: string, fields: Fields) {
  await dataEntry();
  const wo = await prisma.work_orders.findUniqueOrThrow({ where: { id: workOrderId } });
  const f = new FormData();
  const base: Fields = { id: workOrderId, edit_version: wo.updated_at.toISOString(), ordered_by: wo.ordered_by ?? RUN, date_of_order: "2026-12-20", maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", job_card_start_date: "2026-12-20" };
  for (const [k, v] of Object.entries({ ...base, ...fields })) f.set(k, v);
  try {
    return await saveJobCardEditAction(null, f);
  } catch (error) {
    if (String((error as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT")) return { redirected: String((error as { digest: string }).digest).split(";")[2] };
    throw error;
  }
}
const pick = (name: string, unit: string, qty: number): Fields => ({ inv_req_present: "1", inv_req_key_0: keyOf(name, unit), inv_req_description_0: name, inv_req_unit_0: unit, inv_req_qty_0: String(qty) });
const errorOf = (r: unknown) => String((r as { error?: string }).error);
const manual: Fields = { manual_req_present: "1", manual_req_description_0: "Hose clamp", manual_req_quantity_0: "2", manual_req_unit_0: "PCS" };
/** Everything that saving materials must never touch, plus the lines and requests. */
async function state(id: string) {
  const [wo, team, sessions, lines, requests, moved, materials] = await Promise.all([
    prisma.work_orders.findUniqueOrThrow({ where: { id } }),
    prisma.workOrderWorkerAssignment.findMany({ where: { work_order_id: id }, orderBy: { id: "asc" } }),
    prisma.workOrderWorkSession.findMany({ where: { work_order_id: id }, orderBy: { id: "asc" } }),
    prisma.workOrderRequiredPart.findMany({ where: { work_order_id: id }, orderBy: [{ created_at: "asc" }, { id: "asc" }] }),
    prisma.parts_requests.count({ where: { work_order_id: id } }),
    prisma.offline_inventory_movements.count(),
    prisma.parts.count(),
  ]);
  return {
    kept: JSON.stringify({ status: wo.status, start: wo.starting_datetime, end: wo.ending_datetime, estimate: wo.estimated_labor_hours, completed: wo.work_completed_at, team, sessions, moved, materials }),
    lines: lines.map((l) => [l.entry_type, l.description, Number(l.quantity_required), l.unit_of_measure]),
    requests,
  };
}
const activeNotRequired = (id: string) => prisma.jobCardRequirementConfirmation.count({ where: { work_order_id: id, requirement: "materials", superseded_at: null } });

describe("Add Materials on an open Job Card (disposable DB)", () => {
  before(async () => void (await dataEntry()));

  after(async () => {
    const requests = (await prisma.parts_requests.findMany({ where: { work_order_id: { in: workOrderIds } }, select: { id: true } })).map((r) => r.id);
    const entities = [...workOrderIds, ...requests];
    await prisma.offline_inventory_movements.deleteMany({ where: { OR: [{ manual_material_name: { startsWith: RUN } }, { related_work_order_id: { in: workOrderIds } }] } });
    await prisma.purchase_requests.deleteMany({ where: { parts_request_id: { in: requests } } });
    await prisma.approvals.deleteMany({ where: { OR: [{ work_order_id: { in: workOrderIds } }, { parts_request_id: { in: requests } }] } });
    await prisma.parts_requests.deleteMany({ where: { id: { in: requests } } });
    await prisma.jobCardRequirementConfirmation.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    await prisma.audit_logs.deleteMany({ where: { entity_id: { in: entities } } }).catch(() => {});
    await prisma.notifications.deleteMany({ where: { entity_id: { in: entities } } }).catch(() => {});
    await prisma.job_card_material_cost_changes.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    await prisma.workOrderWorkSession.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    await prisma.workOrderRequiredPart.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    await prisma.work_orders.deleteMany({ where: { id: { in: workOrderIds } } });
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  it("JOB/0036: Inventory + manual saved on the right card, back to Daily Activity, nothing else changes", async () => {
    const belt = mat("V Belt");
    await stock(belt, 5, "PCS");
    const other = await jobCard();
    const wo = await jobCard();
    const before = await state(wo.id);
    const otherBefore = await state(other.id);
    const r = await save(wo.id, { ...pick(belt, "PCS", 2), ...manual, return_from: "daily-activity", return_status: "needs-action", return_team: "Mechanical" });
    const url = new URL(String((r as { redirected: string }).redirected), "http://x");
    assert.equal(url.pathname, "/maintenance/daily-activity");
    assert.deepEqual(Object.fromEntries(url.searchParams), { status: "needs-action", team: "Mechanical", card: wo.id, success: "work-order-saved" });
    const after = await state(wo.id);
    assert.deepEqual(after.lines, [["inventory", belt, 2, "PCS"], ["manual", "Hose clamp", 2, "PCS"]]);
    assert.equal(after.kept, before.kept, "status, workers, hours, stock and Inventory unchanged");
    assert.equal(after.requests, 0, "no request is created");
    assert.deepEqual(await state(other.id), { ...otherBefore }, "the other card is untouched");
  });

  it("opened from the Job Card, Save goes back to the Job Card", async () => {
    const wo = await jobCard();
    const r = await save(wo.id, manual);
    assert.match(String((r as { redirected: string }).redirected), new RegExp("^/maintenance/work-orders/" + wo.id + "\\?success="));
  });

  it("double Save: one set of lines, no request, no stock change", async () => {
    const belt = mat("Double Belt");
    await stock(belt, 5, "PCS");
    const wo = await jobCard();
    const before = await state(wo.id);
    const fields = { ...pick(belt, "PCS", 2), ...manual, edit_version: wo.updated_at.toISOString() };
    const results = await Promise.all([save(wo.id, fields), save(wo.id, fields)]);
    assert.equal(results.filter((r) => r && "redirected" in r).length, 1, JSON.stringify(results));
    const after = await state(wo.id);
    assert.equal(after.lines.length, 2);
    assert.equal(after.requests, 0);
    assert.equal(after.kept, before.kept);
  });

  it("before workers are assigned, after work starts, and more than is in stock", async () => {
    const belt = mat("Short Belt");
    await stock(belt, 1, "PCS");
    const none = await jobCard({ workers: 0 });
    assert.ok("redirected" in (await save(none.id, pick(belt, "PCS", 1)))!);
    const wo = await jobCard({ status: "In Progress" });
    const a = await prisma.workOrderWorkerAssignment.findFirstOrThrow({ where: { work_order_id: wo.id } });
    await prisma.workOrderWorkSession.create({ data: { work_order_id: wo.id, worker_assignment_id: a.id, worker_id: a.worker_id, started_at: new Date(Date.now() - 60_000), status: "Active", hourly_rate_snapshot: 2, entered_by: (await dataEntry()).userId } });
    const before = await state(wo.id);
    assert.ok("redirected" in (await save(wo.id, pick(belt, "PCS", 4)))!);
    const after = await state(wo.id);
    assert.deepEqual(after.lines, [["inventory", belt, 4, "PCS"]]);
    assert.equal(after.kept, before.kept, "the running timer and the stock of 1 stay as they are");
    assert.equal(after.requests, 0);
    assert.equal(await balance(belt, "PCS"), 1);
  });

  it("Not Required by mistake: adding a material replaces the confirmation, kept in history", async () => {
    const wo = await jobCard();
    await confirmRequirementNotRequired(await dataEntry(), { workOrderId: wo.id, requirement: "materials" });
    assert.equal(await activeNotRequired(wo.id), 1);
    assert.ok("redirected" in (await save(wo.id, manual))!);
    assert.equal(await activeNotRequired(wo.id), 0);
    assert.equal(await prisma.jobCardRequirementConfirmation.count({ where: { work_order_id: wo.id } }), 1);
  });

  it("an open approved request keeps its lock and no second request is made", async () => {
    const belt = mat("Locked Belt");
    await stock(belt, 5, "PCS");
    const wo = await jobCard();
    await openRequest(wo.id, belt, "Approved");
    const r = await save(wo.id, pick(belt, "PCS", 2));
    assert.match(errorOf(r), /is approved\. Ask your Manager to return it/);
    assert.deepEqual((await state(wo.id)).lines, []);
    assert.equal((await state(wo.id)).requests, 1);
  });

  it("refused: waiting for closure approval, closed, and a user without the right", async () => {
    for (const status of ["Closure Requested", "Closed"]) {
      const wo = await jobCard();
      await prisma.work_orders.update({ where: { id: wo.id }, data: { status } });
      const r = await save(wo.id, { ...manual, return_from: "daily-activity" });
      assert.match(String((r as { redirected: string }).redirected), /error=not-editable/);
      assert.deepEqual((await state(wo.id)).lines, []);
    }
    const wo = await jobCard();
    await dataEntry();
    const f = new FormData();
    for (const [k, v] of Object.entries({ id: wo.id, ordered_by: RUN, date_of_order: "2026-12-20", ...manual })) f.set(k, v);
    await as("technician");
    await assert.rejects(saveJobCardEditAction(null, f), "a technician may not edit a Job Card");
    assert.deepEqual((await state(wo.id)).lines, []);
  });
});
