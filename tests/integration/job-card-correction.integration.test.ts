// Correction of a returned Job Card — the real actions and services against a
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
const { returnPartsRequestForCorrectionAction } = await import("@/app/actions/phase4");
const { getClosureReviewDetailAction } = await import("@/app/actions/closure-requests");
const { returnRequestForCorrection } = await import("@/lib/backend/parts-requests/correction");
const { getActiveRequestFacts, getOpenClosureReturn } = await import("@/lib/backend/parts-requests/correction-state");
const { approvePartsRequest, issueMaterials } = await import("@/lib/backend/parts-requests/service");
const { getClosureResubmission } = await import("@/lib/backend/work-orders/closure-changes");
const { confirmRequirementNotRequired } = await import("@/lib/backend/work-orders/closure-requirements");
const { processJobCardMaterials } = await import("@/lib/backend/work-orders/material-processing");
const { approveJobCardClosure, requestJobCardClosure, returnJobCardClosure } = await import("@/lib/backend/work-orders/service");

type Ctx = Awaited<ReturnType<typeof requireUser>>;
const g = globalThis as { __TEST_SESSION_TOKEN?: string };
const RUN = `JCC-${Date.now()}`;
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
/** The mistaken request: made on the separate form, in PCS, with "1 LITER = 1 PCS". */
async function mistakenRequest(workOrderId: string, name: string, qty: number, status = "Approved") {
  const by = (await dataEntry()).userId;
  const mgr = (await manager()).userId;
  const request = await prisma.parts_requests.create({
    data: {
      work_order_id: workOrderId, requested_by: by, created_by: by, status, approved_by: status === "Requested" ? null : mgr,
      parts_request_items: { create: [{ description: name, quantity_requested: qty, unit: "PCS", purchase_unit: "LITER", conversion_quantity: 1 }] },
    },
  });
  if (status !== "Requested") await prisma.approvals.create({ data: { parts_request_id: request.id, status: "Approved", decided_by: mgr } });
  return prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } });
}
/** Submitted without materials, then returned by the Manager (Job Card 0007). */
async function submittedAndReturned(remark = "Oil must be added to the materials.") {
  const wo = await jobCard();
  await prisma.work_orders.update({ where: { id: wo.id }, data: { status: "Closure Requested" } });
  await prisma.approvals.create({ data: { work_order_id: wo.id, status: "Closure Requested", decided_by: (await dataEntry()).userId, decided_at: new Date(Date.now() - 3600_000) } });
  await returnJobCardClosure(await manager(), wo.id, remark);
  return prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } });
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
const item = async (requestId: string) => (await prisma.parts_request_items.findMany({ where: { parts_request_id: requestId } })).map((i) => [i.description, Number(i.quantity_requested), i.unit, i.purchase_unit, i.conversion_quantity === null ? null : Number(i.conversion_quantity)]);
const version = async (requestId: string) => (await prisma.parts_requests.findUniqueOrThrow({ where: { id: requestId } })).updated_at.toISOString();
const closures = (workOrderId: string, status: string) => prisma.approvals.count({ where: { work_order_id: workOrderId, status } });

