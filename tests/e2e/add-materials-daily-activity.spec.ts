import { test, expect, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_ORDERED_BY_MARKER, E2E_PREFIX, FIXTURE_ASSET_CODE, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — Add Materials on an ordinary open Job Card, e.g.
 * REC/MD/MECH/JOB/0036: created without workers or materials, two workers
 * assigned afterwards, work Not Started. As the standard Data Entry account.
 * DISPOSABLE local database only (*_test). Set SHOTS to keep screenshots.
 */

const prisma = new PrismaClient();
const BELT = `${E2E_PREFIX} V Belt B52`;
const PAGE = "/maintenance/daily-activity";
type Cookies = Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["cookies"]>>;
let cookies: Cookies | null = null;
let cardId = "";
let cardNumber = "";
let de = "";

test.describe.configure({ mode: "serial" });

async function open(page: Page, url: string) {
  await installCriticalPopupHandler(page);
  if (!cookies) {
    await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
    cookies = await page.context().cookies();
  } else await page.context().addCookies(cookies);
  await page.goto(url);
}
const shot = async (page: Page, name: string, fullPage = false) => {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage });
};
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const inventorySearch = (page: Page) => page.getByRole("combobox", { name: "Add from Inventory" });
const row = (page: Page, number: string) => page.locator("button[aria-pressed]").filter({ hasText: number });
const panel = (page: Page) => page.locator("#daily-activity-panel");
const lines = async (id: string) =>
  (await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: id }, orderBy: { created_at: "asc" } })).map((l) => `${l.entry_type} ${l.description} ${Number(l.quantity_required)} ${l.unit_of_measure}`);
/** Work status, workers, hours, stock and requests: none of it may change when materials are saved. */
const untouched = async (id: string) =>
  JSON.stringify({
    status: (await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status,
    team: await prisma.workOrderWorkerAssignment.findMany({ where: { work_order_id: id }, orderBy: { id: "asc" } }),
    sessions: await prisma.workOrderWorkSession.findMany({ where: { work_order_id: id }, orderBy: { id: "asc" } }),
    stock: await prisma.offline_inventory_movements.count(),
    requests: await prisma.parts_requests.count(),
    closures: await prisma.approvals.count({ where: { work_order_id: id } }),
  });
async function card(status = "Approved") {
  const wo = await prisma.work_orders.create({
    data: { ordered_by: E2E_ORDERED_BY_MARKER, created_by: de, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status, operator_complaint: "Belt noise", date_of_order: new Date("2026-12-20T00:00:00Z") },
  });
  return { id: wo.id, number: (await prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id } })).work_order_number! };
}

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards and stock: use a disposable *_test database.");
  de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: BELT, category: "Other", quantity: 5, unit: "PCS", created_by: de, created_at: new Date(Date.now() - 86_400_000) },
  });
});
test.afterAll(() => prisma.$disconnect());

