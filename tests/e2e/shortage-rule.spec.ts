import { test, expect, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { NEW_JOB_CARD_REQUEST_REMARKS, NEW_JOB_CARD_SHORTAGE_REMARKS } from "../../lib/parts-requests/approval-rule";
import { DATA_ENTRY, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — an older full-quantity request: nothing is received before the
 * Manager checks it; an old receiving screen; deliveries after the approval;
 * a delivery for general stock while a Job Card waits for the same material. DISPOSABLE local database only (*_test). Set
 * SHOTS to a folder to keep screenshots.
 */

const prisma = new PrismaClient();
const PUMP = `${E2E_PREFIX} SRQ PUMP`;
const PAGE = "/maintenance/daily-activity";
type Cookies = Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["cookies"]>>;
const cookies = new Map<string, Cookies>();

test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1440, height: 900 } });
let card: { id: string; number: string };
let request: { id: string; number: string };

async function open(page: Page, user: typeof DATA_ENTRY, url: string) {
  await installCriticalPopupHandler(page);
  if (!cookies.has(user.email)) {
    await login(page, user.email, user.password);
    cookies.set(user.email, await page.context().cookies());
  } else await page.context().addCookies(cookies.get(user.email)!);
  await page.goto(url);
}
const shot = async (page: Page, name: string) => {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const url = () => `/store/parts-requests/${request.id}`;
const moves = async () => (await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: PUMP }, orderBy: { created_at: "asc" } })).map((m) => `${m.movement_type} ${Number(m.quantity)}`);
const asked = async () => (await prisma.parts_request_items.findMany({ where: { parts_request_id: request.id } })).map((i) => [Number(i.quantity_requested), Number(i.issued_quantity)]);

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards and stock: use a disposable *_test database.");
  const de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  await prisma.offline_inventory_movements.create({ data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: PUMP, quantity: 1, unit: "PCS", created_by: de } });
  const wo = await prisma.work_orders.create({ data: { ordered_by: "E2E-MMS-Test", created_by: de, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", status: "Approved", operator_complaint: `${E2E_PREFIX} SRQ`, date_of_order: new Date("2026-12-20T00:00:00Z"), job_card_start_date: new Date("2026-12-20T00:00:00Z") } });
  await prisma.workOrderRequiredPart.create({ data: { work_order_id: wo.id, entry_type: "inventory", description: PUMP, inventory_material_key: `manual:${PUMP.toLowerCase()}|pcs`, quantity_required: 4, unit_of_measure: "PCS" } });
  const pr = await prisma.parts_requests.create({ data: { work_order_id: wo.id, requested_by: de, created_by: de, status: "Requested", remarks: NEW_JOB_CARD_REQUEST_REMARKS, parts_request_items: { create: [{ description: PUMP, quantity_requested: 4, unit: "PCS" }] } } });
  card = { id: wo.id, number: (await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).work_order_number! };
  request = { id: pr.id, number: (await prisma.parts_requests.findUniqueOrThrow({ where: { id: pr.id } })).parts_request_number! };
});
test.afterAll(async () => prisma.$disconnect());

test("1. Data Entry: the list, the receiving popup, the request and Daily Activity all say it waits for the Manager", async ({ page }) => {
  await open(page, DATA_ENTRY, `/store/parts-requests?tab=all&q=${encodeURIComponent(request.number)}`);
  const row = page.getByRole("row").filter({ hasText: request.number });
  await expect(row).toContainText("Waiting for Manager approval");
  await expect(row.getByRole("link", { name: "Receive Materials" })).toHaveCount(0);
  await shot(page, "1-list");
  // The popup's own address, typed by hand.
  await page.goto(`/store/parts-requests?sendPreview=${request.id}`);
  const popup = page.getByRole("dialog", { name: "Receive Materials" });
  await expect(popup).toContainText("Waiting for Manager approval");
  await expect(popup.getByRole("button", { name: "Receive Materials", exact: true })).toHaveCount(0);
  await shot(page, "2-popup");
  await page.goto(url());
  await expect(page.getByText("Materials are approved and waiting to be received.")).toHaveCount(0);
  await expect(button(page, "Receive Materials")).toHaveCount(0);
  await expect(button(page, "Approve")).toHaveCount(0);
  await expect(page.getByLabel(/Still to receive/)).toHaveCount(0);
  await shot(page, "3-request-data-entry");
  await page.goto(`${PAGE}?status=all&q=${encodeURIComponent(E2E_PREFIX)}&card=${card.id}`);
  await expect(page.locator("section").filter({ hasText: "Selected Job Card" }).first()).not.toContainText("Receive Materials");
  await shot(page, "4-daily-activity");
});

test("3. The Manager sees 4 requested and 3 missing, corrects it and approves", async ({ page }) => {
  await open(page, MANAGER, url());
  const field = page.getByLabel(/Still to receive/);
  await expect(field).toHaveValue("4");
  await expect(page.getByText("Requested: 4 PCS · Received: 0 · In stock: 1 · Still needed: 4")).toBeVisible();
  await expect(page.getByText("Only 3 PCS are missing.")).toBeVisible();
  await field.scrollIntoViewIfNeeded();
  await shot(page, "5-manager-check");
  await button(page, "Use 3").click();
  await expect(field).toHaveValue("3");
  await page.getByLabel(/Why does the quantity change/).fill("One pump is already in stock.");
  await button(page, "Approve").click();
  await expect.poll(async () => (await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } })).status, { timeout: 15_000 }).toBe("Approved");
  expect(await asked()).toEqual([[3, 0]]);
  expect(await moves()).toEqual(["RECEIVED 1"]);
  await page.reload();
  await expect(page.getByText("Quantity changed by the Manager")).toBeVisible();
  await expect(page.getByText(/One pump is already in stock\./).first()).toBeVisible();
  await page.getByText("Quantity changed by the Manager").scrollIntoViewIfNeeded();
  await shot(page, "6-history");
});

