import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_ORDERED_BY_MARKER, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — materials added later to an open Job Card: 1 PCS in stock,
 * 4 PCS needed. Data Entry issues the 1, requests the 3, the Manager approves,
 * deliveries are recorded on the request, the rest is issued.
 * DISPOSABLE local database only (*_test). Set SHOTS to keep screenshots.
 */

const prisma = new PrismaClient();
const HOSE = `${E2E_PREFIX} Brake Hose`;
const DAILY = "/maintenance/daily-activity";
let cardId = "";
let requestId = "";
let requestNumber = "";
type Role = typeof DATA_ENTRY | typeof MANAGER;
const cookies = new Map<string, Awaited<ReturnType<ReturnType<Page["context"]>["cookies"]>>>();

test.describe.configure({ mode: "serial" });

async function open(page: Page, url: string, as: Role = DATA_ENTRY) {
  await installCriticalPopupHandler(page);
  const saved = cookies.get(as.email);
  if (saved) await page.context().addCookies(saved);
  else {
    await login(page, as.email, as.password);
    cookies.set(as.email, await page.context().cookies());
  }
  await page.goto(url);
}
const shot = async (page: Page, name: string, fullPage = false) => {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage });
};
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const panel = (page: Page) => page.locator("#daily-activity-panel");
const moves = async () =>
  (await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: HOSE, deleted_at: null }, orderBy: { created_at: "asc" } })).map((m) => `${m.movement_type} ${Number(m.quantity)}`);
const requests = () => prisma.parts_requests.findMany({ where: { work_order_id: cardId }, include: { parts_request_items: true } });
const card = () => `${DAILY}?card=${cardId}`;
const processDialog = (page: Page) => page.getByRole("dialog").filter({ hasText: "Process Materials" });
async function issueNow(page: Page) {
  await open(page, card());
  await panel(page).getByRole("button", { name: "Process Materials" }).first().click();
  await processDialog(page).getByRole("button", { name: "Confirm & Process Materials" }).dblclick();
  await expect(processDialog(page)).toBeHidden({ timeout: 15_000 });
}
async function receive(page: Page, quantity: number) {
  await open(page, `/store/parts-requests/${requestId}`);
  await page.locator('input[type="number"]').first().fill(String(quantity));
  await page.getByRole("button", { name: "Receive Materials", exact: true }).dblclick();
}

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards and stock: use a disposable *_test database.");
  const de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  // Popups left unread by an earlier suite would cover the screens tested here.
  await prisma.notifications.updateMany({ where: { read_at: null }, data: { read_at: new Date(), is_read: true } });
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "OPENING_STOCK", movement_date: new Date(), manual_material_name: HOSE, category: "Other", quantity: 1, unit: "PCS", unit_cost: 5, total_cost: 5, created_by: de, created_at: new Date(Date.now() - 86_400_000) },
  });
  const wo = await prisma.work_orders.create({
    data: { ordered_by: E2E_ORDERED_BY_MARKER, created_by: de, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: "Approved", operator_complaint: "Brake hose leaking", date_of_order: new Date(), job_card_start_date: new Date() },
  });
  cardId = wo.id;
});
test.afterAll(() => prisma.$disconnect());

test("1. Saving 4 records the full need, says 1 in stock · 3 needed, and moves no stock", async ({ page }) => {
  await open(page, `/maintenance/work-orders/${cardId}/edit?tab=materials&from=daily-activity`);
  await button(page, "Add from Inventory").click();
  const picker = page.getByRole("dialog", { name: "Select Material from Inventory" });
  await picker.getByRole("searchbox").fill(HOSE);
  await picker.getByRole("button", { name: `Select ${HOSE}, PCS` }).click();
  await page.getByLabel(`Quantity for ${HOSE}`).fill("4");
  await expect(page.getByText(/1 in stock · 3 needed/)).toBeVisible();
  await shot(page, "1-edit-job-card");
  await page.getByRole("button", { name: "Save Changes" }).dblclick();
  await expect.poll(() => prisma.workOrderRequiredPart.count({ where: { work_order_id: cardId } })).toBe(1);
  expect(Number((await prisma.workOrderRequiredPart.findFirstOrThrow({ where: { work_order_id: cardId } })).quantity_required)).toBe(4);
  expect(await moves()).toEqual(["OPENING_STOCK 1"]);
  expect(await requests()).toHaveLength(0);
  await open(page, card());
  await expect(panel(page).getByText("1 in stock · 3 needed").first()).toBeVisible();
  await shot(page, "2-daily-activity");
});

