// Edit Materials on an open Job Card with a Materials Request — the real actions and services against a
// REAL, DISPOSABLE PostgreSQL database, as the standard Data Entry and Manager
// roles. Refuses to run unless DATABASE_URL names a database ending in "_test".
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
const { NEW_JOB_CARD_REQUEST_REMARKS, CHANGED_JOB_CARD_REQUEST_REMARKS } = await import("@/lib/parts-requests/approval-rule");
const { returnRequestForCorrection } = await import("@/lib/backend/parts-requests/correction");
const { getActiveRequestFacts, getMaterialsLock } = await import("@/lib/backend/parts-requests/correction-state");
const { approvePartsRequest, issueMaterials } = await import("@/lib/backend/parts-requests/service");
const { getMaterialFulfillmentForWorkOrder } = await import("@/lib/work-orders/material-fulfillment");
const { processJobCardMaterials } = await import("@/lib/backend/work-orders/material-processing");
const { approveJobCardAndMaterials, requestJobCardClosure, returnJobCardClosure } = await import("@/lib/backend/work-orders/service");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `EDM-${Date.now()}`;
const sessionIds: string[] = [];
const workOrderIds: string[] = [];
const tokens = new Map<string, string>();

async function as(slug: "maintenance_data_entry" | "maintenance_manager" | "super_admin" | "store_keeper"): Promise<Ctx> {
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
/** A Job Card with its Inventory lines, and the request that was made for them. */
type Kind = "new-job-card" | "later";
async function withRequest(lines: Array<[string, string, number]>, kind: Kind, status = "Requested", ask?: Array<[string, string, number]>, jobCardStatus = "Approved") {
  const wo = await bareCard(jobCardStatus);
  const by = (await dataEntry()).userId;
  for (const [name, unit, qty] of lines) await addLine(wo.id, name, unit, qty);
  const mgr = (await manager()).userId;
  const created = await prisma.parts_requests.create({
    data: {
      work_order_id: wo.id, requested_by: by, created_by: by, status, remarks: kind === "new-job-card" ? NEW_JOB_CARD_REQUEST_REMARKS : null, approved_by: status === "Requested" ? null : mgr,
      parts_request_items: { create: (ask ?? lines).map(([name, unit, qty]) => ({ description: name, quantity_requested: qty, unit, inventory_material_key: keyOf(name, unit) })) },
    },
  });
  return { wo, id: created.id, number: (await prisma.parts_requests.findUniqueOrThrow({ where: { id: created.id } })).parts_request_number! };
}
async function addLine(workOrderId: string, name: string, unit: string, qty: number) {
  await prisma.workOrderRequiredPart.create({ data: { work_order_id: workOrderId, entry_type: "inventory", description: name, inventory_material_key: keyOf(name, unit), quantity_required: qty, unit_of_measure: unit } });
}
/** No workers, like JOB/0020. */
async function bareCard(status = "Approved") {
  const wo = await prisma.work_orders.create({ data: { ordered_by: RUN, created_by: (await dataEntry()).userId, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", status, date_of_order: new Date("2026-12-20T00:00:00Z"), job_card_start_date: new Date("2026-12-20T00:00:00Z") } });
  workOrderIds.push(wo.id);
  return wo;
}
/** The Materials tab as it posts the whole list; a changed quantity, a removed line or a new one. */
async function edit(workOrderId: string, change: { qty?: Record<string, number>; remove?: string[]; add?: Array<[string, string, number]>; fields?: Fields }) {
  const rows = await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: workOrderId, entry_type: "inventory" }, orderBy: [{ created_at: "asc" }, { id: "asc" }] });
  const f: Fields = { inv_req_present: "1", ...change.fields };
  let i = 0;
  for (const r of rows.filter((x) => !change.remove?.includes(x.description))) {
    Object.assign(f, { [`inv_req_id_${i}`]: r.id, [`inv_req_description_${i}`]: r.description, [`inv_req_unit_${i}`]: r.unit_of_measure, [`inv_req_qty_${i}`]: String(change.qty?.[r.description] ?? Number(r.quantity_required)) });
    i++;
  }
  for (const [name, unit, qty] of change.add ?? []) {
    Object.assign(f, { [`inv_req_key_${i}`]: keyOf(name, unit), [`inv_req_description_${i}`]: name, [`inv_req_unit_${i}`]: unit, [`inv_req_qty_${i}`]: String(qty) });
    i++;
  }
  return save(workOrderId, f);
}
const saved = { redirected: true };
/** In Inventory with nothing on the shelf: received and issued to another Job Card. */
async function known(name: string, unit: string) {
  await stock(name, 1, unit);
  const other = await bareCard();
  await prisma.offline_inventory_movements.create({ data: { movement_type: "ISSUED", movement_date: new Date(), manual_material_name: name, quantity: 1, unit, related_work_order_id: other.id, created_by: (await dataEntry()).userId } });
}
async function issue(workOrderId: string, name: string, unit: string, qty: number) {
  await prisma.offline_inventory_movements.create({ data: { movement_type: "ISSUED", movement_date: new Date(), manual_material_name: name, quantity: qty, unit, related_work_order_id: workOrderId, created_by: (await dataEntry()).userId } });
}
const row = (id: string) => prisma.parts_requests.findUniqueOrThrow({ where: { id } });
const receive = async (id: string, name: string, qty: number) => {
  const it = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: id, description: name } });
  return issueMaterials(await dataEntry(), { partsRequestId: id, items: [{ itemId: it.id, quantity: qty }] });
};
const need = async (workOrderId: string) => (await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: workOrderId, entry_type: "inventory" }, orderBy: [{ created_at: "asc" }, { id: "asc" }] })).map((l) => [l.description, Number(l.quantity_required), l.unit_of_measure]);
const changes = (id: string, action = "parts_request.changed_with_job_card") => prisma.audit_logs.findMany({ where: { entity_id: id, action }, orderBy: { created_at: "asc" } });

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
const errorOf = (r: unknown) => String((r as { error?: string }).error);
const item = async (requestId: string) => (await prisma.parts_request_items.findMany({ where: { parts_request_id: requestId }, orderBy: [{ created_at: "asc" }, { id: "asc" }] })).map((i) => [i.description, Number(i.quantity_requested), i.unit]);
const version = async (requestId: string) => (await prisma.parts_requests.findUniqueOrThrow({ where: { id: requestId } })).updated_at.toISOString();