describe("Correction of a returned Job Card (disposable DB)", () => {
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

  it("no materials, no request: add Inventory + manual + outside service, issue once, submit once, Manager sees the changes", async () => {
    const oil = mat("Engine Oil");
    await stock(oil, 20, "LITER", 1.5);
    const wo = await submittedAndReturned();
    assert.equal((await getOpenClosureReturn(prisma, wo.id, wo.status))?.remarks, "Oil must be added to the materials.");

    const saved = await save(wo.id, {
      ...pick(oil, "LITER", 4),
      manual_req_present: "1", manual_req_price_present: "1",
      manual_req_description_0: "Hose clamp", manual_req_quantity_0: "2", manual_req_unit_0: "PCS", manual_req_price_0: "0.250",
      manual_req_description_1: "Injector test", manual_req_quantity_1: "1", manual_req_unit_1: "SERVICE", manual_req_price_1: "12.000",
    });
    assert.deepEqual(saved, { redirected: true }, JSON.stringify(saved));
    assert.equal(await balance(oil, "LITER"), 20, "saving never moves stock");
    assert.equal(await prisma.parts_requests.count({ where: { work_order_id: wo.id } }), 0, "no request is created");

    await assert.rejects(requestJobCardClosure(await dataEntry(), wo.id, ""), "closure waits for the issue");
    // Double click on Process Materials.
    const de = await dataEntry();
    await Promise.allSettled([processJobCardMaterials(de, wo.id), processJobCardMaterials(de, wo.id)]);
    assert.deepEqual((await movements(oil)).filter((m) => m.movement_type === "ISSUED").map((m) => [Number(m.quantity), m.unit, m.related_work_order_id]), [[4, "LITER", wo.id]]);
    assert.equal(await balance(oil, "LITER"), 16, "stock falls once, by the quantity issued");

    // Double click on Submit for Closure Again.
    const before = await closures(wo.id, "Closure Requested");
    const both = await Promise.all([requestJobCardClosure(de, wo.id, "Oil added"), requestJobCardClosure(de, wo.id, "Oil added")]);
    assert.deepEqual(both.map((r) => r.status), ["Closure Requested", "Closure Requested"]);
    assert.equal(await closures(wo.id, "Closure Requested"), before + 1, "submitted once");
    assert.equal(await prisma.audit_logs.count({ where: { entity_id: wo.id, action: "work_order.closure_requested" } }), 1);

    await manager();
    const review = await getClosureReviewDetailAction(wo.id);
    assert.ok(review?.resubmission);
    assert.equal(review.resubmission.returnRemarks, "Oil must be added to the materials.");
    const texts = review.resubmission.changes.map((c) => c.text);
    for (const t of [`Added from Inventory: ${oil} × 4`, "Added manual material: Hose clamp — 2 PCS", "Added outside service: Injector test — 1 SERVICE", `Issued from stock: ${oil} — 4 LITER`]) assert.ok(texts.includes(t), `${t}\n${texts.join("\n")}`);
    assert.deepEqual(review.materials.map((m) => [m.description, m.requiredQty, m.issuedQty, m.unit, m.status, m.unitCost, m.totalCost]), [[oil, 4, 4, "LITER", "Fully Issued", 1.5, 6]]);
    assert.deepEqual(review.manualMaterials.map((m) => [m.description, m.quantity, m.unit, m.unitCost, m.totalCost]), [["Hose clamp", 2, "PCS", 0.25, 0.5], ["Injector test", 1, "SERVICE", 12, 12]]);
    assert.equal(review.materialCostTotal, 18.5);
    assert.equal(review.grandTotalJobCost, 18.5 + 3 + (review.jobCardIndirectCost ?? 0));
    // Kept: number, dates, worker time, attachment.
    const after = await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } });
    assert.deepEqual([after.work_order_number, after.date_of_order.toISOString(), after.job_card_start_date?.toISOString()], [wo.work_order_number, wo.date_of_order.toISOString(), wo.job_card_start_date?.toISOString()]);
    assert.deepEqual([review.totalMinutes, review.workersCount, review.attachments.length], [90, 1, 1]);
    // A viewer without cost permission gets no money in the history.
    const noMoney = await getClosureResubmission(prisma, wo.id, false);
    assert.ok(noMoney!.changes.every((c) => !/price|KWD|0\.25|12\.000/.test(c.text)));

    await approveJobCardClosure(await manager(), wo.id, undefined, { expectedTimeFingerprint: review.timeFingerprint });
    assert.equal((await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).status, "Closed");
    assert.equal(await balance(oil, "LITER"), 16);
  });

  it("0007 / PR/0071: approved request in PCS while the stock is in LITER — returned, corrected on the same card, approved again, issued once", async () => {
    const oil = mat("Hydraulic Oil");
    await stock(oil, 20, "LITER", 2);
    const wo = await submittedAndReturned();
    const request = await mistakenRequest(wo.id, oil, 4);

    const facts = await getActiveRequestFacts(prisma, wo.id);
    assert.ok(facts?.coveredByStock);
    assert.deepEqual([facts.items[0].otherUnitOnly, facts.items[0].onHand], [true, [{ unit: "LITER", quantity: 20 }]], "LITER is never read as PCS");

    // Data Entry is told the exact next step and nothing changes.
    const locked = errorOf(await save(wo.id, pick(oil, "LITER", 4)));
    assert.match(locked, /is approved\. Ask your Manager to return it for correction\./);
    await assert.rejects(returnRequestForCorrection(await dataEntry(), { partsRequestId: request.id, reason: "I want to change it" }), "Data Entry cannot return it");
    await assert.rejects(returnRequestForCorrection(await manager(), { partsRequestId: request.id, reason: "no" }), /at least 5 letters/);

    // The Manager's double click.
    const mgr = await manager();
    const reason = "Material is in stock in litres. Add it from Inventory.";
    const returns = await Promise.all([1, 2].map(() => returnRequestForCorrection(mgr, { partsRequestId: request.id, reason })));
    assert.deepEqual(returns.map((r) => r.replayed).sort(), [false, true]);
    const returned = await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } });
    assert.deepEqual([returned.status, returned.parts_request_number], ["Requested", request.parts_request_number]);
    assert.equal(await prisma.approvals.count({ where: { parts_request_id: request.id, status: "Approved" } }), 1, "first approval kept");
    const history = await prisma.audit_logs.findMany({ where: { entity_id: request.id, action: "parts_request.returned_for_correction" } });
    assert.equal(history.length, 1);
    assert.equal((history[0].metadata as { reason: string }).reason, reason);
    assert.deepEqual(await item(request.id), [[oil, 4, "PCS", "LITER", 1]], "returning changes no quantity");

    // While returned: no approval, no receipt, no issue.
    await assert.rejects(approvePartsRequest(mgr, { partsRequestId: request.id, expectedVersion: await version(request.id) }), /not corrected yet/);
    const row = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: request.id } });
    await assert.rejects(issueMaterials(await dataEntry(), { partsRequestId: request.id, items: [{ itemId: row.id, quantity: 4 }] }), /returned for correction/);

    const stale = await version(request.id);
    assert.deepEqual(await save(wo.id, pick(oil, "LITER", 5)), { redirected: true });
    assert.deepEqual(await item(request.id), [[oil, 5, "LITER", null, null]], "same request, stock unit, no conversion");
    await assert.rejects(processJobCardMaterials(await dataEntry(), wo.id), /returned for correction/);
    assert.equal((await getActiveRequestFacts(prisma, wo.id))?.corrected, true);

    // Approved again: only the version the Manager has seen.
    await assert.rejects(approvePartsRequest(await manager(), { partsRequestId: request.id, expectedVersion: stale }), /was corrected/);
    await assert.rejects(approvePartsRequest(await manager(), { partsRequestId: request.id }), /was corrected/);
    await approvePartsRequest(await manager(), { partsRequestId: request.id, expectedVersion: await version(request.id) });
    assert.equal(await prisma.approvals.count({ where: { parts_request_id: request.id, status: "Approved" } }), 2);
    assert.match(errorOf(await save(wo.id, pick(oil, "LITER", 9))), /is approved\. Ask your Manager to return it/, "approved quantities cannot be changed silently");

    const de = await dataEntry();
    await Promise.allSettled([processJobCardMaterials(de, wo.id), processJobCardMaterials(de, wo.id)]);
    assert.deepEqual((await movements(oil)).map((m) => [m.movement_type, Number(m.quantity), m.unit]), [["RECEIVED", 20, "LITER"], ["ISSUED", 5, "LITER"]], "no false receipt, one issue");
    assert.equal((await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } })).status, "Issued");
    assert.equal(await prisma.parts_requests.count({ where: { work_order_id: wo.id } }), 1, "no second request");

    await requestJobCardClosure(await dataEntry(), wo.id, "");
    await manager();
    const review = await getClosureReviewDetailAction(wo.id);
    const short = request.parts_request_number!.split("/").slice(-2).join("/");
    const texts = review!.resubmission!.changes.map((c) => c.text);
    for (const t of [`Request ${short} returned for correction: ${reason}`, `Request ${short} corrected`, `Request ${short} approved`]) assert.ok(texts.includes(t), texts.join("\n"));
    assert.equal(review!.materialCostTotal, 10);
  });

  it("partial receipt, issue or purchase: the return is blocked and nothing changes", async () => {
    const blocked = async (setup: (woId: string, requestId: string, name: string) => Promise<unknown>, label: string, pattern: RegExp) => {
      const name = mat(`Blocked ${label}`);
      await stock(name, 20, "LITER");
      const wo = await submittedAndReturned();
      const request = await mistakenRequest(wo.id, name, 4);
      await setup(wo.id, request.id, name);
      const before = JSON.stringify([await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } }), await item(request.id), (await movements(name)).length]);
      await manager();
      const f = new FormData();
      f.set("parts_request_id", request.id);
      f.set("reason", "Made by mistake");
      const result = await returnPartsRequestForCorrectionAction(null, f);
      assert.equal(result?.ok, false, label);
      assert.match((result as { error: string }).error, pattern, label);
      assert.equal(JSON.stringify([await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } }), await item(request.id), (await movements(name)).length]), before, `${label}: unchanged`);
    };
    await blocked(async (_wo, requestId) => {
      const row = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: requestId } });
      await issueMaterials(await dataEntry(), { partsRequestId: requestId, items: [{ itemId: row.id, quantity: 1 }] });
    }, "partial receipt", /received or issued/);
    await blocked(async (woId, _r, name) => {
      const by = (await dataEntry()).userId;
      await prisma.offline_inventory_movements.create({ data: { movement_type: "ISSUED", movement_date: new Date(), manual_material_name: name, quantity: 1, unit: "LITER", related_work_order_id: woId, created_by: by } });
    }, "partial issue", /received or issued/);
    await blocked(async (woId, requestId) => prisma.purchase_requests.create({ data: { work_order_id: woId, parts_request_id: requestId, status: "Draft", created_by: (await manager()).userId } }), "purchase", /purchase request/);
  });

  it("a request returned while a receipt runs: one wins, never both", async () => {
    const name = mat("Race");
    await stock(name, 20, "LITER");
    const wo = await submittedAndReturned();
    const request = await mistakenRequest(wo.id, name, 4);
    const row = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: request.id } });
    const [de, mgr] = [await dataEntry(), await manager()];
    const results = await Promise.allSettled([
      returnRequestForCorrection(mgr, { partsRequestId: request.id, reason: "Made by mistake" }),
      issueMaterials(de, { partsRequestId: request.id, items: [{ itemId: row.id, quantity: 4 }] }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(results.map((r) => (r.status === "rejected" ? String(r.reason) : "ok"))));
    const received = (await movements(name)).length - 1;
    const status = (await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } })).status;
    assert.deepEqual([status, received], results[0].status === "fulfilled" ? ["Requested", 0] : ["Issued", 1]);
  });

  it("a first closure request is not shown as a resubmission; a review opened before the correction cannot approve", async () => {
    const wo = await jobCard();
    await confirmRequirementNotRequired(await dataEntry(), { workOrderId: wo.id, requirement: "materials" });
    await requestJobCardClosure(await dataEntry(), wo.id, "");
    await manager();
    const first = await getClosureReviewDetailAction(wo.id);
    assert.equal(first!.resubmission, null);
    await returnJobCardClosure(await manager(), wo.id, "Please check again.");
    await requestJobCardClosure(await dataEntry(), wo.id, "");
    await assert.rejects(approveJobCardClosure(await manager(), wo.id, undefined, { expectedTimeFingerprint: first!.timeFingerprint }), "stale review refused");
    const second = await getClosureReviewDetailAction(wo.id);
    assert.deepEqual(second!.resubmission!.changes, [], "nothing changed is said plainly");
  });
});