test("4. A receiving screen opened before the Manager's change is refused; opened again it works", async ({ page, browser }) => {
  // Open pages refresh themselves; this one stands for a phone that lost its connection.
  await open(page, DATA_ENTRY, url());
  const details = page.getByText("A new delivery really arrived for this request");
  if (await details.isVisible()) await details.click();
  const now = page.locator('input[type="number"]:visible').first();
  await now.fill("3");
  const seen = await page.locator('input[name="expected_version"]').last().inputValue();
  const second = await browser.newContext();
  const manager = await second.newPage();
  await open(manager, MANAGER, url());
  await manager.getByText("Change the quantity still to receive").click();
  await manager.getByLabel(/Still to receive/).fill("2");
  await manager.getByLabel(/Why does the quantity change/).fill("One comes from another job.");
  await button(manager, "Save Quantity").click();
  await expect.poll(asked, { timeout: 15_000 }).toEqual([[2, 0]]);
  await second.close();
  await page.locator('input[name="expected_version"]').last().evaluate((el, v) => { (el as HTMLInputElement).value = v; }, seen);
  await button(page, "Receive Materials").click();
  await expect(page.getByText(/changed after you opened it|cannot|quantity/i).first()).toBeVisible();
  await shot(page, "7-old-screen");
  expect(await moves()).toEqual(["RECEIVED 1"]);
  expect(await asked()).toEqual([[2, 0]]);
});

test("5. The approved delivery is received without a second approval, and issued", async ({ page }) => {
  await open(page, DATA_ENTRY, url());
  const details = page.getByText("A new delivery really arrived for this request");
  if (await details.isVisible()) await details.click();
  await page.locator('input[type="number"]:visible').first().fill("2");
  await button(page, "Receive Materials").click();
  await expect.poll(moves, { timeout: 15_000 }).toEqual(["RECEIVED 1", "RECEIVED 2"]);
  expect((await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } })).parts_request_number).toBe(request.number);
});