test("1. Job Card without workers or materials; two workers assigned afterwards", async ({ page }) => {
  await open(page, `${PAGE}?new_job_card=1`);
  const wizard = page.locator('div[role="dialog"][aria-labelledby="new-job-card-heading"]');
  const next = () => wizard.getByRole("button", { name: "Next" }).click();
  await wizard.getByLabel("Search assets, vehicles, and machines").fill(FIXTURE_ASSET_CODE);
  await wizard.getByRole("button", { name: new RegExp(FIXTURE_ASSET_CODE) }).first().click();
  await next();
  await wizard.locator('input[name="ordered_by"]').fill(E2E_ORDERED_BY_MARKER);
  await wizard.locator('input[name="operator_complaint"], textarea[name="operator_complaint"]').fill(`Belt replacement ${E2E_PREFIX}`);
  await wizard.locator('input[name="maintenance_type"][value="Repair"]').check({ force: true });
  await next();
  await wizard.locator('input[name="worker_type"][value="Mechanical"]').check({ force: true });
  await next();
  await next();
  await next();
  await wizard.getByRole("button", { name: "Create Job Card", exact: true }).click();
  await expect(page.getByText("Job Card Created Successfully")).toBeVisible({ timeout: 20_000 });
  const created = await prisma.work_orders.findFirstOrThrow({ where: { operator_complaint: `Belt replacement ${E2E_PREFIX}` } });
  cardId = created.id;
  cardNumber = created.work_order_number!;
  expect(cardNumber).toContain("/MECH/JOB/");

  await page.goto(PAGE);
  await row(page, cardNumber).click();
  // Before any worker is assigned, Add Materials already opens the editor.
  await expect(panel(page).getByRole("link", { name: "Add Materials" })).toHaveAttribute("href", new RegExp(`/work-orders/${cardId}/edit\\?tab=materials`));
  await panel(page).getByRole("button", { name: "Assign Workers" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").nth(0).check();
  await dialog.getByRole("checkbox").nth(1).check();
  await dialog.getByRole("button", { name: "Save Assignment" }).click();
  await expect.poll(() => prisma.workOrderWorkerAssignment.count({ where: { work_order_id: cardId, status: "active" } })).toBe(2);
});

test("2. Needs My Action > Add Materials opens this card's Materials editor; Cancel changes nothing", async ({ page }) => {
  await open(page, `${PAGE}?status=needs-action&team=Mechanical`);
  await row(page, cardNumber).click();
  await expect(panel(page).getByText("No materials added", { exact: true }).first()).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "Not Required" })).toBeVisible();
  await expect(panel(page).getByRole("link", { name: "Request Materials for This Job" })).toHaveAttribute("href", `/store/parts-requests/new?repair_order_id=${cardId}`);
  await shot(page, "1-daily-activity-add-materials");
  const before = await untouched(cardId);
  await panel(page).getByRole("link", { name: "Add Materials" }).click();
  await expect(page).toHaveURL(new RegExp(`/maintenance/work-orders/${cardId}/edit\\?tab=materials`));
  await expect(page.getByText(cardNumber, { exact: true })).toBeVisible();
  await expect(inventorySearch(page)).toBeEnabled();
  for (const name of ["Browse Inventory", "Add Manual Material", "Add Outside Service"]) await expect(button(page, name)).toBeEnabled();
  await expect(page.getByText("Save Changes updates the Job Card. To issue or receive stock, use Process Materials.")).toBeVisible();
  await shot(page, "2-materials-editor");

  await button(page, "Add Manual Material").click();
  await page.getByLabel("Material or service 1").fill("Not saved");
  await button(page, "Cancel Edit").click();
  await button(page, "Discard Changes").click();
  await expect(page).toHaveURL(new RegExp(`daily-activity\\?status=needs-action&team=Mechanical&card=${cardId}`));
  await expect(row(page, cardNumber)).toHaveAttribute("aria-pressed", "true");
  expect(await lines(cardId)).toEqual([]);
  expect(await untouched(cardId)).toBe(before);
});

test("3. Inventory + manual saved with a double click; back on the same card and filter; still there after reload", async ({ page }) => {
  await open(page, `${PAGE}?status=needs-action&team=Mechanical&card=${cardId}`);
  const before = await untouched(cardId);
  await panel(page).getByRole("link", { name: "Add Materials" }).click();
  await button(page, "Browse Inventory").click();
  const picker = page.getByRole("dialog", { name: "Select Material from Inventory" });
  await picker.getByRole("searchbox").fill(BELT);
  await expect(picker.getByText("5 PCS")).toBeVisible();
  await shot(page, "3-inventory-picker");
  await picker.getByRole("button", { name: `Select ${BELT}, PCS` }).click();
  const quantity = page.getByLabel(`Quantity for ${BELT}`);
  await quantity.fill("9");
  await expect(page.getByText(/Not enough in stock: 5 PCS available, 9 PCS needed/)).toBeVisible();
  await quantity.fill("2");
  await expect(page.getByText(/PCS needed/)).toHaveCount(0);
  await expect(page.getByText("5 PCS", { exact: true })).toBeVisible();
  await button(page, "Add Manual Material").click();
  await page.getByLabel("Material or service 2").fill("Hose clamp");
  await page.getByLabel("Quantity for Hose clamp").fill("3");
  await shot(page, "4-materials-entered");
  await page.getByRole("button", { name: "Save Changes" }).dblclick();
  await expect(page).toHaveURL(new RegExp(`daily-activity\\?status=needs-action&team=Mechanical&card=${cardId}`), { timeout: 20_000 });
  await expect(row(page, cardNumber)).toHaveAttribute("aria-pressed", "true");
  // Both saved lines are named on the card.
  await expect(panel(page).getByText(BELT)).toBeVisible();
  await expect(panel(page).getByText("Hose clamp")).toBeVisible();
  await expect(panel(page).getByText("3 PCS · Manual entry, not from stock")).toBeVisible();
  await expect(panel(page).getByText(/Required 2 · Issued 0 · Remaining 2/)).toBeVisible();
  await shot(page, "5-back-on-daily-activity");
  await panel(page).getByText("Hose clamp").scrollIntoViewIfNeeded();
  await shot(page, "5b-saved-lines");
  expect(await lines(cardId)).toEqual([`inventory ${BELT} 2 PCS`, "manual Hose clamp 3 PCS"]);
  expect(await untouched(cardId)).toBe(before);

  await page.reload();
  await expect(row(page, cardNumber)).toHaveAttribute("aria-pressed", "true");
  await panel(page).getByRole("link", { name: "Add or Change Materials" }).click();
  await expect(page.getByLabel(`Quantity for ${BELT}`)).toHaveValue("2");
  await expect(page.getByLabel("Quantity for Hose clamp")).toHaveValue("3");
});

