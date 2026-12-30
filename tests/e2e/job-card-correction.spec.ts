import { test, expect, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — correcting a returned Job Card, as the standard Data Entry and
 * Manager accounts: the mistaken approved request (Job Card 0007, PR/0071) is
 * returned, corrected on the same Job Card, approved, issued once, and
 * submitted for closure again. DISPOSABLE local database only (*_test).
 * Set SHOTS to a folder to keep screenshots.
 */

const prisma = new PrismaClient();
const OIL = `${E2E_PREFIX} Hydraulic Oil 68`;
const REMARK = "Hydraulic oil was used. Material must be added before closing.";
const REASON = "This oil is already in stock in litres. Add it from Inventory.";
type Cookies = Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["cookies"]>>;
const cookies = new Map<string, Cookies>();

test.describe.configure({ mode: "serial" });
let workOrderId = "";
let requestId = "";
let requestShort = "";

async function open(page: Page, user: typeof DATA_ENTRY, url: string) {
  await installCriticalPopupHandler(page);
  if (!cookies.has(user.email)) {
    await login(page, user.email, user.password);
    cookies.set(user.email, await page.context().cookies());
  } else await page.context().addCookies(cookies.get(user.email)!);
  await page.goto(url);
}
const shot = async (page: Page, name: string, fullPage = false) => {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage });
};
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const jobCard = (query = "") => `/maintenance/work-orders/${workOrderId}${query}`;
const oilMovements = async () =>
  (await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: OIL, deleted_at: null }, orderBy: { created_at: "asc" } })).map((m) => `${m.movement_type} ${Number(m.quantity)} ${m.unit}`);

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards and stock: use a disposable *_test database.");
  const de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  const mgr = (await prisma.auth_users.findUniqueOrThrow({ where: { email: MANAGER.email } })).profile_id;
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: OIL, category: "Oil", quantity: 20, unit: "LITER", unit_cost: 1.5, total_cost: 30, created_by: de, created_at: new Date(Date.now() - 86_400_000) },
  });
  // The numbers of the real case, when free in this database.
  const cardNumber = "REC/MD/AUTO/JOB/0007";
  const requestNumber = "REC/STORE/PR/0071";
  const cardFree = !(await prisma.work_orders.findFirst({ where: { work_order_number: cardNumber } }));
  const requestFree = !(await prisma.parts_requests.findFirst({ where: { parts_request_number: requestNumber } }));
  const wo = await prisma.work_orders.create({
    data: {
      ordered_by: "E2E-MMS-Test", created_by: de, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal",
      status: "Closure Requested", operator_complaint: "Hydraulic oil leaking", date_of_order: new Date("2026-12-20T00:00:00Z"), job_card_start_date: new Date("2026-12-20T00:00:00Z"),
    },
  });
  workOrderId = wo.id;
  // The number trigger sets its own number on insert.
  if (cardFree) await prisma.work_orders.update({ where: { id: wo.id }, data: { work_order_number: cardNumber } });
  const worker = await prisma.workerProfile.findFirstOrThrow({ where: { is_active: true } });
  const assignment = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: wo.id, worker_id: worker.id, worker_role: "Technician", hourly_rate_snapshot: 2, status: "finished", assigned_by: de } });
  await prisma.workOrderWorkSession.create({
    data: { work_order_id: wo.id, worker_assignment_id: assignment.id, worker_id: worker.id, started_at: new Date("2026-12-20T06:00:00Z"), stopped_at: new Date("2026-12-20T07:30:00Z"), status: "Completed", duration_minutes: 90, hourly_rate_snapshot: 2, calculated_amount: 3, entered_by: de },
  });
  await prisma.approvals.create({ data: { work_order_id: wo.id, status: "Closure Requested", decided_by: de, decided_at: new Date(Date.now() - 3600_000) } });
  const request = await prisma.parts_requests.create({
    data: {
      ...(requestFree ? { parts_request_number: requestNumber } : {}), work_order_id: wo.id, requested_by: de, created_by: de, status: "Approved", approved_by: mgr,
      parts_request_items: { create: [{ description: OIL, quantity_requested: 4, unit: "PCS", purchase_unit: "LITER", conversion_quantity: 1 }] },
    },
  });
  requestId = request.id;
  await prisma.approvals.create({ data: { parts_request_id: request.id, status: "Approved", decided_by: mgr } });
  requestShort = (await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } })).parts_request_number!.split("/").slice(-2).join("/");
});
test.afterAll(() => prisma.$disconnect());