test("6. Phone: the Manager's quantity check fits and tells when the request changed meanwhile", async ({ page }) => {
  const other = await prisma.parts_requests.create({ data: { work_order_id: card.id, requested_by: null, status: "Requested", remarks: NEW_JOB_CARD_REQUEST_REMARKS, parts_request_items: { create: [{ description: PUMP, quantity_requested: 2, unit: "PCS" }] } } });
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, MANAGER, `/store/parts-requests/${other.id}`);
  const field = page.getByLabel(/Still to receive/);
  await field.fill("1");
  // Another person changes the request; the open page refreshes itself or refuses the save.
  await prisma.parts_requests.update({ where: { id: other.id }, data: { remarks: NEW_JOB_CARD_REQUEST_REMARKS + " " , updated_at: new Date() } });
  await page.getByLabel(/Why does the quantity change/).fill("One is in stock.");
  await button(page, "Approve").click();
  await expect(page.getByText(/changed after you opened it|was corrected\. Open it|was changed\. Open it/).first()).toBeVisible();
  expect((await prisma.parts_requests.findUniqueOrThrow({ where: { id: other.id } })).status).toBe("Requested");
  await field.scrollIntoViewIfNeeded();
  await shot(page, "8-phone-manager");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});

test("7. A general-stock delivery while a Job Card waits: Data Entry is told what to do, the Manager records it once, the request shows nothing is missing", async ({ page, browser }) => {
  const BELT = `${E2E_PREFIX} SRQ BELT`;
  const key = `manual:${BELT.toLowerCase()}|pcs`;
  const de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  const ledger = async () => (await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: BELT }, orderBy: { created_at: "asc" } })).map((m) => `${m.movement_type} ${Number(m.quantity)}`);
  await prisma.offline_inventory_movements.create({ data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: BELT, quantity: 1, unit: "PCS", created_by: de } });
  const wo = await prisma.work_orders.create({ data: { ordered_by: "E2E-MMS-Test", created_by: de, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", status: "Approved", operator_complaint: `${E2E_PREFIX} SRQ belt`, date_of_order: new Date("2026-12-20T00:00:00Z"), job_card_start_date: new Date("2026-12-20T00:00:00Z") } });
  await prisma.workOrderRequiredPart.create({ data: { work_order_id: wo.id, entry_type: "inventory", description: BELT, inventory_material_key: key, quantity_required: 4, unit_of_measure: "PCS" } });
  const pr = await prisma.parts_requests.create({ data: { work_order_id: wo.id, requested_by: de, created_by: de, status: "Requested", remarks: NEW_JOB_CARD_SHORTAGE_REMARKS, parts_request_items: { create: [{ description: BELT, inventory_material_key: key, quantity_requested: 3, unit: "PCS" }] } } });
  const general = await prisma.general_inventory_requests.create({ data: { purpose: "Workshop stock", status: "Pending", requested_by_id: de, items: { create: [{ material_name: BELT, inventory_material_key: key, quantity_requested: 10, unit: "PCS" }] } } });
  const form = `/store/parts-requests?genPreview=${general.id}&receive=1`;

  await open(page, DATA_ENTRY, form);
  await page.getByLabel("Received quantity in PCS").fill("10");
  await page.getByRole("dialog").locator('button[type="submit"]').click();
  await expect(page.getByText(/If it is for general stock, ask the Maintenance Manager to record it\./).first()).toBeVisible();
  await shot(page, "9-general-stock-data-entry");
  expect(await ledger()).toEqual(["RECEIVED 1"]);

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const manager = await context.newPage();
  await open(manager, MANAGER, form);
  await manager.getByLabel("Received quantity in PCS").fill("10");
  await manager.getByRole("dialog").locator('button[type="submit"]').dblclick();
  await expect.poll(ledger, { timeout: 15_000 }).toEqual(["RECEIVED 1", "RECEIVED 10"]);
  await manager.goto(`/store/parts-requests/${pr.id}`);
  await expect(manager.getByText(/Everything on this request is already in stock\./)).toBeVisible();
  await manager.getByText(/Everything on this request is already in stock\./).scrollIntoViewIfNeeded();
  await shot(manager, "10-general-stock-manager-request");
  await context.close();

  await page.goto(`${PAGE}?status=all&q=${encodeURIComponent(E2E_PREFIX)}&card=${wo.id}`);
  await page.getByRole("button", { name: "Process Materials" }).first().click();
  await page.getByRole("button", { name: "Confirm & Process Materials" }).click();
  await expect.poll(ledger, { timeout: 15_000 }).toEqual(["RECEIVED 1", "RECEIVED 10", "ISSUED 4"]);
  expect((await prisma.parts_requests.findUniqueOrThrow({ where: { id: pr.id } })).status).toBe("Issued");
});
