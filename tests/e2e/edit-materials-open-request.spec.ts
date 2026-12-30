import { test, expect, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — Edit Materials on an open Job Card while its Materials Request
 * is open (the case of JOB/0020 with PR/0039): waiting for approval, approved,
 * returned, and with stock already issued. DISPOSABLE local database only
 * (*_test). Set SHOTS to a folder to keep screenshots.
 */

const prisma = new PrismaClient();
const RADIATOR = `${E2E_PREFIX} AC ENGINE RADIATOR (LEYLAND BUS 2017)`;
const HOSE = `${E2E_PREFIX} Radiator hose`;
const PAGE = "/maintenance/daily-activity";
type Cookies = Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["cookies"]>>;
const cookies = new Map<string, Cookies>();

test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1440, height: 900 } });
let card = { id: "", number: "" };
let request = { id: "", short: "" };
let issuedCard = "";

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
const panel = (page: Page) => page.locator("section").filter({ hasText: "Selected Job Card" }).first();
const daily = (id = card.id) => `${PAGE}?status=all&q=${encodeURIComponent(E2E_PREFIX)}&card=${id}`;
const editor = (id = card.id) => `/maintenance/work-orders/${id}/edit?tab=materials`;
const notice = (page: Page) => page.locator("#open-request-notice");
const items = async () => (await prisma.parts_request_items.findMany({ where: { parts_request_id: request.id }, orderBy: { created_at: "asc" } })).map((i) => `${i.description} ${Number(i.quantity_requested)} ${i.unit}`);
const lines = async (id = card.id) => (await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: id }, orderBy: { created_at: "asc" } })).map((l) => `${l.description} ${Number(l.quantity_required)} ${l.unit_of_measure}`);
const status = async () => (await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } })).status;
const ledger = () => prisma.offline_inventory_movements.count({ where: { manual_material_name: { startsWith: E2E_PREFIX } } });

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards and stock: use a disposable *_test database.");
  const de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  const move = (movement_type: string, name: string, unit: string, quantity: number, work_order_id: string | null = null) =>
    prisma.offline_inventory_movements.create({ data: { movement_type, movement_date: new Date(), manual_material_name: name, quantity, unit, related_work_order_id: work_order_id, created_by: de } });
  const newCard = (complaint: string) =>
    prisma.work_orders.create({ data: { ordered_by: "E2E-MMS-Test", created_by: de, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", status: "Approved", operator_complaint: `${E2E_PREFIX} ${complaint}`, date_of_order: new Date("2026-12-20T00:00:00Z"), job_card_start_date: new Date("2026-12-20T00:00:00Z") } });
  const need = (work_order_id: string, name: string, unit: string, quantity: number) =>
    prisma.workOrderRequiredPart.create({ data: { work_order_id, entry_type: "inventory", description: name, inventory_material_key: `manual:${name.toLowerCase()}|${unit.toLowerCase()}`, quantity_required: quantity, unit_of_measure: unit } });
  // The other card used up the only radiator; 3 of 5 hoses were issued to it.
  const other = await newCard("Hose leaking");
  issuedCard = other.id;
  await move("RECEIVED", RADIATOR, "SET", 1);
  await move("ISSUED", RADIATOR, "SET", 1);
  await move("RECEIVED", HOSE, "PCS", 3);
  await move("ISSUED", HOSE, "PCS", 3, other.id);
  await need(other.id, HOSE, "PCS", 5);
  // JOB/0020 and PR/0039, when those numbers are free in this database.
  const wo = await newCard("Bus overheating");
  const free = !(await prisma.work_orders.findFirst({ where: { work_order_number: "REC/MD/AUTO/JOB/0020" } }));
  if (free) await prisma.work_orders.update({ where: { id: wo.id }, data: { work_order_number: "REC/MD/AUTO/JOB/0020" } });
  await need(wo.id, RADIATOR, "SET", 1);
  const pr = await prisma.parts_requests.create({ data: { work_order_id: wo.id, requested_by: de, created_by: de, status: "Requested", parts_request_items: { create: [{ description: RADIATOR, quantity_requested: 1, unit: "SET", inventory_material_key: `manual:${RADIATOR.toLowerCase()}|set` }] } } });
  if (!(await prisma.parts_requests.findFirst({ where: { parts_request_number: "REC/STORE/PR/0039" } }))) await prisma.parts_requests.update({ where: { id: pr.id }, data: { parts_request_number: "REC/STORE/PR/0039" } });
  card = { id: wo.id, number: (await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).work_order_number! };
  request = { id: pr.id, short: (await prisma.parts_requests.findUniqueOrThrow({ where: { id: pr.id } })).parts_request_number!.split("/").slice(-2).join("/") };
});
test.afterAll(async () => {
  // Give the borrowed numbers back: the number counters reach them later.
  if (card.id) await prisma.work_orders.update({ where: { id: card.id }, data: { work_order_number: `${E2E_PREFIX}/JOB` } });
  if (request.id) await prisma.parts_requests.update({ where: { id: request.id }, data: { parts_request_number: `${E2E_PREFIX}/PR` } });
  await prisma.$disconnect();
});

test("1. Data Entry, waiting for approval: Edit Materials, one message, saved to the same request, back to the same card and filters", async ({ page }) => {
  await open(page, DATA_ENTRY, daily());
  await expect(panel(page).getByRole("link", { name: card.number })).toBeVisible();
  await expect(panel(page).getByRole("link", { name: "Edit Materials" })).toHaveCount(1);
  await expect(panel(page).getByRole("link", { name: "Add Materials", exact: true })).toHaveCount(0);
  await expect(panel(page).getByText("Waiting for Manager approval")).toHaveCount(1);
  await expect(panel(page).getByText(/is waiting for the Manager's approval/)).toHaveCount(1);
  await shot(page, "1-daily-activity-edit-materials");

  // Cancel changes nothing and comes back.
  await panel(page).getByRole("link", { name: "Edit Materials" }).click();
  await expect(page).toHaveURL(new RegExp(`/work-orders/${card.id}/edit\\?tab=materials`));
  await page.getByRole("button", { name: "Cancel Edit" }).click();
  await expect(page).toHaveURL(new RegExp(`daily-activity\\?.*q=${E2E_PREFIX}.*card=${card.id}`));

  const before = await ledger();
  await panel(page).getByRole("link", { name: "Edit Materials" }).click();
  await expect(notice(page)).toContainText(`${request.short} · Waiting for Manager approval`);
  await expect(notice(page)).toContainText("You can change the materials here. Saving also updates this request");
  await expect(page.getByRole("combobox", { name: "Add from Inventory" })).toBeEnabled();
  await expect(button(page, "Add Manual Material")).toBeEnabled();
  await expect(button(page, "Add Outside Service")).toBeEnabled();
  await expect(button(page, `Remove ${RADIATOR}`)).toBeEnabled();
  await page.getByLabel(`Quantity for ${RADIATOR}`).fill("2");
  await shot(page, "2-waiting-materials-editable");
  await button(page, "Save Changes").dblclick();
  await expect(page).toHaveURL(new RegExp(`daily-activity\\?.*q=${E2E_PREFIX}.*card=${card.id}`), { timeout: 20_000 });
  expect([await lines(), await items(), await status()]).toEqual([[`${RADIATOR} 2 SET`], [`${RADIATOR} 2 SET`], "Requested"]);
  expect(await prisma.parts_requests.count({ where: { work_order_id: card.id } })).toBe(1);
  expect(await prisma.audit_logs.count({ where: { entity_id: request.id, action: "parts_request.changed_with_job_card" } })).toBe(1);
  expect(await ledger()).toBe(before);
});

test("2. Removing the last requested item is refused in place, with what was typed kept", async ({ page }) => {
  await open(page, DATA_ENTRY, editor());
  await button(page, `Remove ${RADIATOR}`).click();
  await button(page, "Save Changes").click();
  await expect(page.getByRole("alert").filter({ hasText: "nothing left to ask for" })).toContainText("cannot be cancelled in the system yet");
  await shot(page, "3-last-item-refused");
  expect(await items()).toEqual([`${RADIATOR} 2 SET`]);
});

test("3. The Manager cannot approve quantities changed after the page was opened", async ({ page, browser }) => {
  await open(page, MANAGER, `/store/parts-requests/${request.id}`);
  await expect(button(page, "Approve")).toBeVisible();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, baseURL: test.info().project.use.baseURL });
  const de = await ctx.newPage();
  await open(de, DATA_ENTRY, editor());
  await de.getByLabel(`Quantity for ${RADIATOR}`).fill("1");
  await button(de, "Save Changes").click();
  await expect.poll(items).toEqual([`${RADIATOR} 1 SET`]);
  await ctx.close();
  await button(page, "Approve").click();
  await expect(page.getByText(/was changed\. Open it, check the latest materials, then approve it/).first()).toBeVisible();
  expect(await status()).toBe("Requested");
  await shot(page, "4-manager-outdated-approval-refused");
  await page.goto(`/store/parts-requests/${request.id}`);
  await expect(page.getByText("Request changed with the Job Card").first()).toBeVisible();
  await button(page, "Approve").click();
  await expect.poll(status).toBe("Approved");
});

test("4. Approved: visibly read-only for Data Entry, one explanation; manual entries still work", async ({ page }) => {
  await open(page, DATA_ENTRY, editor());
  await expect(notice(page)).toContainText(`${request.short} · Approved`);
  await expect(page.getByText(/Ask your Manager to return it for correction/)).toHaveCount(1);
  await expect(page.getByLabel(`Quantity for ${RADIATOR}`)).toHaveCount(0);
  await expect(page.locator("[data-locked-quantity]")).toContainText("1");
  await expect(button(page, `Remove ${RADIATOR}`)).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Add from Inventory" })).toBeDisabled();
  await expect(button(page, "Add Manual Material")).toBeEnabled();
  await expect(button(page, "Return Request for Correction")).toHaveCount(0);
  await shot(page, "5-approved-data-entry-locked");
});

test("5. The Manager returns it from the Materials tab: the list opens, nothing typed is lost", async ({ page }) => {
  await open(page, MANAGER, editor());
  await expect(notice(page)).toContainText("return this request for correction");
  await button(page, "Add Outside Service").click();
  await page.getByLabel("Material or service 2").fill("Radiator pressure test");
  await notice(page).getByRole("button", { name: "Return Request for Correction" }).click();
  const dialog = page.getByRole("dialog", { name: "Return Request for Correction" });
  await dialog.getByRole("button", { name: "Return Request" }).click();
  await expect(dialog, "a reason is required").toBeVisible();
  await dialog.getByLabel(/What needs to be corrected/).fill("Two radiators are needed.");
  await shot(page, "6-manager-return-from-materials");
  await dialog.getByRole("button", { name: "Return Request" }).dblclick();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toContainText("Returned for correction");
  await expect(page).toHaveURL(/\/edit\?tab=materials/);
  await expect(page.getByLabel("Material or service 2")).toHaveValue("Radiator pressure test");
  await expect(page.getByLabel(`Quantity for ${RADIATOR}`)).toBeEditable();
  expect(await status()).toBe("Requested");
  expect(await lines()).toEqual([`${RADIATOR} 1 SET`]);
  expect(await prisma.audit_logs.count({ where: { entity_id: request.id, action: "parts_request.returned_for_correction" } })).toBe(1);
});

test("6. Data Entry corrects the same request and the Manager approves it again", async ({ page }) => {
  await open(page, DATA_ENTRY, daily());
  await expect(panel(page).getByRole("link", { name: "Correct Job Card" }).first()).toBeVisible();
  await page.goto(editor());
  await page.getByLabel(`Quantity for ${RADIATOR}`).fill("2");
  await shot(page, "7-returned-corrected");
  await button(page, "Save Changes").click();
  await expect.poll(items).toEqual([`${RADIATOR} 2 SET`]);
  await expect(page).not.toHaveURL(/\/edit/);
  await page.context().clearCookies();
  await open(page, MANAGER, `/store/parts-requests/${request.id}`);
  await button(page, "Approve").click();
  await expect.poll(status).toBe("Approved");
  expect(await prisma.parts_requests.count({ where: { work_order_id: card.id } })).toBe(1);
});

test("7. 5 required, 3 issued: 2 explains the issued piece, 4 saves with 1 remaining and the same stock", async ({ page }) => {
  await open(page, DATA_ENTRY, editor(issuedCard));
  const before = await ledger();
  const qty = page.getByLabel(`Quantity for ${HOSE}`);
  await expect(page.getByText("3 PCS issued, 2 PCS remaining", { exact: false })).toBeVisible();
  await expect(button(page, `Remove ${HOSE}`)).toHaveCount(0);
  await qty.fill("2");
  await expect(page.getByRole("alert").filter({ hasText: "1 issued PCS must be accounted for first" })).toBeVisible();
  await shot(page, "8-below-issued");
  await button(page, "Save Changes").click();
  await expect(page.getByText(/Nothing was saved\. Your changes are still in the form/)).toBeVisible();
  expect(await lines(issuedCard)).toEqual([`${HOSE} 5 PCS`]);
  await qty.fill("4");
  await expect(page.getByText("3 PCS issued, 1 PCS remaining", { exact: false })).toBeVisible();
  await shot(page, "9-one-remaining");
  await button(page, "Save Changes").click();
  await expect.poll(() => lines(issuedCard)).toEqual([`${HOSE} 4 PCS`]);
  expect(await ledger()).toBe(before);
});

test("8. Partly received: the reason is on the locked line once, another line is editable", async ({ page }) => {
  // 1 of 2 delivered on the first card's request (receiving itself is covered by the integration tests).
  const de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  const item = await prisma.parts_request_items.findFirstOrThrow({ where: { parts_request_id: request.id } });
  await prisma.offline_inventory_movements.create({ data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: RADIATOR, quantity: 1, unit: "SET", related_work_order_id: card.id, parts_request_id: request.id, created_by: de } });
  await prisma.parts_request_items.update({ where: { id: item.id }, data: { issued_quantity: 1 } });
  await prisma.parts_requests.update({ where: { id: request.id }, data: { status: "Partially Issued" } });
  await prisma.workOrderRequiredPart.create({ data: { work_order_id: card.id, entry_type: "inventory", description: HOSE, inventory_material_key: `manual:${HOSE.toLowerCase()}|pcs`, quantity_required: 1, unit_of_measure: "PCS" } });
  await open(page, DATA_ENTRY, editor());
  await expect(notice(page)).toContainText(`${request.short} · Partly received`);
  await expect(page.getByText(/1 of 2 SET\)\. Receive the rest when it arrives, then use Process Materials/)).toHaveCount(1);
  await expect(page.locator("[data-locked-quantity]")).toHaveCount(1);
  await expect(button(page, "Return Request for Correction")).toHaveCount(0);
  await page.getByLabel(`Quantity for ${HOSE}`).fill("3");
  await button(page, "Save Changes").click();
  await expect.poll(() => lines()).toEqual([`${RADIATOR} 2 SET`, `${HOSE} 3 PCS`]);
  expect(await items()).toEqual([`${RADIATOR} 2 SET`]);
});

test("9. Phone: the card, the message and the locked line fit", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, DATA_ENTRY, daily());
  await panel(page).getByRole("link", { name: "Edit Materials" }).scrollIntoViewIfNeeded();
  await shot(page, "10-phone-daily-activity");
  await panel(page).getByRole("link", { name: "Edit Materials" }).click();
  await expect(notice(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await notice(page).scrollIntoViewIfNeeded();
  await shot(page, "11-phone-locked");
});
