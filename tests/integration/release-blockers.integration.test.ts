// The three release blockers of 2026-12-30: stock issued for a material that is
// not on the Job Card, stock and requests on a finished Job Card, and the same
// Issue / Receive form submitted twice. Real actions and services, REAL,
// DISPOSABLE PostgreSQL database only (DATABASE_URL must end in "_test").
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
const { getClosureReviewDetailAction } = await import("@/app/actions/closure-requests");
const { issueOfflineMaterialAction, receiveOfflineMaterialAction } = await import("@/app/actions/offline-inventory");
const { approvePartsRequest, createPartsRequest } = await import("@/lib/backend/parts-requests/service");
const { approveJobCardClosure, closeWorkOrder, requestJobCardClosure } = await import("@/lib/backend/work-orders/service");
const { MATERIAL_ADDED_ACTION } = await import("@/lib/backend/store/job-card-added-material");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const { getJobCardCostSummary } = await import("@/lib/work-orders/job-card-cost-summary");
const { getAssetHistory } = await import("@/lib/reports/asset-history");
const { parseAssetHistoryFilters } = await import("@/lib/reports/asset-history-filters");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `BLOCK-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
const tokens = new Map<string, string>();

async function as(slug: "maintenance_data_entry" | "maintenance_manager"): Promise<Ctx> {
  if (!tokens.has(slug)) {
    const user = await prisma.auth_users.findFirst({
      // Standard role account: no personal permission overrides.
      where: { is_active: true, deleted_at: null, profiles: { is_active: true, roles: { slug }, ...(slug === "maintenance_manager" ? { can_view_costs: true } : {}) } },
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
const manager = () => as("maintenance_manager");

const mat = (s: string) => `${RUN} ${s}`;
const movements = (name: string) => prisma.offline_inventory_movements.findMany({ where: { manual_material_name: name, deleted_at: null }, orderBy: { created_at: "asc" } });
async function stock(name: string, qty: number, unit: string, unitCost: number | null = null) {
  const by = (await dataEntry()).userId;
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: name, quantity: qty, unit, unit_cost: unitCost, total_cost: unitCost !== null ? unitCost * qty : null, created_by: by, created_at: new Date(Date.now() - 86_400_000) },
  });
}

/** An in-progress Job Card with one finished worker (90 minutes) and no materials. */
async function jobCard(status = "In Progress") {
  const by = (await dataEntry()).userId;
  const wo = await prisma.work_orders.create({
    data: { ordered_by: RUN, created_by: by, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", status, date_of_order: new Date("2026-12-20T00:00:00Z"), job_card_start_date: new Date("2026-12-20T00:00:00Z") },
  });
  workOrderIds.push(wo.id);
  const worker = await prisma.workerProfile.findFirstOrThrow({ select: { id: true } });
  const assignment = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: wo.id, worker_id: worker.id, worker_role: "Technician", hourly_rate_snapshot: 2, status: "finished", assigned_by: by } });
  await prisma.workOrderWorkSession.create({
    data: { work_order_id: wo.id, worker_assignment_id: assignment.id, worker_id: worker.id, started_at: new Date("2026-12-20T06:00:00Z"), stopped_at: new Date("2026-12-20T07:30:00Z"), status: "Completed", duration_minutes: 90, hourly_rate_snapshot: 2, calculated_amount: 3, entered_by: by },
  });
  await prisma.work_order_attachments.create({ data: { work_order_id: wo.id, attachment_type: "Photo", file_name: "before.jpg", file_path: `${wo.id}/before.jpg`, content_type: "image/jpeg", uploaded_by: by } });
  return wo;
}

type Fields = Record<string, string>;
type Result = Awaited<ReturnType<typeof issueOfflineMaterialAction>>;
/** One opened form: the same FormData sent again is a retry. */
function stockForm(name: string, qty: number, extra: Fields = {}) {
  const f = new FormData();
  for (const [k, v] of Object.entries({ submission_id: randomUUID(), movement_date: "2026-12-29", part_id: "__manual__", manual_material_name: name, category: "Other", quantity: String(qty), unit: "PCS", counterparty: RUN, purpose: RUN, ...extra })) f.set(k, v);
  return f;
}
const copy = (f: FormData, changes: Fields = {}) => {
  const c = new FormData();
  for (const [k, v] of f.entries()) c.set(k, v);
  for (const [k, v] of Object.entries(changes)) c.set(k, v);
  return c;
};
const onCard = (id: string, add = false): Fields => ({ related_work_order_id: id, ...(add ? { add_to_job_card: "1" } : {}) });
const issue = (f: FormData) => issueOfflineMaterialAction(null, f);
const receive = (f: FormData) => receiveOfflineMaterialAction(null, f);
const errorOf = (r: unknown) => String((r as { error?: string } | null)?.error ?? "");
const balance = async (name: string) => (await movements(name)).reduce((n, m) => n + (m.movement_type === "ISSUED" ? -1 : 1) * Number(m.quantity), 0);
const linesOf = (id: string) => prisma.workOrderRequiredPart.findMany({ where: { work_order_id: id }, orderBy: { description: "asc" } });
const statusOf = async (id: string) => (await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status;
const addLine = (id: string, name: string, qty: number) => prisma.workOrderRequiredPart.create({ data: { work_order_id: id, entry_type: "inventory", description: name, inventory_material_key: `manual:${name.toLowerCase()}|pcs`, quantity_required: qty, unit_of_measure: "PCS" } });
async function materialCost(id: string) {
  const ctx = await manager();
  const s = (await getJobCardCostSummary(ctx, id, await getMaterialFulfillmentForWorkOrder(prisma, id)))!;
  return { total: s.materialCostTotal, missing: s.hasUnpricedMaterial };
}
/** What Asset Repair History shows for this Job Card, read as the Manager. */
async function reportCharge(id: string) {
  const asset = (await prisma.work_orders.findUniqueOrThrow({ where: { id } })).asset_id ?? (await prisma.assets.create({ data: { asset_code: `${RUN}-${id.slice(0, 8)}`, asset_name: RUN, category: RUN } })).id;
  await prisma.work_orders.update({ where: { id }, data: { asset_id: asset } });
  const report = await getAssetHistory(await manager(), parseAssetHistoryFilters({ assetId: asset }));
  const c = report.assets[0].jobCards[0].charges!;
  return { material: c.material, notIncluded: c.notIncluded, incomplete: c.checks.length > 0, total: report.totals!.material };
}
async function requestClosure(id: string) {
  await requestJobCardClosure(await dataEntry(), id, RUN);
}
async function approve(id: string, edits: Array<{ kind: "issue"; movementId: string; unitCost: number }> = []) {
  const ctx = await manager();
  const detail = (await getClosureReviewDetailAction(id))!;
  return approveJobCardClosure(ctx, id, undefined, { expectedTimeFingerprint: detail.timeFingerprint, materialPrices: { edits, reason: edits.length ? "test" : null } });
}
/** A closed Job Card with one listed, fully issued material. */
async function closedCard(name: string) {
  const wo = await jobCard();
  await stock(name, 10, "PCS", 2);
  await addLine(wo.id, name, 1);
  await dataEntry();
  assert.equal((await issue(stockForm(name, 1, onCard(wo.id))))?.ok, true);
  await requestClosure(wo.id);
  await approve(wo.id);
  assert.equal(await statusOf(wo.id), "Closed");
  return wo.id;
}
async function requestFor(workOrderId: string, name: string, qty: number) {
  return createPartsRequest(await dataEntry(), {
    workOrderId, remarks: RUN,
    items: [{ part_id: null, description: name, part_number: null, ss_rec_code: null, unit_price: null, remarks: null, unit: "PCS", inventory_material_key: `manual:${name.toLowerCase()}|pcs`, purchase_unit: null, conversion_quantity: null, entered_unit_price: null, price_basis: null, quantity_requested: qty }],
  } as Parameters<typeof createPartsRequest>[1]);
}

describe("Release blockers (disposable DB)", () => {
  before(async () => void (await dataEntry()));

  after(async () => {
    const requests = (await prisma.parts_requests.findMany({ where: { work_order_id: { in: workOrderIds } }, select: { id: true } })).map((r) => r.id);
    const entities = [...workOrderIds, ...requests];
    await prisma.job_card_material_cost_changes.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    const moved = (await prisma.offline_inventory_movements.findMany({ where: { OR: [{ manual_material_name: { startsWith: RUN } }, { related_work_order_id: { in: workOrderIds } }] }, select: { id: true } })).map((m) => m.id);
    await prisma.audit_logs.deleteMany({ where: { entity_id: { in: moved } } });
    await prisma.offline_inventory_movements.deleteMany({ where: { OR: [{ manual_material_name: { startsWith: RUN } }, { related_work_order_id: { in: workOrderIds } }] } });
    await prisma.purchase_requests.deleteMany({ where: { parts_request_id: { in: requests } } });
    await prisma.approvals.deleteMany({ where: { OR: [{ work_order_id: { in: workOrderIds } }, { parts_request_id: { in: requests } }] } });
    await prisma.parts_requests.deleteMany({ where: { id: { in: requests } } });
    await prisma.jobCardRequirementConfirmation.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    await prisma.audit_logs.deleteMany({ where: { entity_id: { in: entities } } }).catch(() => {});
    await prisma.notifications.deleteMany({ where: { entity_id: { in: entities } } }).catch(() => {});
    await prisma.workOrderWorkSession.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    await prisma.workOrderRequiredPart.deleteMany({ where: { work_order_id: { in: workOrderIds } } });
    await prisma.work_orders.deleteMany({ where: { id: { in: workOrderIds } } });
    await prisma.assets.deleteMany({ where: { asset_code: { startsWith: RUN } } });
    await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  // ── 1. Material that is not on the Job Card ───────────────────────────────

  it("1a. 29 KWD: Add & Issue saves line, stock and charge; Closure Review and the closed card show all of it", async () => {
    const wo = await jobCard();
    const [listed, extra] = [mat("Listed"), mat("Extra")];
    await stock(listed, 10, "PCS", 2);
    await stock(extra, 10, "PCS", 9);
    await addLine(wo.id, listed, 1);
    await dataEntry();
    assert.equal((await issue(stockForm(listed, 1, onCard(wo.id))))?.ok, true);

    const form = stockForm(extra, 3, onCard(wo.id));
    const asked = await issue(form);
    assert.equal(asked?.ok === false && asked.addToJobCard, true, "asks for Add & Issue");
    assert.equal(await balance(extra), 10, "asking moves nothing");
    assert.equal((await linesOf(wo.id)).length, 1);

    assert.deepEqual(await issue(copy(form, { add_to_job_card: "1" })), { ok: true });
    assert.equal(await balance(extra), 7);
    const line = (await linesOf(wo.id)).find((l) => l.description === extra)!;
    assert.deepEqual([Number(line.quantity_required), line.unit_of_measure, line.entry_type], [3, "PCS", "inventory"]);
    const moved = (await movements(extra)).find((m) => m.movement_type === "ISSUED")!;
    assert.deepEqual([Number(moved.unit_cost), Number(moved.total_cost), moved.related_work_order_id], [9, 27, wo.id]);
    assert.equal(await prisma.audit_logs.count({ where: { entity_id: wo.id, action: MATERIAL_ADDED_ACTION } }), 1);

    await requestClosure(wo.id);
    assert.deepEqual(await materialCost(wo.id), { total: 29, missing: false }, "Closure Review");
    await approve(wo.id);
    assert.equal(await statusOf(wo.id), "Closed");
    assert.deepEqual(await materialCost(wo.id), { total: 29, missing: false }, "saved closed Job Card");
    const saved = await prisma.offline_inventory_movements.findMany({ where: { related_work_order_id: wo.id, movement_type: "ISSUED" } });
    assert.equal(saved.reduce((n, m) => n + Number(m.total_cost), 0), 29);
    assert.equal(saved.length, 2, "each material issued once");
    assert.deepEqual(await reportCharge(wo.id), { material: 29, notIncluded: 0, incomplete: false, total: 29 }, "Asset Repair History");
  });

  it("1b. shortage rules stay: Add & Issue never issues more than the stock and makes no request", async () => {
    const wo = await jobCard();
    const m = mat("Short");
    await stock(m, 2, "PCS", 1);
    await dataEntry();
    assert.match(errorOf(await issue(stockForm(m, 5, onCard(wo.id, true)))), /Not enough stock available: 2 PCS.*Manager's approval/);
    assert.deepEqual([await balance(m), (await linesOf(wo.id)).length, await prisma.parts_requests.count({ where: { work_order_id: wo.id } })], [2, 0, 0]);
    // On the list, only what the line needs can be issued.
    await addLine(wo.id, m, 1);
    assert.match(errorOf(await issue(stockForm(m, 2, onCard(wo.id, true)))), /needs only 1 PCS more/);
    assert.equal(await balance(m), 2);
  });

  it("1c. two different forms add the same material at once: one line, never a second one", async () => {
    const wo = await jobCard();
    const m = mat("Twice");
    await stock(m, 10, "PCS", 1);
    await dataEntry();
    const r = await Promise.all([issue(stockForm(m, 2, onCard(wo.id, true))), issue(stockForm(m, 2, onCard(wo.id, true)))]);
    assert.deepEqual(r.map((x) => x?.ok).sort(), [false, true]);
    assert.deepEqual([await balance(m), (await linesOf(wo.id)).length], [8, 1]);
  });

  it("1d. a missing price is shown and blocks the closure until it is entered; 0 counts as a price", async () => {
    for (const [price, total] of [[4, 8], [0, 0]]) {
      const wo = await jobCard();
      const m = mat(`NoPrice ${price}`);
      await stock(m, 5, "PCS", null);
      await dataEntry();
      assert.equal((await issue(stockForm(m, 2, onCard(wo.id, true))))?.ok, true);
      await requestClosure(wo.id);
      assert.equal((await materialCost(wo.id)).missing, true, "shown as missing");
      await assert.rejects(approve(wo.id), /price of .*NoPrice.* is missing/);
      assert.equal(await statusOf(wo.id), "Closure Requested");
      const moved = (await movements(m)).find((x) => x.movement_type === "ISSUED")!;
      assert.equal(moved.unit_cost, null, "a refused approval saves no price");
      await approve(wo.id, [{ kind: "issue", movementId: moved.id, unitCost: price }]);
      assert.equal(await statusOf(wo.id), "Closed");
      assert.deepEqual(await materialCost(wo.id), { total, missing: false });
    }
  });

  it("1e. an issue recorded before this rule joins the list at the closure request; an already closed card is not changed", async () => {
    const by = (await dataEntry()).userId;
    const old = async (status: string, name: string) => {
      const wo = await jobCard(status);
      await stock(name, 10, "PCS", 9);
      await prisma.offline_inventory_movements.create({ data: { movement_type: "ISSUED", movement_date: new Date(), manual_material_name: name, quantity: 3, unit: "PCS", unit_cost: 9, total_cost: 27, unit_cost_source: "automatic", related_work_order_id: wo.id, created_by: by } });
      return wo.id;
    };
    const waiting = await old("Closure Requested", mat("OldWaiting"));
    await assert.rejects(approve(waiting), /is not in its cost/);
    assert.equal(await statusOf(waiting), "Closure Requested");
    const direct = await old("In Progress", mat("OldDirect"));
    const ctx = await manager();
    await assert.rejects(closeWorkOrder(ctx, direct, undefined, { expectedTimeFingerprint: (await getClosureReviewDetailAction(direct))?.timeFingerprint ?? null }));
    assert.equal(await statusOf(direct), "In Progress");
    // The 29 KWD case with an older record: 2 listed + 27 issued earlier off the list.
    const listed = mat("OldListed");
    await stock(listed, 10, "PCS", 2);
    await addLine(direct, listed, 1);
    await dataEntry();
    assert.equal((await issue(stockForm(listed, 1, onCard(direct))))?.ok, true);
    const issues = async () => (await prisma.offline_inventory_movements.findMany({ where: { related_work_order_id: direct, movement_type: "ISSUED" }, orderBy: { created_at: "asc" } })).map((m) => [m.manual_material_name, Number(m.quantity), Number(m.total_cost)]);
    const recorded = [[mat("OldDirect"), 3, 27], [listed, 1, 2]];
    assert.deepEqual(await issues(), recorded);
    assert.deepEqual(await reportCharge(direct), { material: 2, notIncluded: 27, incomplete: true, total: 2 }, "report while the card is open");
    await requestClosure(direct);
    assert.deepEqual(await materialCost(direct), { total: 29, missing: false }, "Closure Review");
    await approve(direct);
    assert.equal(await statusOf(direct), "Closed");
    assert.deepEqual(await materialCost(direct), { total: 29, missing: false }, "closed Job Card");
    assert.deepEqual(await issues(), recorded, "no second stock issue and no changed cost");
    assert.deepEqual(await reportCharge(direct), { material: 29, notIncluded: 0, incomplete: false, total: 29 }, "Asset Repair History");
    assert.equal(await balance(mat("OldDirect")), 7);
    const closed = await old("Closed", mat("OldClosed"));
    const before = await prisma.offline_inventory_movements.findMany({ where: { related_work_order_id: closed } });
    await materialCost(closed);
    assert.deepEqual(await reportCharge(closed), { material: 0, notIncluded: 27, incomplete: true, total: 0 }, "an old closed total is not changed, only marked");
    assert.deepEqual([(await linesOf(closed)).length, await prisma.offline_inventory_movements.findMany({ where: { related_work_order_id: closed } })], [0, before]);
  });

  // ── 2. Finished Job Card ──────────────────────────────────────────────────

  it("2a. a closed Job Card refuses issue, receipt, new request and approval; nothing changes", async () => {
    const m = mat("Closed");
    const id = await closedCard(m);
    const other = mat("ClosedOther");
    await stock(other, 10, "PCS", 5);
    const by = (await dataEntry()).userId;
    const waiting = await prisma.parts_requests.create({ data: { work_order_id: id, requested_by: by, created_by: by, status: "Requested", remarks: RUN, parts_request_items: { create: [{ description: other, quantity_requested: 5, unit: "PCS" }] } } });
    const snapshot = async () => ({
      stock: [await balance(m), await balance(other)], cost: await materialCost(id), lines: (await linesOf(id)).length, status: await statusOf(id),
      requests: (await prisma.parts_requests.findMany({ where: { work_order_id: id }, select: { id: true, status: true, approved_by: true, updated_at: true } })),
    });
    const before = await snapshot();
    await dataEntry();
    // Stale pages: the forms were opened while the Job Card was open.
    for (const r of [await issue(stockForm(other, 2, onCard(id))), await issue(stockForm(other, 2, onCard(id, true))), await issue(stockForm(m, 1, onCard(id))), await receive(stockForm(other, 4, onCard(id)))]) {
      assert.match(errorOf(r), /is closed\. Nothing was saved/);
    }
    await assert.rejects(requestFor(id, other, 5), /is closed\. Nothing was saved/);
    await assert.rejects(approvePartsRequest(await manager(), { partsRequestId: waiting.id } as Parameters<typeof approvePartsRequest>[1]), /is closed\. The request was not approved/);
    assert.deepEqual(await snapshot(), before);
  });

  it("2b. closure approved while stock is submitted: whichever is second is refused", async () => {
    const winners = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const wo = await jobCard();
      const [m, extra] = [mat(`Race ${i}`), mat(`RaceExtra ${i}`)];
      await stock(m, 10, "PCS", 2);
      await stock(extra, 10, "PCS", 9);
      await addLine(wo.id, m, 1);
      await dataEntry();
      assert.equal((await issue(stockForm(m, 1, onCard(wo.id))))?.ok, true);
      const ctx = await manager();
      const time = (await getClosureReviewDetailAction(wo.id))!.timeFingerprint;
      const close = () => closeWorkOrder(ctx, wo.id, undefined, { expectedTimeFingerprint: time }).then(() => "closed", (e: Error) => e.message);
      // The session is read when each action starts, so both run as the Manager here.
      const add = () => issue(stockForm(extra, 3, onCard(wo.id, true)));
      // One of them starts a little later, so both orders happen while the other is still running.
      const later = <T,>(ms: number, run: () => Promise<T>) => new Promise<T>((done, fail) => setTimeout(() => run().then(done, fail), ms));
      const [a, b]: [string, Result] = await Promise.all([later(i % 2 ? 0 : 60 * i, close), later(i % 2 ? 40 * i : 0, add)]);
      const issued = 10 - (await balance(extra));
      winners.add(a === "closed" ? "closure" : "stock");
      if (a === "closed") assert.deepEqual([b?.ok, issued, (await materialCost(wo.id)).total], [false, 0, 2]);
      else assert.deepEqual([b?.ok, issued, (await materialCost(wo.id)).total, await statusOf(wo.id)], [true, 3, 29, "In Progress"]);
    }
    assert.equal(winners.size, 2, "both orders were tried");
  });

  it("2c. waiting for closure approval: no added material and no new request", async () => {
    const wo = await jobCard();
    const m = mat("Waiting");
    await stock(m, 10, "PCS", 2);
    await addLine(wo.id, m, 1);
    await dataEntry();
    assert.equal((await issue(stockForm(m, 1, onCard(wo.id))))?.ok, true);
    await requestClosure(wo.id);
    const other = mat("WaitingOther");
    await stock(other, 10, "PCS", 2);
    assert.match(errorOf(await issue(stockForm(other, 1, onCard(wo.id, true)))), /waiting for closure approval/);
    await assert.rejects(requestFor(wo.id, other, 1), /waiting for closure approval/);
    assert.equal(await balance(other), 10);
  });

  // ── 3. The same form twice ────────────────────────────────────────────────

  it("3a. one Issue form sent several times at once or later: one issue, 45 left; a new form is a new issue", async () => {
    for (const extra of [{}, { reference_number: "REF-1" }] as Fields[]) {
      const m = mat(`Issue ${Object.keys(extra).length}`);
      await stock(m, 50, "PCS", 1);
      await dataEntry();
      const f = stockForm(m, 5, extra);
      assert.deepEqual(await Promise.all([1, 2, 3, 4].map(() => issue(copy(f)))), Array(4).fill({ ok: true }));
      assert.deepEqual(await issue(copy(f)), { ok: true });
      assert.equal(await balance(m), 45);
      assert.match(errorOf(await issue(copy(f, { quantity: "6" }))), /already saved with different details/);
      assert.equal(await balance(m), 45);
      assert.deepEqual(await issue(stockForm(m, 5, extra)), { ok: true });
      assert.equal(await balance(m), 40);
    }
  });

  it("3b. the same on a Job Card with Add & Issue: one issue, one line; a retry after closure is still answered as saved", async () => {
    const wo = await jobCard();
    const m = mat("IssueCard");
    await stock(m, 50, "PCS", 1);
    await dataEntry();
    const f = stockForm(m, 5, onCard(wo.id, true));
    assert.deepEqual(await Promise.all([1, 2, 3].map(() => issue(copy(f)))), Array(3).fill({ ok: true }));
    assert.deepEqual([await balance(m), (await linesOf(wo.id)).map((l) => Number(l.quantity_required))], [45, [5]]);
    await requestClosure(wo.id);
    await approve(wo.id);
    await dataEntry();
    assert.deepEqual(await issue(copy(f)), { ok: true });
    assert.equal(await balance(m), 45);
  });

  it("3c. one Receive form sent several times: one receipt, 57; the same delivery note from two forms at once too", async () => {
    const m = mat("Receive");
    await stock(m, 50, "PCS", 1);
    await dataEntry();
    const f = stockForm(m, 7, { reference_number: "DN-1" });
    const same = await Promise.all([1, 2, 3, 4].map(() => receive(copy(f))));
    assert.ok(same.every((r) => r?.ok));
    assert.equal(new Set(same.map((r) => (r?.ok ? r.receiptId : null))).size, 1, "every retry names the same receipt");
    assert.equal(await balance(m), 57);

    const n = mat("ReceiveNote");
    await stock(n, 50, "PCS", 1);
    await dataEntry();
    const two = await Promise.all([1, 2].map(() => receive(stockForm(n, 7, { reference_number: "DN-2" }))));
    assert.deepEqual(two.map((r) => r?.ok).sort(), [false, true]);
    assert.match(errorOf(two.find((r) => !r?.ok)), /already exists for the same reference number/);
    assert.equal(await balance(n), 57);
    assert.equal((await receive(stockForm(n, 7, { reference_number: "DN-3" })))?.ok, true, "another delivery");
    assert.equal(await balance(n), 64);
  });

  it("3d. no delivery note: a retry is one receipt, a new form is a second delivery; a page without the id is refused", async () => {
    const m = mat("ReceivePlain");
    await stock(m, 50, "PCS", 1);
    await dataEntry();
    const f = stockForm(m, 7);
    await Promise.all([receive(copy(f)), receive(copy(f))]);
    assert.equal(await balance(m), 57);
    assert.equal((await receive(stockForm(m, 7)))?.ok, true);
    assert.equal(await balance(m), 64);
    const bare = stockForm(m, 7);
    bare.delete("submission_id");
    assert.match(errorOf(await receive(bare)), /Refresh the page/);
    assert.match(errorOf(await issue(bare)), /Refresh the page/);
    assert.equal(await balance(m), 64);
  });

  it("3e. a refused try saves nothing, and the corrected form goes through with the same id", async () => {
    const m = mat("Refused");
    await stock(m, 3, "PCS", 1);
    await dataEntry();
    const f = stockForm(m, 5);
    assert.match(errorOf(await issue(copy(f))), /Not enough stock/);
    assert.deepEqual(await issue(copy(f, { quantity: "2" })), { ok: true });
    assert.equal(await balance(m), 1);
  });
});
