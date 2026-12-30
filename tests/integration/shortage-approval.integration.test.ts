// Materials added later to an open Job Card: stock on hand can be issued, the
// shortage goes through a Materials Request, the Manager's approval and a
// receipt. Real actions and services, REAL, DISPOSABLE PostgreSQL database only
// (DATABASE_URL must end in "_test").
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
const { saveJobCardEditAction } = await import("@/app/actions/maintenance");
const { issueOfflineMaterialAction, receiveOfflineMaterialAction } = await import("@/app/actions/offline-inventory");
const { getJobCardMaterialsModalDataAction, processJobCardMaterialsAction } = await import("@/app/actions/daily-activity-materials");
const { getClosureReviewDetailAction } = await import("@/app/actions/closure-requests");
const { returnRequestForCorrection } = await import("@/lib/backend/parts-requests/correction");
const { getShortagePrefill } = await import("@/lib/backend/parts-requests/shortage-prefill");
const { approvePartsRequest, createPartsRequest, issueMaterials } = await import("@/lib/backend/parts-requests/service");
const { processJobCardMaterials } = await import("@/lib/backend/work-orders/material-processing");
const { approveJobCardClosure, requestJobCardClosure } = await import("@/lib/backend/work-orders/service");
const { NEW_JOB_CARD_REQUEST_REMARKS } = await import("@/lib/parts-requests/approval-rule");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `SHRT-${Date.now()}`;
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
async function save(workOrderId: string, fields: Fields) {
  await dataEntry();
  const wo = await prisma.work_orders.findUniqueOrThrow({ where: { id: workOrderId } });
  const f = new FormData();
  const base: Fields = { id: workOrderId, edit_version: wo.updated_at.toISOString(), ordered_by: wo.ordered_by ?? RUN, date_of_order: "2026-12-20", maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", job_card_start_date: "2026-12-20" };
  for (const [k, v] of Object.entries({ ...base, ...fields })) f.set(k, v);
  try {
    return await saveJobCardEditAction(null, f);
  } catch (error) {
    if (String((error as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT")) return { redirected: true as const };
    throw error;
  }
}
const pick = (name: string, unit: string, qty: number): Fields => ({ inv_req_present: "1", inv_req_key_0: keyOf(name, unit), inv_req_description_0: name, inv_req_unit_0: unit, inv_req_qty_0: String(qty) });
const errorOf = (r: unknown) => String((r as { error?: string }).error);
const version = async (requestId: string) => (await prisma.parts_requests.findUniqueOrThrow({ where: { id: requestId } })).updated_at.toISOString();

/** What the form sends: the shortage as Request Materials for This Job fills it in. */
async function requestShortage(workOrderId: string, quantity?: number) {
  const rows = await getShortagePrefill(workOrderId);
  return createPartsRequest(await dataEntry(), {
    workOrderId,
    remarks: RUN,
    items: rows.map((r) => ({
      part_id: r.partId, description: r.description, part_number: r.partNumber || null, ss_rec_code: r.ssRecCode || null, unit_price: null, remarks: null,
      unit: r.stockUnit, inventory_material_key: r.key, purchase_unit: r.conversion ? r.purchaseUnit : null, conversion_quantity: r.conversion,
      entered_unit_price: null, price_basis: null, quantity_requested: quantity ?? r.purchaseQty * (r.conversion ?? 1),
    })),
  } as Parameters<typeof createPartsRequest>[1]);
}
const approve = async (id: string) => approvePartsRequest(await manager(), { partsRequestId: id, expectedVersion: await version(id) });
/** The receipt screen: the new total received for the request's only line. */
async function receiveTotal(id: string, total: number) {
  const row = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: id } });
  return issueMaterials(await dataEntry(), { partsRequestId: id, items: [{ itemId: row.id, quantity: total }] });
}
const moves = async (name: string) => (await movements(name)).map((m) => [m.movement_type, Number(m.quantity)]);
const line = async (id: string) => (await getJobCardMaterialsModalDataAction(id))!.fulfillment.map((f) => [f.required_qty, f.issued_qty, f.available_now, f.shortage_qty]);
const requestsOf = (id: string) => prisma.parts_requests.count({ where: { work_order_id: id } });
function form(fields: Fields) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}
const stockForm = (name: string, qty: number, workOrderId?: string) =>
  form({ submission_id: randomUUID(), movement_date: "2026-12-29", part_id: "__manual__", manual_material_name: name, category: "Other", quantity: String(qty), unit: "PCS", counterparty: RUN, purpose: RUN, ...(workOrderId ? { related_work_order_id: workOrderId } : {}) });