test("4. Not Required by mistake, work running, open and returned requests, waiting and closed cards", async ({ page }) => {
  const worker = await prisma.workerProfile.findFirstOrThrow({ where: { is_active: true } });
  const mistaken = await card();
  await prisma.jobCardRequirementConfirmation.create({ data: { work_order_id: mistaken.id, requirement: "materials", confirmed_by: de } });
  const running = await card("In Progress");
  const a = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: running.id, worker_id: worker.id, worker_role: "Technician", hourly_rate_snapshot: 2, status: "active", assigned_by: de } });
  await prisma.workOrderWorkSession.create({ data: { work_order_id: running.id, worker_assignment_id: a.id, worker_id: worker.id, started_at: new Date(Date.now() - 60_000), status: "Active", hourly_rate_snapshot: 2, entered_by: de } });

  for (const [c, name] of [[mistaken, "Add Materials"], [running, "Add Materials"]] as const) {
    await open(page, `${PAGE}?status=all&card=${c.id}`);
    await panel(page).getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/work-orders/${c.id}/edit\\?tab=materials`));
    await button(page, "Add Manual Material").click();
    await page.getByLabel("Material or service 1").fill("Grease");
    await page.getByRole("button", { name: "Save Changes" }).click();
    await expect(page).toHaveURL(new RegExp(`daily-activity\\?status=all&card=${c.id}`), { timeout: 20_000 });
    expect(await lines(c.id)).toEqual(["manual Grease 1 PCS"]);
  }
  expect(await prisma.workOrderWorkSession.count({ where: { work_order_id: running.id, status: "Active" } })).toBe(1);

  const requested = await card();
  const request = await prisma.parts_requests.create({ data: { work_order_id: requested.id, requested_by: de, created_by: de, status: "Approved", parts_request_items: { create: [{ description: `${BELT} special`, quantity_requested: 1, unit: "PCS" }] } } });
  const number = (await prisma.parts_requests.findUniqueOrThrow({ where: { id: request.id } })).parts_request_number!;
  await page.goto(`${PAGE}?status=all&card=${requested.id}`);
  await expect(panel(page).getByRole("link", { name: number })).toBeVisible();
  await expect(panel(page).getByText("Next:", { exact: false })).toBeVisible();
  await expect(panel(page).getByRole("link", { name: "Request Materials for This Job" })).toHaveCount(0);
  await panel(page).getByRole("link", { name: number }).scrollIntoViewIfNeeded();
  await shot(page, "6-open-request");
  await panel(page).getByRole("link", { name: "Add or Change Materials" }).click();
  await expect(inventorySearch(page)).toBeDisabled();
  await expect(button(page, "Browse Inventory")).toBeDisabled();
  await expect(page.getByText(/is approved\. Ask your Manager to return it for correction/).first()).toBeVisible();
  await shot(page, "7-open-request-editor");
  // Returned by the Manager: the list opens again, on the same request.
  await prisma.parts_requests.update({ where: { id: request.id }, data: { status: "Requested" } });
  await prisma.audit_logs.create({ data: { actor_id: de, action: "parts_request.returned_for_correction", entity_type: "parts_request", entity_id: request.id, summary: "test", metadata: { reason: "Wrong material" } } });
  await page.reload();
  await expect(inventorySearch(page)).toBeEnabled();
  await expect(page.getByText(/The returned request is corrected with these materials/)).toBeVisible();

  for (const status of ["Closure Requested", "Closed"]) {
    const c = await card(status);
    await page.goto(`${PAGE}?status=${status === "Closed" ? "closed" : "waiting-approval"}&card=${c.id}`);
    await expect(panel(page).getByRole("link", { name: c.number })).toBeVisible();
    await expect(panel(page).getByRole("link", { name: /Add .*Materials|Request Materials/ })).toHaveCount(0);
    await page.goto(`/maintenance/work-orders/${c.id}/edit?tab=materials&from=daily-activity`);
    await expect(page).not.toHaveURL(/\/edit/);
  }
});

test("5. phone: the editor and Daily Activity fit; the general Materials Request is unchanged", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, `${PAGE}?status=all&card=${cardId}`);
  await expect(panel(page).getByRole("link", { name: "Add or Change Materials" })).toBeVisible();
  await panel(page).getByRole("link", { name: "Add or Change Materials" }).click();
  await expect(inventorySearch(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await shot(page, "8-phone-editor");
  // The general request for store stock is still its own form.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/store/parts-requests/new");
  await expect(page.getByText("No Job Card required.", { exact: false })).toBeVisible();
});