test("1. Manager returns the Job Card with a remark", async ({ page }) => {
  await open(page, MANAGER, jobCard());
  await button(page, "Review & Approve Closure").first().click();
  const review = page.getByRole("dialog", { name: "Closure Review" });
  await review.getByRole("button", { name: /Return for Correction/ }).click();
  await review.getByRole("textbox").last().fill(REMARK);
  await review.getByRole("button", { name: /Return|Send/ }).last().click();
  await expect.poll(async () => (await prisma.work_orders.findUniqueOrThrow({ where: { id: workOrderId } })).status).not.toBe("Closure Requested");
});

test("2. Data Entry sees the remark, the exact next step and all three add buttons", async ({ page }) => {
  await open(page, DATA_ENTRY, jobCard());
  const panel = page.getByRole("region", { name: "Returned for correction" });
  await expect(panel.getByText(REMARK)).toBeVisible();
  await expect(panel.getByText(`Request ${requestShort} is approved. Ask your Manager to return it for correction.`).first()).toBeVisible();
  await expect(panel.getByText(/LITER and PCS are not the same/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Receive Materials" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Return Request for Correction" })).toHaveCount(0);
  await shot(page, "1-data-entry-job-card");

  await panel.getByRole("link", { name: "Correct Job Card" }).click();
  await expect(page).toHaveURL(/\/edit\?tab=materials/);
  await expect(page.getByRole("combobox", { name: "Add from Inventory" })).toBeDisabled();
  await expect(button(page, "Browse Inventory")).toBeDisabled();
  await expect(button(page, "Add Manual Material")).toBeEnabled();
  await expect(button(page, "Add Outside Service")).toBeEnabled();
  await expect(page.getByText(`Request ${requestShort} is approved. Ask your Manager to return it for correction.`).first()).toBeVisible();
  await shot(page, "2-data-entry-materials-locked");
});

test("3. Request page: no Receive for stock on hand; the Manager returns the request", async ({ page }) => {
  await open(page, MANAGER, `/store/parts-requests/${requestId}`);
  await expect(page.getByRole("heading", { name: "Material is already in stock" })).toBeVisible();
  await page.goto(jobCard());
  await button(page, "Return Request for Correction").click();
  const dialog = page.getByRole("dialog", { name: "Return Request for Correction" });
  await dialog.getByLabel(/What needs to be corrected/).fill(REASON);
  await shot(page, "3-manager-return-request");
  await dialog.getByRole("button", { name: "Return Request" }).dblclick();
  await expect(dialog).toBeHidden();
  await expect.poll(() => prisma.audit_logs.count({ where: { entity_id: requestId, action: "parts_request.returned_for_correction" } })).toBe(1);
  await expect(page.getByText(/was returned for correction/).first()).toBeVisible();
});