/** Saves the material on an open Job Card and checks that saving moved nothing. */
async function cardNeeding(name: string, qty: number) {
  const wo = await jobCard();
  const before = await moves(name);
  assert.deepEqual(await save(wo.id, pick(name, "PCS", qty)), { redirected: true });
  assert.deepEqual(await moves(name), before, "saving never moves stock");
  assert.equal(await requestsOf(wo.id), 0, "saving makes no request");
  return wo;
}

describe("Shortage on an open Job Card needs approval (disposable DB)", () => {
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

  it("1 in stock, 4 needed: issue 1, request 3, approve, receive 2 + 1, issue the rest, close", async () => {
    const hose = mat("Hose");
    await stock(hose, 1, "PCS", 5);
    const wo = await cardNeeding(hose, 4);
    assert.deepEqual(await line(wo.id), [[4, 0, 1, 3]]);

    const first = await processJobCardMaterials(await dataEntry(), wo.id);
    assert.deepEqual([first.issuedCount, first.shortCount], [1, 1]);
    assert.match(first.message, /Issued 1 material from stock\. 1 material still short/);
    assert.deepEqual(await moves(hose), [["RECEIVED", 1], ["ISSUED", 1]], "only the stock on hand; nothing received");
    assert.deepEqual(await line(wo.id), [[4, 1, 0, 3]]);
    const again = await processJobCardMaterialsAction(wo.id);
    assert.match(errorOf(again), /not in stock/);
    await assert.rejects(requestJobCardClosure(await dataEntry(), wo.id, ""), /pending required materials/i);

    assert.deepEqual((await getShortagePrefill(wo.id)).map((r) => [r.description, r.stockUnit, r.purchaseQty, r.shortage, r.available]), [[hose, "PCS", 3, 3, 0]]);
    const { partsRequestId: id } = await requestShortage(wo.id);
    await assert.rejects(requestShortage(wo.id), /already has an active Materials Request/, "no second request");
    assert.equal(await requestsOf(wo.id), 1);

    await assert.rejects(receiveTotal(id, 3), /waiting for the Manager's approval/);
    await approve(id);
    assert.deepEqual(await moves(hose), [["RECEIVED", 1], ["ISSUED", 1]], "approval adds no stock");
    assert.match(errorOf(await processJobCardMaterialsAction(wo.id)), /not in stock/);

    await receiveTotal(id, 2);
    await assert.rejects(receiveTotal(id, 2), "the same delivery twice");
    await assert.rejects(receiveTotal(id, 4), "more than requested");
    assert.deepEqual(await line(wo.id), [[4, 1, 2, 1]]);
    assert.equal((await prisma.parts_requests.findUniqueOrThrow({ where: { id } })).status, "Partially Issued");
    await processJobCardMaterials(await dataEntry(), wo.id);
    await assert.rejects(requestJobCardClosure(await dataEntry(), wo.id, ""), "1 PCS still outstanding");
    await assert.rejects(requestShortage(wo.id), /already has an active Materials Request/, "the rest is on the open request");

    const last = await Promise.allSettled([receiveTotal(id, 3), receiveTotal(id, 3)]);
    assert.equal(last.filter((r) => r.status === "fulfilled").length, 1, "one receipt from two clicks");
    await processJobCardMaterials(await dataEntry(), wo.id);

    const history = await movements(hose);
    assert.deepEqual(history.map((m) => [m.movement_type, Number(m.quantity), m.parts_request_id]), [
      ["RECEIVED", 1, null], ["ISSUED", 1, null], ["RECEIVED", 2, id], ["ISSUED", 2, null], ["RECEIVED", 1, id], ["ISSUED", 1, null],
    ]);
    assert.deepEqual(history.filter((m) => m.movement_type === "ISSUED").map((m) => [Number(m.unit_cost), Number(m.total_cost), m.related_work_order_id]), [[5, 5, wo.id], [5, 10, wo.id], [5, 5, wo.id]]);
    assert.ok(history.filter((m) => m.parts_request_id).every((m) => m.unit_cost === null), "no price was given for the delivery: unknown, never 0");
    assert.equal(await balance(hose, "PCS"), 0);
    assert.deepEqual(await line(wo.id), [[4, 4, 0, 0]]);
    assert.equal((await prisma.parts_requests.findUniqueOrThrow({ where: { id } })).status, "Issued");
    assert.equal(await prisma.approvals.count({ where: { parts_request_id: id, status: "Approved" } }), 1);

    await requestJobCardClosure(await dataEntry(), wo.id, "");
    await manager();
    const review = await getClosureReviewDetailAction(wo.id);
    assert.deepEqual(review!.materials.map((m) => [m.requiredQty, m.issuedQty, m.status, m.totalCost]), [[4, 4, "Fully Issued", 20]]);
    await approveJobCardClosure(await manager(), wo.id, undefined, { expectedTimeFingerprint: review!.timeFingerprint });
    assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).status, "Closed");
    assert.match(errorOf(await processJobCardMaterialsAction(wo.id)), /closed/);
  });

  it("enough stock: a double click issues once and no request is offered", async () => {
    const belt = mat("Belt");
    await stock(belt, 10, "PCS", 2);
    const wo = await cardNeeding(belt, 4);
    assert.deepEqual(await getShortagePrefill(wo.id), []);
    const de = await dataEntry();
    await Promise.allSettled([processJobCardMaterials(de, wo.id), processJobCardMaterials(de, wo.id)]);
    assert.deepEqual(await moves(belt), [["RECEIVED", 10], ["ISSUED", 4]]);
    assert.equal(await requestsOf(wo.id), 0);
  });

  it("no stock: nothing is issued or received; the request can come first and the stock is issued after the delivery", async () => {
    const seal = mat("Seal");
    await stock(seal, 1, "PCS", 3);
    const other = await cardNeeding(seal, 1);
    await processJobCardMaterials(await dataEntry(), other.id);
    const wo = await cardNeeding(seal, 4);
    assert.match(errorOf(await processJobCardMaterialsAction(wo.id)), /not in stock/);
    assert.deepEqual(await moves(seal), [["RECEIVED", 1], ["ISSUED", 1]]);
    const { partsRequestId: id } = await requestShortage(wo.id);
    await approve(id);
    await receiveTotal(id, 4);
    await processJobCardMaterials(await dataEntry(), wo.id);
    assert.deepEqual(await moves(seal), [["RECEIVED", 1], ["ISSUED", 1], ["RECEIVED", 4], ["ISSUED", 4]]);
  });

  it("the open request covers the shortage while the stock on hand is still issued", async () => {
    const pad = mat("Pad");
    await stock(pad, 1, "PCS", 3);
    const wo = await cardNeeding(pad, 4);
    const { partsRequestId: id } = await requestShortage(wo.id);
    const data = await getJobCardMaterialsModalDataAction(wo.id);
    assert.match(data!.openRequest!.next, /approv/i);
    await processJobCardMaterials(await dataEntry(), wo.id);
    assert.deepEqual(await moves(pad), [["RECEIVED", 1], ["ISSUED", 1]]);
    assert.equal((await prisma.parts_requests.findUniqueOrThrow({ where: { id } })).status, "Requested", "issuing never completes an unapproved request");
    await approve(id);
    assert.deepEqual((await prisma.parts_request_items.findMany({ where: { parts_request_id: id } })).map((i) => [Number(i.quantity_requested), Number(i.issued_quantity)]), [[3, 0]]);
  });

  it("stock changed after the screen opened: only what is left is issued", async () => {
    const bolt = mat("Bolt");
    await stock(bolt, 4, "PCS", 1);
    const wo = await cardNeeding(bolt, 4);
    const other = await cardNeeding(bolt, 3);
    assert.deepEqual(await line(wo.id), [[4, 0, 4, 0]]);
    await processJobCardMaterials(await dataEntry(), other.id);
    await processJobCardMaterials(await dataEntry(), wo.id);
    assert.deepEqual(await line(wo.id), [[4, 1, 0, 3]]);
    assert.equal(await balance(bolt, "PCS"), 0, "stock never goes below zero");
    // Two Job Cards want the last piece at the same moment.
    await stock(bolt, 1, "PCS", 1);
    const third = await cardNeeding(bolt, 1);
    const de = await dataEntry();
    await Promise.allSettled([processJobCardMaterials(de, wo.id), processJobCardMaterials(de, third.id)]);
    assert.equal(await balance(bolt, "PCS"), 0);
  });

  it("a returned shortage request: corrected on the same request for the shortage only, approved again", async () => {
    const pipe = mat("Pipe");
    await stock(pipe, 1, "PCS", 2);
    const wo = await cardNeeding(pipe, 4);
    const { partsRequestId: id } = await requestShortage(wo.id);
    await returnRequestForCorrection(await manager(), { partsRequestId: id, reason: "Six pieces are needed." });
    await assert.rejects(processJobCardMaterials(await dataEntry(), wo.id), /returned for correction/);
    await assert.rejects(receiveTotal(id, 3), /returned for correction/);
    await assert.rejects(requestShortage(wo.id), "no second request while one is returned");
    assert.deepEqual(await save(wo.id, pick(pipe, "PCS", 6)), { redirected: true });
    assert.deepEqual((await prisma.parts_request_items.findMany({ where: { parts_request_id: id } })).map((i) => [i.description, Number(i.quantity_requested), i.unit]), [[pipe, 5, "PCS"]], "6 needed, 1 in stock");
    await approve(id);
    await receiveTotal(id, 5);
    await processJobCardMaterials(await dataEntry(), wo.id);
    assert.deepEqual(await line(wo.id), [[6, 6, 0, 0]]);
    assert.equal(await requestsOf(wo.id), 1);
  });

  it("Inventory Control's own forms: no over-issue and no uncounted receipt for a Job Card", async () => {
    const gear = mat("Gear");
    await stock(gear, 5, "PCS", 2);
    const wo = await cardNeeding(gear, 2);
    await dataEntry();
    assert.match(errorOf(await issueOfflineMaterialAction(null, stockForm(gear, 3, wo.id))), /needs only 2 PCS more/);
    assert.match(errorOf(await receiveOfflineMaterialAction(null, stockForm(gear, 3, wo.id))), /Materials Request/);
    assert.deepEqual(await moves(gear), [["RECEIVED", 5]]);
    const both = await Promise.all([1, 2].map(() => issueOfflineMaterialAction(null, stockForm(gear, 2, wo.id))));
    assert.equal(both.filter((r) => r?.ok).length, 1, "issued once from two clicks");
    assert.match(errorOf(await issueOfflineMaterialAction(null, stockForm(gear, 1, wo.id))), /already fully issued/);
    // Stock received or used without a Job Card is unchanged.
    assert.equal((await receiveOfflineMaterialAction(null, stockForm(gear, 3)))?.ok, true);
    assert.equal((await issueOfflineMaterialAction(null, stockForm(gear, 1)))?.ok, true);
    assert.deepEqual(await moves(gear), [["RECEIVED", 5], ["ISSUED", 2], ["RECEIVED", 3], ["ISSUED", 1]]);
  });

  it("nobody can pass a later request off as a New Job Card request", async () => {
    const wo = await cardNeeding(await (async () => { const n = mat("Lamp"); await stock(n, 1, "PCS"); return n; })(), 2);
    await assert.rejects(createPartsRequest(await dataEntry(), { workOrderId: wo.id, remarks: ` ${NEW_JOB_CARD_REQUEST_REMARKS} `, items: [{ part_id: null, description: "x", quantity_requested: 1 }] } as Parameters<typeof createPartsRequest>[1]));
    assert.equal(await requestsOf(wo.id), 0);
  });
});