describe("Edit Materials with an open Materials Request (disposable DB)", () => {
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

  for (const kind of ["new-job-card", "later"] as const) {
    it(`JOB/0020 + PR/0039, not approved (${kind}): quantity, replacement and other details in one save, on the same request`, async () => {
      const [wrong, right] = [mat(`Radiator wrong ${kind}`), mat(`Radiator right ${kind}`)];
      await known(wrong, "SET");
      await known(right, "SET");
      const { wo, id, number } = await withRequest([[wrong, "SET", 1]], kind);
      assert.equal((await getMaterialsLock(prisma, wo.id))?.lock, "none");
      const beforeStock = [await balance(wrong, "SET"), await balance(right, "SET")];

      assert.deepEqual(await edit(wo.id, { qty: { [wrong]: 2 } }), saved);
      assert.deepEqual([await need(wo.id), await item(id)], [[[wrong, 2, "SET"]], [[wrong, 2, "SET"]]]);
      const seen = await version(id);

      assert.deepEqual(await edit(wo.id, { remove: [wrong], add: [[right, "SET", 1]], fields: { operator_complaint: "Overheating" } }), saved);
      assert.deepEqual([await need(wo.id), await item(id)], [[[right, 1, "SET"]], [[right, 1, "SET"]]]);
      const now = await row(id);
      assert.deepEqual([now.status, now.parts_request_number, now.approved_by], ["Requested", number, null], "still waiting, same number");
      assert.equal(await prisma.parts_requests.count({ where: { work_order_id: wo.id } }), 1, "no second request");
      assert.deepEqual([await balance(wrong, "SET"), await balance(right, "SET")], beforeStock, "saving never moves stock");
      const history = await changes(id);
      assert.equal(history.length, 2);
      const last = history[1].metadata as { before: Array<{ description: string; quantity: number }>; after: Array<{ description: string; quantity: number }> };
      assert.deepEqual([last.before.map((b) => [b.description, b.quantity]), last.after.map((b) => [b.description, b.quantity])], [[[wrong, 2]], [[right, 1]]], "before and after are kept");
      assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).operator_complaint, "Overheating");

      // More was asked for: both kinds need the Manager now, and only the latest version.
      if (kind === "new-job-card") assert.equal(now.remarks, CHANGED_JOB_CARD_REQUEST_REMARKS);
      await assert.rejects(receive(id, right, 1), /waiting for the Manager's approval/);
      await assert.rejects(approvePartsRequest(await manager(), { partsRequestId: id, expectedVersion: seen }), /was changed\. Open it, check the latest materials/);
      await assert.rejects(approvePartsRequest(await manager(), { partsRequestId: id }), /was changed/);
      await assert.rejects(approvePartsRequest(await dataEntry(), { partsRequestId: id, expectedVersion: await version(id) }), "Data Entry cannot approve");
      assert.equal((await row(id)).status, "Requested");
      await approvePartsRequest(await manager(), { partsRequestId: id, expectedVersion: await version(id) });

      // Received and issued once; the card is ready.
      await receive(id, right, 1);
      const de = await dataEntry();
      await Promise.allSettled([processJobCardMaterials(de, wo.id), processJobCardMaterials(de, wo.id)]);
      assert.equal(await balance(right, "SET"), 0);
      assert.equal((await movements(right)).filter((m) => m.related_work_order_id === wo.id && m.movement_type === "ISSUED").length, 1);
      assert.equal((await row(id)).status, "Issued");
    });
  }

  it("a New Job Card request made smaller needs no new approval and is received as before; a receiving screen opened earlier cannot record too much or another material", async () => {
    const [oil, filter] = [mat("Oil"), mat("Filter")];
    await known(oil, "LITER");
    await known(filter, "PCS");
    const { wo, id } = await withRequest([[oil, "LITER", 5], [filter, "PCS", 2]], "new-job-card");
    const oldItems = await prisma.parts_request_items.findMany({ where: { parts_request_id: id } });
    assert.deepEqual(await edit(wo.id, { remove: [oil], qty: { [filter]: 1 } }), saved);
    assert.deepEqual(await item(id), [[filter, 1, "PCS"]]);
    assert.equal((await row(id)).remarks, NEW_JOB_CARD_REQUEST_REMARKS);
    const idOf = (name: string) => oldItems.find((i) => i.description === name)!.id;
    const de = await dataEntry();
    await assert.rejects(issueMaterials(de, { partsRequestId: id, items: [{ itemId: idOf(oil), quantity: 5 }] }), /not found/);
    await assert.rejects(issueMaterials(de, { partsRequestId: id, items: [{ itemId: idOf(filter), quantity: 2 }] }), /more than requested/i);
    await issueMaterials(de, { partsRequestId: id, items: [{ itemId: idOf(filter), quantity: 1 }] });
    assert.deepEqual([await balance(oil, "LITER"), await balance(filter, "PCS")], [0, 1]);
  });

  it("material in stock is added without asking for it; unchanged lines keep their request line, price and purchase unit", async () => {
    const [short, inStock] = [mat("Short"), mat("In stock")];
    await known(short, "LITER");
    await stock(inStock, 10, "PCS");
    const { wo, id } = await withRequest([[short, "LITER", 200]], "later");
    const it0 = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: id } });
    await prisma.parts_request_items.update({ where: { id: it0.id }, data: { purchase_unit: "DRUM", conversion_quantity: 200, entered_unit_price: 40, price_basis: "purchase_unit", unit_price: 0.2 } });
    const v = await version(id);
    assert.deepEqual(await edit(wo.id, { add: [[inStock, "PCS", 3]] }), saved);
    const kept = await prisma.parts_request_items.findMany({ where: { parts_request_id: id } });
    assert.deepEqual(kept.map((i) => [i.id, Number(i.quantity_requested), i.purchase_unit, Number(i.conversion_quantity), Number(i.entered_unit_price), Number(i.unit_price)]), [[it0.id, 200, "DRUM", 200, 40, 0.2]]);
    assert.equal(await version(id), v, "the request did not change, so an open approval stays valid");
    // Short by 2 now: asked for on the same request, only the missing part.
    assert.deepEqual(await edit(wo.id, { qty: { [inStock]: 12 } }), saved);
    assert.deepEqual((await item(id)).sort(), [[short, 200, "LITER"], [inStock, 2, "PCS"]].sort());
  });

  it("approved, nothing moved: locked for everyone until the Manager returns it; corrected and approved again on the same request", async () => {
    const [pump, seal] = [mat("Pump"), mat("Seal")];
    await known(pump, "SET");
    await known(seal, "PCS");
    const { wo, id, number } = await withRequest([[pump, "SET", 1]], "later", "Approved");
    const before = JSON.stringify([await item(id), await need(wo.id), await version(id)]);
    for (const change of [{ qty: { [pump]: 2 } }, { remove: [pump] }, { add: [[seal, "PCS", 1]] as Array<[string, string, number]> }]) {
      assert.match(errorOf(await edit(wo.id, change)), /is approved\. Ask your Manager to return it for correction\. Prices and notes can still be changed here\./);
    }
    assert.equal(JSON.stringify([await item(id), await need(wo.id), await version(id)]), before, "nothing changed silently");
    assert.deepEqual(await edit(wo.id, { fields: { manual_req_present: "1", manual_req_description_0: "Welding", manual_req_quantity_0: "1", manual_req_unit_0: "SERVICE" } }), saved, "outside service still added");
    assert.deepEqual(await item(id), [[pump, 1, "SET"]]);

    await assert.rejects(returnRequestForCorrection(await dataEntry(), { partsRequestId: id, reason: "Wrong quantity" }));
    await assert.rejects(returnRequestForCorrection(await as("store_keeper"), { partsRequestId: id, reason: "Wrong quantity" }), /permission/i);
    await returnRequestForCorrection(await manager(), { partsRequestId: id, reason: "Two pumps are needed." });
    assert.equal((await getMaterialsLock(prisma, wo.id))?.lock, "none");
    // It still equals the Job Card, but nobody corrected it: staff are told to, not that it is done.
    const facts = await getActiveRequestFacts(prisma, wo.id);
    assert.deepEqual([facts?.corrected, facts?.approvableAsIs], [false, true]);
    assert.deepEqual(await edit(wo.id, { fields: { operator_complaint: "Only a note" } }), saved);
    assert.equal((await getActiveRequestFacts(prisma, wo.id))?.corrected, false, "saving other details is not a correction");
    assert.deepEqual(await edit(wo.id, { qty: { [pump]: 2 }, add: [[seal, "PCS", 1]] }), saved);
    assert.deepEqual((await item(id)).sort(), [[pump, 2, "SET"], [seal, 1, "PCS"]].sort());
    assert.equal((await getActiveRequestFacts(prisma, wo.id))?.corrected, true);
    assert.equal((await changes(id, "parts_request.corrected")).length, 1);
    // Corrected a second time before the Manager looks.
    assert.deepEqual(await edit(wo.id, { remove: [seal] }), saved);
    await approvePartsRequest(await as("super_admin"), { partsRequestId: id, expectedVersion: await version(id) });
    const now = await row(id);
    assert.deepEqual([now.status, now.parts_request_number, await item(id)], ["Approved", number, [[pump, 2, "SET"]]]);
    assert.equal(await prisma.parts_requests.count({ where: { work_order_id: wo.id } }), 1);
  });

  it("removing the last requested item is refused with the reason; the request is never emptied, completed or stranded", async () => {
    const [a, b] = [mat("Last A"), mat("Last B")];
    await known(a, "PCS");
    await stock(b, 5, "PCS");
    for (const kind of ["new-job-card", "later"] as const) {
      const { wo, id } = await withRequest([[a, "PCS", 1]], kind);
      assert.match(errorOf(await edit(wo.id, { remove: [a] })), /nothing left to ask for\. An open request cannot be cancelled in the system yet/);
      assert.deepEqual([await need(wo.id), await item(id), (await row(id)).status], [[[a, 1, "PCS"]], [[a, 1, "PCS"]], "Requested"]);
      // Replaced by a material on the shelf: the request follows it and is completed by the real issue.
      assert.deepEqual(await edit(wo.id, { remove: [a], add: [[b, "PCS", 1]] }), saved);
      assert.deepEqual([await item(id), (await row(id)).status], [[[b, 1, "PCS"]], "Requested"]);
      await processJobCardMaterials(await dataEntry(), wo.id);
      assert.equal((await row(id)).status, "Issued");
    }
    assert.equal(await balance(b, "PCS"), 3);
    const { wo, id } = await withRequest([[a, "PCS", 1]], "later", "Approved");
    await returnRequestForCorrection(await manager(), { partsRequestId: id, reason: "Not needed at all." });
    assert.match(errorOf(await edit(wo.id, { remove: [a] })), /nothing left to ask for/, "the same after a return");
  });

  it("5 required, 3 issued: 5 to 4 leaves 1 remaining and the stock alone; 2 and removal are refused with the next step", async () => {
    const hose = mat("Hose");
    await stock(hose, 3, "PCS", 2);
    for (const kind of [null, "new-job-card", "later"] as const) {
      const open = kind ? await withRequest([[hose, "PCS", 5]], kind, "Requested", [[hose, "PCS", kind === "later" ? 2 : 5]]) : null;
      const wo = open?.wo ?? (await bareCard());
      if (!open) await addLine(wo.id, hose, "PCS", 5);
      if (await balance(hose, "PCS") < 3) await stock(hose, 3 - (await balance(hose, "PCS")), "PCS", 2);
      await issue(wo.id, hose, "PCS", 3);
      const ledger = JSON.stringify(await movements(hose));
      assert.deepEqual(await edit(wo.id, { qty: { [hose]: 4 } }), saved, String(kind));
      const [line] = await getMaterialFulfillmentForWorkOrder(prisma, wo.id);
      assert.deepEqual([line.required_qty, line.issued_qty, line.remaining_qty], [4, 3, 1]);
      if (open) assert.deepEqual(await item(open.id), [[hose, 1, "PCS"]], "the request asks for the remaining piece only");
      assert.match(errorOf(await edit(wo.id, { qty: { [hose]: 2 } })), /already has 3 PCS issued, so the quantity cannot be 2 PCS\. 1 issued PCS must be accounted for first/);
      assert.match(errorOf(await edit(wo.id, { remove: [hose] })), /has 3 PCS issued from stock, so it cannot be removed/);
      assert.equal(JSON.stringify(await movements(hose)), ledger, "no receipt, issue or return was written");
      assert.deepEqual(await need(wo.id), [[hose, 4, "PCS"]]);
    }
  });

  it("partly received: its own line is locked, other lines are editable, the request and receipts stay as they are", async () => {
    const [belt, bolt, nut] = [mat("Belt"), mat("Bolt"), mat("Nut")];
    for (const m of [belt, bolt, nut]) await known(m, "PCS");
    const { wo, id } = await withRequest([[belt, "PCS", 5], [bolt, "PCS", 2]], "later", "Approved", [[belt, "PCS", 5]]);
    await receive(id, belt, 2);
    const lock = await getMaterialsLock(prisma, wo.id);
    assert.equal(lock?.lock, "requested");
    assert.match(lock!.help, /partly received \(.*Belt: 2 of 5 PCS\)\. Receive the rest when it arrives, then use Process Materials/);
    const before = JSON.stringify([await item(id), await version(id), await movements(belt)]);
    assert.match(errorOf(await edit(wo.id, { qty: { [belt]: 4 } })), /partly received/);
    assert.match(errorOf(await edit(wo.id, { remove: [belt] })), /partly received/);
    assert.deepEqual(await edit(wo.id, { remove: [bolt], add: [[nut, "PCS", 4]] }), saved);
    assert.deepEqual(await need(wo.id), [[belt, 5, "PCS"], [nut, 4, "PCS"]]);
    assert.equal(JSON.stringify([await item(id), await version(id), await movements(belt)]), before);
    await assert.rejects(returnRequestForCorrection(await manager(), { partsRequestId: id, reason: "Change the quantity" }), /received or issued/);
  });

  it("fully received, not issued: the requirement can go, the stock and the receipt stay once", async () => {
    const lamp = mat("Lamp");
    await known(lamp, "PCS");
    const { wo, id } = await withRequest([[lamp, "PCS", 2]], "new-job-card");
    await receive(id, lamp, 2);
    assert.equal((await row(id)).status, "Issued", "receipt completed the request; nothing was issued to the job");
    const ledger = JSON.stringify(await movements(lamp));
    assert.equal(await getMaterialsLock(prisma, wo.id), null);
    assert.deepEqual(await edit(wo.id, { remove: [lamp] }), saved);
    assert.equal(JSON.stringify(await movements(lamp)), ledger);
    assert.equal(await balance(lamp, "PCS"), 2);
    assert.deepEqual([(await row(id)).status, await item(id)], ["Issued", [[lamp, 2, "PCS"]]], "the completed request is not reopened");
  });

  it("the Manager approves while Data Entry saves: never an approval of quantities nobody saw", async () => {
    const part = mat("Race part");
    await known(part, "PCS");
    const outcomes = new Set<string>();
    for (let n = 0; n < 6; n++) {
      const { wo, id } = await withRequest([[part, "PCS", 1]], "later");
      const [mgr, seen] = [await manager(), await version(id)];
      await dataEntry();
      const [e, a] = await Promise.allSettled([edit(wo.id, { qty: { [part]: 3 } }), approvePartsRequest(mgr, { partsRequestId: id, expectedVersion: seen })]);
      const now = await row(id);
      const card = (await need(wo.id))[0][1];
      const asked = (await item(id))[0][1];
      if (a.status === "fulfilled") {
        assert.deepEqual([now.status, asked, card], ["Approved", 1, 1], "approved first: the edit was refused");
        assert.match(errorOf((e as PromiseFulfilledResult<unknown>).value), /is approved/);
        outcomes.add("approved");
      } else {
        assert.deepEqual([now.status, asked, card], ["Requested", 3, 3], "saved first: the approval was refused");
        assert.match(String(a.reason), /was changed/);
        outcomes.add("saved");
      }
    }
    assert.ok(outcomes.size >= 1);
  });

  it("a double click saves once; a page opened before someone else's save is refused", async () => {
    const part = mat("Twice");
    await known(part, "PCS");
    const { wo, id } = await withRequest([[part, "PCS", 1]], "later");
    const results = await Promise.all([edit(wo.id, { qty: { [part]: 2 } }), edit(wo.id, { qty: { [part]: 2 } })]);
    assert.equal(results.filter((r) => (r as { redirected?: true }).redirected).length, 1);
    assert.match(errorOf(results.find((r) => !(r as { redirected?: true }).redirected)), /Someone else saved this Job Card/);
    assert.equal((await changes(id)).length, 1);
    assert.deepEqual(await item(id), [[part, 2, "PCS"]]);
  });

  it("Under Review: approving the Job Card with its request needs the latest quantities; nothing is half approved", async () => {
    const part = mat("Review");
    await known(part, "PCS");
    const { wo, id } = await withRequest([[part, "PCS", 1]], "new-job-card", "Requested", undefined, "Under Review");
    const seen = await version(id);
    assert.deepEqual(await edit(wo.id, { qty: { [part]: 2 } }), saved);
    await assert.rejects(approveJobCardAndMaterials(await manager(), wo.id, undefined, seen), /was changed/);
    assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).status, "Under Review");
    await approveJobCardAndMaterials(await manager(), wo.id, undefined, await version(id));
    assert.deepEqual([(await row(id)).status, await item(id)], ["Approved", [[part, 2, "PCS"]]]);
  });

  it("workers, hours and attachments are kept; closure pending and closed cards, and users without the right, cannot edit", async () => {
    const part = mat("Kept");
    await known(part, "PCS");
    const wo = await jobCard();
    await addLine(wo.id, part, "PCS", 1);
    const state = async () => JSON.stringify([await prisma.workOrderWorkerAssignment.findMany({ where: { work_order_id: wo.id } }), await prisma.workOrderWorkSession.findMany({ where: { work_order_id: wo.id } }), await prisma.work_order_attachments.findMany({ where: { work_order_id: wo.id } })]);
    const before = await state();
    assert.deepEqual(await edit(wo.id, { qty: { [part]: 2 } }), saved, "after work was done");
    assert.equal(await state(), before);
    await assert.rejects(requestJobCardClosure(await dataEntry(), wo.id, ""), /material/i);

    for (const status of ["Closure Requested", "Closed"]) {
      await prisma.work_orders.update({ where: { id: wo.id }, data: { status } });
      assert.deepEqual(await edit(wo.id, { qty: { [part]: 9 } }), saved, "sent back to the Job Card");
      assert.deepEqual(await need(wo.id), [[part, 2, "PCS"]], status);
    }
    await prisma.work_orders.update({ where: { id: wo.id }, data: { status: "Closure Requested" } });
    await returnJobCardClosure(await manager(), wo.id, "Correct the quantity.");
    assert.deepEqual(await edit(wo.id, { qty: { [part]: 3 } }), saved, "editable again after the Manager's return");

    // A role without Job Card editing.
    await as("store_keeper");
    const f = new FormData();
    const now = await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } });
    for (const [k, v] of Object.entries({ id: wo.id, edit_version: now.updated_at.toISOString(), ordered_by: RUN, date_of_order: "2026-12-20", maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", inv_req_present: "1" })) f.set(k, v);
    await saveJobCardEditAction(null, f).catch(() => {});
    assert.deepEqual(await need(wo.id), [[part, 3, "PCS"]]);
  });
});