test("4. Data Entry adds Inventory + manual + outside service on the same Job Card", async ({ page }) => {
  await open(page, DATA_ENTRY, jobCard());
  // A notification popup closing at the same moment can swallow the click.
  await expect(async () => {
    await page.getByRole("link", { name: "Correct Job Card" }).first().click();
    await expect(page).toHaveURL(/\/edit\?tab=materials/, { timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
  await button(page, "Browse Inventory").click();
  const picker = page.getByRole("dialog", { name: "Select Material from Inventory" });
  await picker.getByRole("searchbox").fill(OIL);
  await expect(picker.getByText("20 LITER")).toBeVisible();
  await expect(picker.getByText(/Unit cost/)).toBeVisible();
  await shot(page, "4a-data-entry-picker");
  await picker.getByRole("button", { name: `Select ${OIL}, LITER` }).click();
  await page.getByLabel(`Quantity for ${OIL}`).fill("4");
  await button(page, "Add Manual Material").click();
  await page.getByLabel("Material or service 2").fill("Hose clamp");
  await page.getByLabel("Quantity for Hose clamp").fill("2");
  await page.getByLabel("Unit price for Hose clamp").fill("0.250");
  await button(page, "Add Outside Service").click();
  await page.getByLabel("Material or service 3").fill("Pressure test");
  await page.getByLabel("Unit price for Pressure test").fill("12");
  await shot(page, "4-data-entry-materials", true);
  await page.getByRole("button", { name: "Save Changes" }).first().click();
  await expect(page).not.toHaveURL(/\/edit/);
  await expect(page.getByText(/was corrected\. It is waiting for the Manager's approval/).first()).toBeVisible();
  expect(await oilMovements()).toEqual(["RECEIVED 20 LITER"]);
  expect(await prisma.parts_requests.count({ where: { work_order_id: workOrderId } })).toBe(1);
  await shot(page, "5-data-entry-waiting-approval");
});

test("5. Manager approves the corrected request", async ({ page }) => {
  await open(page, MANAGER, jobCard());
  await page.getByRole("link", { name: "Check and Approve Request" }).first().click();
  await expect(page.getByRole("heading", { name: "Corrected — needs approval" })).toBeVisible();
  await shot(page, "6-manager-approve-corrected", true);
  await button(page, "Approve").click();
  await expect.poll(async () => (await prisma.parts_requests.findUniqueOrThrow({ where: { id: requestId } })).status).toBe("Approved");
});

test("6. Data Entry processes the material once and submits for closure once", async ({ page }) => {
  await open(page, DATA_ENTRY, jobCard());
  await expect(page.getByRole("link", { name: "Receive Materials" })).toHaveCount(0);
  await button(page, "Process Materials").first().click();
  await button(page, "Confirm & Process Materials").dblclick();
  await expect.poll(oilMovements).toEqual(["RECEIVED 20 LITER", "ISSUED 4 LITER"]);
  await page.goto(jobCard());
  await expect(page.getByText("Everything needed is complete.", { exact: false })).toBeVisible();
  await shot(page, "7-data-entry-ready");
  await page.getByRole("link", { name: "Submit for Closure Again" }).first().click();
  await button(page, "Submit for Closure Again").dblclick();
  await expect.poll(async () => (await prisma.work_orders.findUniqueOrThrow({ where: { id: workOrderId } })).status).toBe("Closure Requested");
  await page.waitForTimeout(1000);
  expect(await prisma.approvals.count({ where: { work_order_id: workOrderId, status: "Closure Requested" } })).toBe(2);
  expect(await oilMovements()).toEqual(["RECEIVED 20 LITER", "ISSUED 4 LITER"]);
});

test("7. Manager reviews the corrected version and closes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await open(page, MANAGER, jobCard());
  await button(page, "Review & Approve Closure").first().click();
  const review = page.getByRole("dialog", { name: "Closure Review" });
  await expect(review.getByRole("heading", { name: "Submitted again after correction" })).toBeVisible();
  await expect(review.getByText(REMARK)).toBeVisible();
  await expect(review.getByText(`Added from Inventory: ${OIL} × 4`)).toBeVisible();
  await expect(review.getByText(/Added outside service: Pressure test/)).toBeVisible();
  await expect(review.getByText(`Issued from stock: ${OIL} — 4 LITER`)).toBeVisible();
  await expect(review.getByText(/18\.500/).first()).toBeVisible(); // 4 × 1.5 + 2 × 0.25 + 12
  await shot(page, "8-manager-closure-review");
  await review.getByText(/18\.500/).first().scrollIntoViewIfNeeded();
  await shot(page, "9-manager-closure-review-costs");
  await review.getByRole("button", { name: /^Approve/ }).last().click();
  await expect.poll(async () => (await prisma.work_orders.findUniqueOrThrow({ where: { id: workOrderId } })).status).toBe("Closed");
  expect(await prisma.workOrderWorkSession.count({ where: { work_order_id: workOrderId } })).toBe(1);
});