test("2. Process Materials issues the 1 in stock once and receives nothing", async ({ page }) => {
  await open(page, card());
  await panel(page).getByRole("button", { name: "Process Materials" }).first().click();
  await expect(processDialog(page).getByText("Issue now: 1 PCS · 1 in stock · 3 needed")).toBeVisible();
  await expect(processDialog(page).getByRole("link", { name: "Request Materials for This Job" })).toBeVisible();
  await expect(processDialog(page).getByText(/receive qty|then issue/i)).toHaveCount(0);
  await shot(page, "3-process-materials");
  await processDialog(page).getByRole("button", { name: "Confirm & Process Materials" }).dblclick();
  await expect(processDialog(page)).toBeHidden({ timeout: 15_000 });
  await expect.poll(moves).toEqual(["OPENING_STOCK 1", "ISSUED 1"]);
  await expect(panel(page).getByRole("button", { name: "Process Materials" })).toHaveCount(0);
  await expect(panel(page).getByRole("button", { name: "Request Closure" })).toHaveCount(0);
  await expect(panel(page).getByText("0 in stock · 3 needed").first()).toBeVisible();
});

test("3. Request Materials for This Job opens with the 3 missing; a double click makes one request", async ({ page }) => {
  await open(page, card());
  await panel(page).getByRole("link", { name: "Request Materials for This Job" }).first().click();
  await expect(page).toHaveURL(new RegExp(`/store/parts-requests/new\\?repair_order_id=${cardId}`));
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByText("Filled in with what this Job Card is missing")).toBeVisible();
  await expect(page.locator('input[name="purchase_quantity_0"]')).toHaveValue("3");
  await shot(page, "4-request-prefilled");
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("button", { name: "Submit Materials Request" }).dblclick();
  await expect.poll(async () => (await requests()).length, { timeout: 20_000 }).toBe(1);
  const [request] = await requests();
  requestId = request.id;
  requestNumber = request.parts_request_number!;
  expect(request.status).toBe("Requested");
  expect(request.parts_request_items.map((i) => [i.description, Number(i.quantity_requested), i.unit])).toEqual([[HOSE, 3, "PCS"]]);
  // A second one is not offered while it is open.
  await open(page, `/store/parts-requests/new?repair_order_id=${cardId}`);
  await expect(page.getByRole("heading", { name: "This Job Card already has an open request" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: requestNumber }).filter({ visible: true })).toHaveCount(1);
  await shot(page, "5-already-open");
});

test("4. Before approval nothing can be received; Daily Activity says it waits for the Manager", async ({ page }) => {
  await open(page, `/store/parts-requests/${requestId}`);
  await expect(page.getByText("Waiting for Manager approval").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Receive Materials", exact: true })).toHaveCount(0);
  await shot(page, "6-waiting-for-approval");
  await open(page, card());
  await expect(panel(page).getByText(/waiting for the Manager's approval/i).first()).toBeVisible();
  await open(page, `/maintenance/work-orders/${cardId}`);
  await expect(page.getByText(/Receive Shortage/)).toHaveCount(0);
  await shot(page, "7-job-card-waiting", true);
});

test("5. The Manager approves: still no stock added", async ({ page }) => {
  await open(page, `/store/parts-requests/${requestId}`, MANAGER);
  await button(page, "Approve").click();
  await expect.poll(async () => (await requests())[0].status, { timeout: 15_000 }).toBe("Approved");
  expect(await moves()).toEqual(["OPENING_STOCK 1", "ISSUED 1"]);
});

test("6. Two deliveries (2, then 1): each counted once, the rest stays visible, closure waits", async ({ page }) => {
  await receive(page, 2);
  await expect.poll(moves, { timeout: 15_000 }).toEqual(["OPENING_STOCK 1", "ISSUED 1", "RECEIVED 2"]);
  await open(page, card());
  await expect(panel(page).getByText("2 in stock · 1 needed").first()).toBeVisible();
  await issueNow(page);
  await expect.poll(moves).toEqual(["OPENING_STOCK 1", "ISSUED 1", "RECEIVED 2", "ISSUED 2"]);
  await expect(panel(page).getByRole("button", { name: "Request Closure" })).toHaveCount(0);
  await receive(page, 1);
  await expect.poll(moves, { timeout: 15_000 }).toEqual(["OPENING_STOCK 1", "ISSUED 1", "RECEIVED 2", "ISSUED 2", "RECEIVED 1"]);
  await issueNow(page);
  await expect.poll(moves).toEqual(["OPENING_STOCK 1", "ISSUED 1", "RECEIVED 2", "ISSUED 2", "RECEIVED 1", "ISSUED 1"]);
  await expect(panel(page).getByText("Materials Completed").first()).toBeVisible();
  await expect(panel(page).getByText(/Required 4 items · Issued 4 · Remaining 0/).first()).toBeVisible();
  expect((await requests()).map((r) => r.status)).toEqual(["Issued"]);
  await shot(page, "8-completed");
});
