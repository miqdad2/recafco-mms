// One rule for materials added with a New Job Card or later: stock on hand is
// issued, only the shortage is requested, the Manager approves it once, then it
// is received. Older full-quantity requests are checked by the Manager first.
// Real actions and services, REAL, DISPOSABLE PostgreSQL database only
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
const { receiveOfflineMaterialAction } = await import("@/app/actions/offline-inventory");
const { getJobCardMaterialsModalDataAction } = await import("@/app/actions/daily-activity-materials");
const { getShortagePrefill } = await import("@/lib/backend/parts-requests/shortage-prefill");
const { returnRequestForCorrection } = await import("@/lib/backend/parts-requests/correction");
const { approvePartsRequest, createPartsRequest, issueMaterials } = await import("@/lib/backend/parts-requests/service");
const { processJobCardMaterials } = await import("@/lib/backend/work-orders/material-processing");
const { NEW_JOB_CARD_REQUEST_REMARKS } = await import("@/lib/parts-requests/approval-rule");

const { createJobCardFromForm } = await import("@/lib/backend/work-orders/job-card-creation");
const { reviewRequestQuantitiesAction, storeIssueModalAction } = await import("@/app/actions/phase4");
const { createGeneralInventoryRequest, receiveGeneralInventoryRequest } = await import("@/lib/backend/general-inventory-requests/service");
type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `RULE-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
const generalIds: string[] = [];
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

describe("Shortage and approval, one rule for every Job Card request (disposable DB)", () => {
  before(async () => void (await dataEntry()));

  after(async () => {
    const requests = (await prisma.parts_requests.findMany({ where: { work_order_id: { in: workOrderIds } }, select: { id: true } })).map((r) => r.id);
    const entities = [...workOrderIds, ...requests];
    await prisma.offline_inventory_movements.deleteMany({ where: { OR: [{ manual_material_name: { startsWith: RUN } }, { related_work_order_id: { in: workOrderIds } }] } });
    await prisma.general_inventory_requests.deleteMany({ where: { id: { in: generalIds } } });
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

  async function newCard(needs: Array<[string, number]>) {
    const de = await dataEntry();
    const asset = await prisma.assets.findFirstOrThrow({ where: { deleted_at: null }, select: { id: true } });
    const f = form({ intent: "submit_for_approval", asset_id: asset.id, ordered_by: RUN, date_of_order: "2026-12-29", maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", operator_complaint: RUN, req_parts_inventory_first: "1" });
    needs.forEach(([name, qty], i) => {
      for (const [k, v] of Object.entries({ entry_type: "inventory", description: name, material_key: keyOf(name, "PCS"), quantity: String(qty), entered_unit: "PCS", uom: "PCS" })) f.set(`req_part_${k}_${i}`, v);
    });
    const jc = await createJobCardFromForm(de, f, { submissionId: randomUUID(), correlationId: randomUUID(), route: "test" });
    assert.ok(jc.ok, JSON.stringify(jc));
    workOrderIds.push(jc.jobCard.id);
    assert.equal(jc.warnings.materialsRequestFailed, false);
    assert.equal(jc.jobCard.missingMaterialsNotRequested, false);
    return { id: jc.jobCard.id, summary: jc.jobCard, requests: await prisma.parts_requests.findMany({ where: { work_order_id: jc.jobCard.id }, include: { parts_request_items: true } }) };
  }
  const items = async (id: string) => (await prisma.parts_request_items.findMany({ where: { parts_request_id: id }, orderBy: { description: "asc" } })).map((i) => [i.description, Number(i.quantity_requested), Number(i.issued_quantity)]);
  const req = (id: string) => prisma.parts_requests.findUniqueOrThrow({ where: { id } });
  /** The receiving screen: total received, and the version it was opened with. */
  async function receive(id: string, total: number, seen?: string, another = false) {
    const item = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: id } });
    const v = seen ?? (await version(id));
    await dataEntry();
    return storeIssueModalAction(null, form({ parts_request_id: id, expected_version: v, [`issued_${item.id}`]: String(total), ...(another ? { another_delivery: "1" } : {}) }));
  }
  /** The Manager's form: still to receive for the only item. */
  async function review(id: string, outstanding: number, note = "", seen?: string) {
    const item = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: id } });
    const v = seen ?? (await version(id));
    await manager();
    return reviewRequestQuantitiesAction(null, form({ parts_request_id: id, expected_version: v, [`outstanding_${item.id}`]: String(outstanding), comments: note }));
  }
  const process = async (id: string) => processJobCardMaterials(await dataEntry(), id);
  /** A request as New Job Cards made it before this rule: the full quantity. */
  async function oldRequest(name: string, qty: number, state: { status?: string; received?: number; approved?: boolean } = {}) {
    const wo = await jobCard("Approved");
    await prisma.workOrderRequiredPart.create({ data: { work_order_id: wo.id, entry_type: "inventory", description: name, inventory_material_key: keyOf(name, "PCS"), quantity_required: qty, unit_of_measure: "PCS" } });
    const by = (await dataEntry()).userId;
    const mgr = (await manager()).userId;
    const r = await prisma.parts_requests.create({ data: { work_order_id: wo.id, requested_by: by, created_by: by, status: state.status ?? "Requested", approved_by: state.approved ? mgr : null, remarks: NEW_JOB_CARD_REQUEST_REMARKS, parts_request_items: { create: [{ description: name, quantity_requested: qty, issued_quantity: state.received ?? 0, unit: "PCS" }] } } });
    if (state.received) await prisma.offline_inventory_movements.create({ data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: name, quantity: state.received, unit: "PCS", related_work_order_id: wo.id, parts_request_id: r.id, created_by: by } });
    return { wo: wo.id, id: r.id, number: (await req(r.id)).parts_request_number };
  }

  it("New Job Card, 4 needed and 1 in stock: request 3, issue 1, approve once, receive 2 + 1, issue 3; nothing left over", async () => {
    const m = mat("Four"); await stock(m, 1, "PCS", 5);
    const c = await newCard([[m, 4]]);
    assert.equal(c.requests.length, 1);
    const id = c.requests[0].id;
    assert.deepEqual([c.requests[0].status, await items(id)], ["Requested", [[m, 3, 0]]]);
    assert.match(errorOf(await receive(id, 3)), /waiting for the Manager's approval/);
    await process(c.id);
    assert.deepEqual(await moves(m), [["RECEIVED", 1], ["ISSUED", 1]], "stock on hand is issued without approval");
    assert.match(errorOf(await receive(id, 3)), /waiting for the Manager's approval/);
    assert.deepEqual(await review(id, 3), { ok: true });
    assert.equal((await req(id)).status, "Approved");
    assert.equal((await receive(id, 2))?.ok, true);
    assert.equal((await receive(id, 3))?.ok, true, "the rest of the approved quantity needs no second approval");
    assert.match(errorOf(await receive(id, 4)), /more than/);
    await process(c.id);
    assert.deepEqual([(await req(id)).status, await balance(m, "PCS"), (await line(c.id))[0]], ["Issued", 0, [4, 4, 0, 0]]);
    assert.equal(await prisma.approvals.count({ where: { parts_request_id: id, status: "Approved" } }), 1);
  });

  it("everything in stock: no request, and the saved message does not report a missing one; two materials: only the short one is requested", async () => {
    const [a, b] = [mat("Shelf"), mat("Short")];
    await stock(a, 4, "PCS"); await stock(b, 1, "PCS");
    const all = await newCard([[a, 4]]);
    assert.deepEqual([all.requests.length, all.summary.requiredMaterialsCount], [0, 1]);
    await process(all.id);
    assert.deepEqual((await line(all.id))[0], [4, 4, 0, 0]);
    await stock(a, 4, "PCS");
    const mixed = await newCard([[a, 2], [b, 3]]);
    assert.deepEqual(await items(mixed.requests[0].id), [[b, 2, 0]]);
  });

  it("two Job Cards need the same stock: it is issued once; the other requests its own shortage and gets it", async () => {
    const m = mat("Shared"); await stock(m, 4, "PCS");
    const [a, b] = [await newCard([[m, 4]]), await newCard([[m, 4]])];
    assert.deepEqual([a.requests.length, b.requests.length], [0, 0]);
    const de = await dataEntry();
    const done = await Promise.allSettled([processJobCardMaterials(de, a.id), processJobCardMaterials(de, b.id)]);
    assert.equal(done.filter((d) => d.status === "fulfilled").length, 1);
    assert.equal(await balance(m, "PCS"), 0, "never below zero");
    const loser = done[0].status === "rejected" ? a.id : b.id;
    const { partsRequestId: id } = await requestShortage(loser);
    assert.deepEqual(await items(id), [[m, 4, 0]]);
    assert.match(errorOf(await receive(id, 4)), /waiting for the Manager's approval/);
    await review(id, 4);
    assert.equal((await receive(id, 4))?.ok, true);
    await process(loser);
    assert.deepEqual([await balance(m, "PCS"), (await line(loser))[0]], [0, [4, 4, 0, 0]]);
  });

  it("two Job Cards share 1 in stock, both ask for 3: whoever is left short needs a new approved request for the last one", async () => {
    const m = mat("One"); await stock(m, 1, "PCS");
    const [a, b] = [await newCard([[m, 4]]), await newCard([[m, 4]])];
    for (const c of [a, b]) { assert.deepEqual(await items(c.requests[0].id), [[m, 3, 0]]); await review(c.requests[0].id, 3); }
    await process(a.id);
    assert.equal((await receive(b.requests[0].id, 3))?.ok, true);
    await process(b.id);
    assert.deepEqual((await line(b.id))[0], [4, 3, 0, 1]);
    const { partsRequestId: id } = await requestShortage(b.id);
    assert.deepEqual(await items(id), [[m, 1, 0]]);
    assert.match(errorOf(await receive(id, 1)), /waiting for the Manager's approval/);
    // The first card's delivery still belongs to its own approved request.
    assert.equal((await receive(a.requests[0].id, 3))?.ok, true);
    await process(a.id);
    assert.deepEqual((await line(a.id))[0], [4, 4, 0, 0]);
  });

  it("an older request for the full quantity: unchanged until the Manager checks it; same number, history kept, no stock moved", async () => {
    const m = mat("Older"); await stock(m, 1, "PCS");
    const { id, number } = await oldRequest(m, 4);
    assert.match(errorOf(await receive(id, 3)), /waiting for the Manager's approval/);
    await assert.rejects(approvePartsRequest(await manager(), { partsRequestId: id, expectedVersion: await version(id) }), /asks for 4 PCS .* but 3 PCS are missing/);
    assert.deepEqual([await items(id), (await req(id)).status], [[[m, 4, 0]], "Requested"], "never rewritten automatically");
    assert.match(errorOf(await review(id, 3)), /why the quantity changes/);
    assert.match(errorOf(await review(id, 0, "None needed")), /At least one material/);
    assert.match(errorOf(await review(id, 9, "More for stock")), /needs only 4 PCS more/);
    assert.match(errorOf(await review(id, -1, "Negative")), /Enter the quantity/);
    const seen = await version(id);
    assert.deepEqual(await review(id, 3, "One is already in stock."), { ok: true });
    const now = await req(id);
    assert.deepEqual([now.status, now.parts_request_number, await items(id)], ["Approved", number, [[m, 3, 0]]]);
    const [log] = await prisma.audit_logs.findMany({ where: { entity_id: id, action: "parts_request.quantity_reviewed" } });
    const meta = log.metadata as { reason: string; before: Array<{ quantity: number }>; after: Array<{ quantity: number }> };
    assert.deepEqual([meta.reason, meta.before[0].quantity, meta.after[0].quantity], ["One is already in stock.", 4, 3]);
    assert.deepEqual(await moves(m), [["RECEIVED", 1]]);
    assert.match(errorOf(await review(id, 2, "Old screen again", seen)), /was (changed|corrected)/);
  });

  it("an older request partly received without approval: the rest waits, the Manager corrects it, the receipt is untouched", async () => {
    const m = mat("Partial"); await stock(m, 1, "PCS");
    const { wo, id, number } = await oldRequest(m, 4, { status: "Partially Issued", received: 2 });
    assert.match(errorOf(await receive(id, 4)), /waiting for the Manager's approval/);
    const ledger = await moves(m);
    assert.deepEqual(await review(id, 1, "Three are here already."), { ok: true });
    const now = await req(id);
    assert.deepEqual([now.status, now.parts_request_number, Boolean(now.approved_by), await items(id)], ["Partially Issued", number, true, [[m, 3, 2]]]);
    assert.deepEqual(await moves(m), ledger);
    assert.equal((await receive(id, 3))?.ok, true);
    await process(wo);
    assert.deepEqual([(await req(id)).status, await balance(m, "PCS"), (await line(wo))[0]], ["Issued", 0, [4, 4, 0, 0]]);
  });

  it("an approved request partly received: no second approval; the Manager may still correct what is to come", async () => {
    const m = mat("Covered"); await stock(m, 1, "PCS");
    const { id } = await oldRequest(m, 4, { status: "Partially Issued", received: 1, approved: true });
    assert.equal((await receive(id, 2))?.ok, true);
    assert.deepEqual(await review(id, 1, "One was in stock."), { ok: true });
    assert.deepEqual(await items(id), [[m, 3, 2]]);
    assert.match(errorOf(await review(id, 1)), /same as before/);
    assert.equal(await prisma.approvals.count({ where: { parts_request_id: id } }), 0, "a quantity correction is not another approval");
  });

  it("an old receiving screen, one without a version, and a double click: nothing is recorded twice", async () => {
    const m = mat("Stale"); await stock(m, 1, "PCS");
    const { id } = await oldRequest(m, 4, { status: "Approved", approved: true });
    const opened = await version(id);
    await review(id, 3, "One is in stock.");
    assert.match(errorOf(await receive(id, 3, opened)), /changed after you opened it\. Nothing was received/);
    const item = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: id } });
    await dataEntry();
    assert.match(errorOf(await storeIssueModalAction(null, form({ parts_request_id: id, [`issued_${item.id}`]: "3" }))), /changed after you opened it/);
    const seen = await version(id);
    const both = await Promise.all([receive(id, 3, seen), receive(id, 3, seen)]);
    assert.equal(both.filter((r) => r?.ok).length, 1);
    assert.deepEqual(await moves(m), [["RECEIVED", 1], ["RECEIVED", 3]]);
  });

  it("the Manager's correction and a receipt at the same moment: one wins, never both", async () => {
    for (let n = 0; n < 4; n++) {
      const m = mat(`Race ${n}`); await stock(m, 1, "PCS");
      const { id } = await oldRequest(m, 4, { status: "Approved", approved: true });
      const seen = await version(id);
      const item = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: id } });
      const [mgr, de] = [await manager(), await dataEntry()];
      const done = await Promise.allSettled([
        approvePartsRequest(mgr, { partsRequestId: id, expectedVersion: seen, comments: "One is in stock.", quantities: [{ itemId: item.id, outstanding: 3 }] }),
        issueMaterials(de, { partsRequestId: id, expectedVersion: seen, items: [{ itemId: item.id, quantity: 4 }] }),
      ]);
      assert.equal(done.filter((d) => d.status === "fulfilled").length, 1);
      const [[, asked, received]] = await items(id);
      assert.deepEqual([asked, received], done[0].status === "fulfilled" ? [3, 0] : [4, 4]);
    }
  });

  it("Inventory Control and general requests do not go around the approval; approved or unrelated material is received as before", async () => {
    const [m, other] = [mat("Around"), mat("Unrelated")];
    await stock(m, 1, "PCS"); await stock(other, 1, "PCS");
    const c = await newCard([[m, 4]]);
    const id = c.requests[0].id;
    const general = await createGeneralInventoryRequest(await dataEntry(), { purpose: RUN, items: [{ materialName: m, quantity: 3, purchaseUnit: "PCS", unit: "PCS", inventoryMaterialKey: keyOf(m, "PCS") }] } as Parameters<typeof createGeneralInventoryRequest>[1]);
    generalIds.push(general.id);
    const row = await prisma.general_inventory_request_items.findFirstOrThrow({ where: { request_id: general.id } });
    const receiveGeneral = async (ctx: Ctx) => receiveGeneralInventoryRequest(ctx, { requestId: general.id, items: [{ itemId: row.id, receivedQuantity: 3 }] } as Parameters<typeof receiveGeneralInventoryRequest>[1]);

    await dataEntry();
    assert.match(errorOf(await receiveOfflineMaterialAction(null, stockForm(m, 3))), /is short of .* not approved yet/);
    assert.match(errorOf(await receiveOfflineMaterialAction(null, stockForm(m.toUpperCase(), 3))), /not approved yet/, "the same name in other letters");
    await assert.rejects(receiveGeneral(await dataEntry()), /not approved yet/);
    assert.equal((await prisma.general_inventory_requests.findUniqueOrThrow({ where: { id: general.id } })).status, "Pending");
    assert.deepEqual(await moves(m), [["RECEIVED", 1]]);
    assert.equal((await receiveOfflineMaterialAction(null, stockForm(other, 3)))?.ok, true);

    await review(id, 3);
    await receiveGeneral(await dataEntry());
    assert.deepEqual(await moves(m), [["RECEIVED", 1], ["RECEIVED", 3]]);

    // No request at all yet: the same, and the Manager may record it.
    const n = mat("Unasked"); await stock(n, 1, "PCS");
    await cardNeeding(n, 4);
    await dataEntry();
    assert.match(errorOf(await receiveOfflineMaterialAction(null, stockForm(n, 3))), /has no approved request/);
    await manager();
    assert.equal((await receiveOfflineMaterialAction(null, stockForm(n, 3)))?.ok, true);
  });

  it("a general-stock delivery while a Job Card waits for approval: Data Entry is told what to do, the Manager records it once, the shortage is worked out again", async () => {
    const m = mat("General"); await stock(m, 1, "PCS");
    const c = await newCard([[m, 4]]);
    const id = c.requests[0].id;
    const general = await createGeneralInventoryRequest(await dataEntry(), { purpose: RUN, items: [{ materialName: m, quantity: 10, purchaseUnit: "PCS", unit: "PCS", inventoryMaterialKey: keyOf(m, "PCS") }] } as Parameters<typeof createGeneralInventoryRequest>[1]);
    generalIds.push(general.id);
    const row = await prisma.general_inventory_request_items.findFirstOrThrow({ where: { request_id: general.id } });
    const receiveGeneral = (ctx: Ctx) => receiveGeneralInventoryRequest(ctx, { requestId: general.id, items: [{ itemId: row.id, receivedQuantity: 10 }] } as Parameters<typeof receiveGeneralInventoryRequest>[1]);
    await assert.rejects(receiveGeneral(await dataEntry()), /Nothing was received.* If it is for general stock, ask the Maintenance Manager to record it/);
    assert.deepEqual([await moves(m), (await line(c.id))[0]], [[["RECEIVED", 1]], [4, 0, 1, 3]]);

    const mgr = await manager();
    const twice = await Promise.allSettled([receiveGeneral(mgr), receiveGeneral(mgr)]);
    assert.equal(twice.filter((r) => r.status === "fulfilled").length, 1);
    await assert.rejects(receiveGeneral(mgr), /already been received/);
    assert.deepEqual([await moves(m), (await line(c.id))[0]], [[["RECEIVED", 1], ["RECEIVED", 10]], [4, 0, 11, 0]], "one receipt, nothing missing any more");
    assert.deepEqual([await items(id), (await req(id)).status], [[[m, 3, 0]], "Requested"], "the request is not rewritten");

    // Neither an approval nor a receipt can count the same goods again by mistake.
    await assert.rejects(approvePartsRequest(await manager(), { partsRequestId: id, expectedVersion: await version(id) }), /nothing is missing: it is in stock/);
    assert.match(errorOf(await review(id, 3)), /why another delivery is needed/);
    assert.match(errorOf(await receive(id, 3)), /waiting for the Manager's approval/);

    await process(c.id);
    assert.deepEqual([(await req(id)).status, await balance(m, "PCS"), (await line(c.id))[0], await moves(m)], ["Issued", 7, [4, 4, 7, 0], [["RECEIVED", 1], ["RECEIVED", 10], ["ISSUED", 4]]]);
    assert.match(errorOf(await receive(id, 3)), /not ready to receive/);
  });

  it("an approved request whose goods reached stock another way: receiving asks to confirm another delivery", async () => {
    const m = mat("Twice"); await stock(m, 1, "PCS");
    const { id } = { id: (await newCard([[m, 4]])).requests[0].id };
    await review(id, 3);
    await stock(m, 3, "PCS");
    assert.match(errorOf(await receive(id, 3)), /already in stock for this Job Card \(4 PCS\).*Nothing was received/);
    assert.equal((await receive(id, 3, undefined, true))?.ok, true, "a real second delivery is still possible");
    assert.equal(await balance(m, "PCS"), 7);
  });

  it("a returned request whose material was in stock all along: approved without a reason, never received by mistake, issued once", async () => {
    const m = mat("Returned"); await stock(m, 1, "PCS");
    const c = await newCard([[m, 4]]);
    const id = c.requests[0].id;
    await returnRequestForCorrection(await manager(), { partsRequestId: id, reason: "It is all in stock." });
    await stock(m, 10, "PCS");
    assert.deepEqual(await review(id, 3), { ok: true });
    assert.deepEqual([(await req(id)).status, await items(id)], ["Approved", [[m, 3, 0]]]);
    assert.match(errorOf(await receive(id, 3)), /already in stock for this Job Card.*Nothing was received/);
    await process(c.id);
    assert.deepEqual([(await req(id)).status, await balance(m, "PCS"), await moves(m)], ["Issued", 7, [["RECEIVED", 1], ["RECEIVED", 10], ["ISSUED", 4]]]);
  });

  it("Data Entry cannot approve or correct a quantity, also not by a direct call", async () => {
    const m = mat("Rights"); await stock(m, 1, "PCS");
    const { id } = await oldRequest(m, 4);
    const item = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: id } });
    const v = await version(id);
    await dataEntry();
    await assert.rejects(reviewRequestQuantitiesAction(null, form({ parts_request_id: id, expected_version: v, [`outstanding_${item.id}`]: "3", comments: "Direct call" })));
    await assert.rejects(approvePartsRequest(await dataEntry(), { partsRequestId: id, expectedVersion: v, comments: "Direct call", quantities: [{ itemId: item.id, outstanding: 3 }] }));
    await assert.rejects(issueMaterials(await dataEntry(), { partsRequestId: id, items: [{ itemId: item.id, quantity: 1 }] }), /waiting for the Manager's approval/);
    assert.deepEqual([(await req(id)).status, await items(id), await moves(m)], ["Requested", [[m, 4, 0]], [["RECEIVED", 1]]]);
  });
});
