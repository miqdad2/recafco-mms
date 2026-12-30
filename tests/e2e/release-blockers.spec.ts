import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — the Issue and Receive screens: Add & Issue for a material that
 * is not on the Job Card, a Job Card closed while the form is open, and a save
 * whose answer never arrives. DISPOSABLE local database only (*_test). Set
 * SHOTS to a folder to keep screenshots.
 */

const prisma = new PrismaClient();
const EXTRA = `${E2E_PREFIX} RB EXTRA`;
const LOST = `${E2E_PREFIX} RB LOST`;
const ACTION = "**/store/offline-inventory/**";
let card: { id: string; number: string };

test.describe.configure({ mode: "serial" });

const moves = async (name: string) => (await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: name, deleted_at: null }, orderBy: { created_at: "asc" } })).map((m) => `${m.movement_type} ${Number(m.quantity)}`);
const lines = async () => (await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: card.id } })).map((l) => [l.description, Number(l.quantity_required)]);
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/rb-${name}.png`, fullPage: true });
};
async function openIssue(page: Page, name: string, qty: string, workOrder?: string) {
  await page.goto(`/store/offline-inventory/issue${workOrder ? `?workOrder=${workOrder}` : ""}`);
  await page.locator("#i-material").selectOption({ label: await page.locator("#i-material option", { hasText: name }).first().innerText() });
  await page.locator("#i-qty").fill(qty);
  await page.locator("#i-to").fill("E2E release blockers");
}
/** The next save reaches the server, but its answer is lost on the way back. */
async function loseNextAnswer(page: Page) {
  await page.route(ACTION, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch();
    await route.abort("connectionreset");
    await page.unroute(ACTION);
  });
}

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards and stock: use a disposable *_test database.");
  const de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  for (const name of [EXTRA, LOST]) await prisma.offline_inventory_movements.create({ data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: name, category: "Other", quantity: 50, unit: "PCS", unit_cost: 9, total_cost: 450, created_by: de } });
  const wo = await prisma.work_orders.create({ data: { ordered_by: "E2E-MMS-Test", created_by: de, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", status: "In Progress", operator_complaint: `${E2E_PREFIX} RB`, date_of_order: new Date("2026-12-20T00:00:00Z"), job_card_start_date: new Date("2026-12-20T00:00:00Z") } });
  card = { id: wo.id, number: (await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).work_order_number! };
});
test.afterAll(async () => prisma.$disconnect());
test.beforeEach(async ({ page }) => {
  await installCriticalPopupHandler(page);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
});

test("1. a material that is not on the Job Card: nothing is issued until Add & Issue", async ({ page }) => {
  await openIssue(page, EXTRA, "3", card.id);
  await page.getByRole("button", { name: "Issue Material", exact: true }).click();
  await expect(page.getByText(`This material is not on the material list of ${card.number}.`)).toBeVisible();
  await expect(page.locator("#i-qty")).toHaveValue("3");
  expect([await moves(EXTRA), await lines()]).toEqual([["RECEIVED 50"], []]);
  await shot(page, "1-add-and-issue");
  await page.getByRole("button", { name: "Add & Issue", exact: true }).click();
  await page.waitForURL(/success=material-issued/, { timeout: 20_000 });
  expect([await moves(EXTRA), await lines()]).toEqual([["RECEIVED 50", "ISSUED 3"], [[EXTRA, 3]]]);
});

test("2. the answer of a save is lost: the same form sent again is saved once, for Issue and Receive", async ({ page }) => {
  await openIssue(page, LOST, "5");
  await loseNextAnswer(page);
  await page.locator('form button[type="submit"]').first().click();
  await expect(page.getByText("they will not be saved twice")).toBeVisible();
  expect(await moves(LOST)).toEqual(["RECEIVED 50", "ISSUED 5"]);
  await shot(page, "2-lost-answer");
  await page.locator('form button[type="submit"]').first().click();
  await page.waitForURL(/success=material-issued/, { timeout: 20_000 });
  expect(await moves(LOST)).toEqual(["RECEIVED 50", "ISSUED 5"]);

  const fillReceipt = async () => {
    await page.locator("#r-material").selectOption({ label: await page.locator("#r-material option", { hasText: LOST }).first().innerText() });
    await page.locator("#r-qty").fill("7");
  };
  await page.goto("/store/offline-inventory/receive");
  await fillReceipt();
  await loseNextAnswer(page);
  await page.locator('form button[type="submit"]').first().click();
  await expect(page.getByText("they will not be saved twice")).toBeVisible();
  await fillReceipt();
  await page.locator('form button[type="submit"]').first().click();
  await page.waitForURL(/success=material-received/, { timeout: 20_000 });
  expect(await moves(LOST)).toEqual(["RECEIVED 50", "ISSUED 5", "RECEIVED 7"]);
});

test("3. the Job Card is closed while the form is open: the old page is refused, and the card is no longer offered", async ({ page }) => {
  await openIssue(page, LOST, "1", card.id);
  await prisma.work_orders.update({ where: { id: card.id }, data: { status: "Closed" } });
  await page.locator('form button[type="submit"]').first().click();
  await expect(page.getByText(/is closed\. Nothing was saved/)).toBeVisible();
  expect(await moves(LOST)).toEqual(["RECEIVED 50", "ISSUED 5", "RECEIVED 7"]);
  await shot(page, "3-closed");
  for (const screen of ["issue", "receive"]) {
    await page.goto(`/store/offline-inventory/${screen}`);
    await expect(page.locator("option", { hasText: card.number })).toHaveCount(0);
  }
});

test("4. the printed closed Job Card shows the material and its full cost", async ({ page }) => {
  await prisma.work_orders.update({ where: { id: card.id }, data: { status: "Closed" } });
  await page.context().clearCookies();
  await login(page, MANAGER.email, MANAGER.password);
  await page.goto(`/maintenance/work-orders/${card.id}/print`);
  await expect(page.getByText(EXTRA).first()).toBeVisible();
  await expect(page.getByText(/27\.000/).first()).toBeVisible();
  await shot(page, "4-print");
});
