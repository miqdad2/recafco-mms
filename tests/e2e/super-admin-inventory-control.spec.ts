import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, MANAGER, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — what a Super Admin can do from Inventory Control > View, on the
 * reported case: REC/STORE/PR/0071 and REC/MD/AUTO/JOB/0007, a coded 0 Nos
 * record and an uncoded one with 30 PCS received, 15 issued, 15 left. The test
 * takes one receipt as accidental and the units as litres; it does not show
 * which production receipt was wrong.
 * DISPOSABLE local database only (*_test). Set SHOTS to keep screenshots.
 */

const prisma = new PrismaClient();
const ADMIN = { email: process.env.E2E_ADMIN_EMAIL ?? "superadmin@recafco.local", password: process.env.E2E_ADMIN_PASSWORD ?? "123456789" };
const NAME = "REFLECTING LIGHT (YELLOW COLOUR)";
const REQUEST = "REC/STORE/PR/0071";
const CARD = "REC/MD/AUTO/JOB/0007";
const key = (unit: string) => `manual:${NAME.toLowerCase()}|${unit.toLowerCase()}`;
const correctUrl = (unit: string) => `/store/offline-inventory/correct?material=${encodeURIComponent(key(unit))}`;
const ids = { card: "", request: "", accidental: "", issue: "" };
const cookies = new Map<string, Awaited<ReturnType<ReturnType<Page["context"]>["cookies"]>>>();

test.describe.configure({ mode: "serial", timeout: 60_000 });
test.use({ actionTimeout: 20_000 });

async function open(page: Page, url: string, as = ADMIN) {
  await installCriticalPopupHandler(page);
  const saved = cookies.get(as.email);
  if (saved) await page.context().addCookies(saved);
  else {
    await login(page, as.email, as.password);
    cookies.set(as.email, await page.context().cookies());
  }
  await page.goto(url);
}
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true });
};
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const current = (page: Page) => page.getByRole("region", { name: "Current figures" });
async function view(page: Page, unit: string, as = ADMIN) {
  await open(page, "/store/offline-inventory", as);
  await page.getByRole("tab", { name: /All Materials/ }).click();
  await page.locator("#sb-search").fill(NAME);
  await page.locator("tbody tr", { hasText: NAME }).filter({ has: page.getByRole("cell", { name: unit, exact: true }) }).getByRole("button", { name: "View" }).first().click();
  return page.getByRole("dialog").last();
}
async function saveCorrection(page: Page, reason: string) {
  await button(page, "Check Result").click();
  await expect(page.getByRole("heading", { name: "Before and after" })).toBeVisible({ timeout: 20_000 });
  await button(page, "Save Correction").click();
  await expect(page.getByText("Write why this is being corrected.")).toBeVisible();
  await page.getByLabel("Reason").fill(reason);
  // A double click must save once.
  await button(page, "Save Correction").dblclick();
  await expect(page.getByText("Inventory corrected").first()).toBeVisible({ timeout: 20_000 });
}
async function figures(page: Page, expected: Record<string, string>) {
  for (const [label, value] of Object.entries(expected)) await expect(current(page).locator("div", { has: page.getByText(label, { exact: true }) }).last()).toContainText(value);
}
const corrections = () => prisma.audit_logs.count({ where: { action: "offline_inventory.corrected", created_at: { gte: started } } });
const started = new Date();

async function freeNumbers() {
  await prisma.work_orders.updateMany({ where: { work_order_number: CARD }, data: { work_order_number: `${CARD}-MOVED-${Date.now()}` } });
  await prisma.parts_requests.updateMany({ where: { parts_request_number: REQUEST }, data: { parts_request_number: `${REQUEST}-MOVED-${Date.now()}` } });
}

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite corrects stock: use a disposable *_test database.");
  const de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  await prisma.notifications.updateMany({ where: { is_read: false }, data: { is_read: true } });
  // The copied test data already uses these numbers, or an earlier run did.
  await freeNumbers();
  // Earlier copies are found by name in any letter case, or by their Inventory link: a
  // request that keeps the link is part of this case and changes its results.
  const same = { equals: NAME, mode: "insensitive" as const };
  const linked = { startsWith: `manual:${NAME.toLowerCase()}|` };
  await prisma.offline_inventory_movements.updateMany({ where: { manual_material_name: same }, data: { manual_material_name: `EARLIER TEST RUN ${Date.now()}` } });
  const old = `EARLIER TEST RUN ${Date.now()}`;
  await prisma.workOrderRequiredPart.updateMany({ where: { OR: [{ description: same }, { inventory_material_key: linked }] }, data: { description: old, inventory_material_key: null } });
  await prisma.parts_request_items.updateMany({ where: { OR: [{ description: same }, { inventory_material_key: linked }] }, data: { description: old, inventory_material_key: null } });
  await prisma.inventory_material_settings.deleteMany({ where: { manual_material_name: same } });

  const day = new Date(new Date().toISOString().slice(0, 10));
  const move = (movement_type: string, unit: string, quantity: number, unit_cost: number | null, extra: Record<string, unknown> = {}) =>
    prisma.offline_inventory_movements.create({ data: { movement_type, movement_date: day, manual_material_name: NAME, category: "Other", unit, quantity, unit_cost, total_cost: unit_cost === null ? null : unit_cost * quantity, created_by: de, ...extra } });
  await move("OPENING_STOCK", "Nos", 0, null);
  await prisma.inventory_material_settings.create({ data: { manual_material_name: NAME, unit: "Nos", item_code: "AMSHV0828", created_by: de } });
  const wo = await prisma.work_orders.create({ data: { work_order_number: CARD, ordered_by: "E2E-MMS-Test", created_by: de, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", status: "Materials Issued", date_of_order: day, job_card_start_date: day } });
  await prisma.workOrderRequiredPart.create({ data: { work_order_id: wo.id, description: NAME, unit_of_measure: "PCS", quantity_required: 15, inventory_material_key: key("PCS"), created_by: de } });
  const pr = await prisma.parts_requests.create({ data: { parts_request_number: REQUEST, work_order_id: wo.id, status: "Issued", requested_by: de, created_by: de, parts_request_items: { create: { description: NAME, quantity_requested: 15, issued_quantity: 15, unit: "PCS" } } } });
  const link = { related_work_order_id: wo.id, parts_request_id: pr.id };
  await move("RECEIVED", "PCS", 15, 7, link);
  ids.accidental = (await move("RECEIVED", "PCS", 15, null, link)).id;
  ids.issue = (await move("ISSUED", "PCS", 15, null, { related_work_order_id: wo.id })).id;
  ids.card = wo.id;
  ids.request = pr.id;
});
// Give the two numbers back: the automatic counter will reach them.
test.afterAll(async () => {
  await freeNumbers();
  await prisma.$disconnect();
});

for (const [role, as] of [["Data Entry", DATA_ENTRY], ["Manager", MANAGER]] as const) {
  test(`${role}: no Correct Inventory and no Delete; the page itself refuses`, async ({ page }) => {
    const dialog = await view(page, "PCS", as);
    await expect(dialog.getByRole("link", { name: "View Full History" })).toBeVisible();
    await expect(dialog.getByRole("link", { name: "Correct Inventory" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Delete Material" })).toHaveCount(0);
    await page.goto(correctUrl("PCS"));
    await expect(page.getByText("Only a Super Admin can correct inventory.")).toBeVisible();
    await expect(button(page, "Check Result")).toHaveCount(0);
  });
}

test("Super Admin: View offers the actions; a blocked Delete leads to Correct Inventory", async ({ page }) => {
  const dialog = await view(page, "PCS");
  await expect(dialog.getByRole("button", { name: "Edit Material" })).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Correct Inventory" }).last()).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Correct Unit Cost" }).first()).toBeVisible({ timeout: 20_000 });
  await shot(page, "1-view");
  await dialog.getByRole("button", { name: "Delete Material" }).click();
  const removal = page.getByRole("dialog", { name: "Delete Material" });
  await expect(removal.getByText("Correct first", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
  await expect(removal.getByText(/15 PCS is still in stock\. If a receipt was entered by mistake, undo it/)).toBeVisible();
  await expect(removal.getByRole("button", { name: /^Confirm: Delete/ })).toHaveCount(0);
  await expect(removal.getByText(/issue or adjust/i)).toHaveCount(0);
  await shot(page, "2-delete-blocked");
  await removal.getByRole("link", { name: "Correct Inventory" }).click();
  await expect(page.getByRole("heading", { name: "Correct Inventory" })).toBeVisible();
  await figures(page, { Received: "30 PCS", Issued: "15 PCS", "In stock": "15 PCS", "Stock value": "105.000 KWD" });
  await expect(page.getByText("MMS cannot correct these yet", { exact: false })).toBeVisible();
});

test("Undo Mistaken Receipt: preview, reason, double click saved once, an old tab is refused", async ({ page, context }) => {
  await open(page, correctUrl("PCS"));
  const stale = await context.newPage();
  await stale.goto(correctUrl("PCS"));
  for (const p of [page, stale]) {
    await p.getByRole("button", { name: /Undo Mistaken Receipt/ }).click();
    await p.locator("label", { hasText: ids.accidental }).getByRole("radio").check();
  }
  await button(stale, "Check Result").click();
  await expect(stale.getByRole("heading", { name: "Before and after" })).toBeVisible({ timeout: 20_000 });
  await button(page, "Check Result").click();
  await expect(page.getByText(`Job Card ${CARD}`, { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(new RegExp(`^Request ${REQUEST}\\s*(Issued)?$`))).toBeVisible();
  await shot(page, "3-undo-preview");
  await button(page, "Change").click();
  await saveCorrection(page, "Entered twice, checked with the delivery note");
  await figures(page, { Received: "15 PCS", Issued: "15 PCS", "In stock": "0 PCS", "Stock value": "0.000 KWD" });
  await stale.getByLabel("Reason").fill("Second administrator");
  await button(stale, "Save Correction").click();
  await expect(stale.getByRole("alert").filter({ hasText: /already|changed/i }).first()).toBeVisible({ timeout: 20_000 });
  expect(await corrections()).toBe(1);
});

test("Correct Unit: PCS was a wrong label for litres", async ({ page }) => {
  await open(page, correctUrl("PCS"));
  await page.getByRole("button", { name: /^Correct Unit/ }).click();
  await page.getByLabel(/Correct stock unit/).selectOption("LITER");
  await button(page, "Check Result").click();
  await expect(page.getByText("Say what the saved PCS quantities mean.")).toBeVisible();
  await page.getByRole("radio", { name: /They were already in LITER/ }).check();
  await saveCorrection(page, "The delivery was in litres");
  await expect(page).toHaveURL(/liter/i);
  await figures(page, { Received: "15 LITER", Issued: "15 LITER", "In stock": "0 LITER" });
});

test("Combine Duplicate Materials: the record with the Item Code is kept", async ({ page }) => {
  await open(page, correctUrl("LITER"));
  await page.getByRole("button", { name: /Combine Duplicate Materials/ }).click();
  await page.getByLabel("Record to keep").fill("AMSHV0828");
  await page.getByRole("button", { name: /0 Nos, AMSHV0828/ }).click();
  await page.getByLabel("I checked that both records are the same physical item.").check();
  await page.getByRole("radio", { name: /They were already in Nos/ }).check();
  await saveCorrection(page, "Same item, checked in the store");
  await figures(page, { Received: "15 Nos", "In stock": "0 Nos" });
  await page.getByRole("button", { name: /^Correct Unit/ }).click();
  await page.getByLabel(/Correct stock unit/).selectOption("LITER");
  await page.getByRole("radio", { name: /They were already in LITER/ }).check();
  await saveCorrection(page, "The stock unit is litres");
  await figures(page, { Received: "15 LITER", Issued: "15 LITER", "In stock": "0 LITER", "Stock value": "0.000 KWD", "Last unit cost": "7.000 KWD" });
  await shot(page, "4-final");
  expect(await corrections()).toBe(4);
});

test("Result: 105.000 KWD on the Job Card, the request stays complete, reports leave out the undone receipt", async ({ page }) => {
  const rows = await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: NAME, deleted_at: null, quantity: { gt: 0 } }, orderBy: { movement_type: "desc" } });
  expect(rows.map((r) => [r.movement_type, Number(r.quantity), r.unit])).toEqual([["RECEIVED", 15, "LITER"], ["ISSUED", 15, "LITER"]]);
  expect(rows[1].id).toBe(ids.issue);
  expect((await prisma.parts_requests.findUniqueOrThrow({ where: { id: ids.request } })).status).toBe("Issued");
  await open(page, `/maintenance/work-orders/${ids.card}?tab=materials`);
  await expect(page.getByText(/105\.000/).first()).toBeVisible({ timeout: 20_000 });
  await shot(page, "5-job-card");
  await page.goto(`/store/parts-requests/${ids.request}`);
  await expect(page.getByText(REQUEST).first()).toBeVisible();
  await expect(button(page, "Receive Materials")).toHaveCount(0);
  await page.goto(`/store/offline-inventory/movements?q=${encodeURIComponent(NAME)}`);
  await expect(page.getByText(NAME).first()).toBeVisible();
  await expect(page.locator("tbody tr", { hasText: NAME }).filter({ hasText: /Received/i })).toHaveCount(1);
});

test("Delete becomes Archive at zero stock, needs a reason, and can be restored", async ({ page }) => {
  const dialog = await view(page, "LITER");
  await dialog.getByRole("button", { name: "Delete Material" }).click();
  const removal = page.getByRole("dialog", { name: "Delete Material" });
  await removal.getByRole("checkbox").check();
  const confirm = removal.getByRole("button", { name: "Confirm: Delete 0 / Archive 1" });
  await confirm.click();
  await expect(removal.getByText(/Write why this material is being deleted or archived/)).toBeVisible();
  await removal.getByLabel(/Reason \(required/).fill("No longer stocked");
  await confirm.click();
  await expect(page.getByText("Archived", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
  await page.goto("/store/offline-inventory/archived");
  page.on("dialog", (d) => void d.accept());
  await page.locator("tr, li", { hasText: NAME }).filter({ hasText: "AMSHV0828" }).getByRole("button", { name: "Restore" }).first().click();
  await expect.poll(async () => (await prisma.inventory_material_settings.findFirst({ where: { item_code: "AMSHV0828" } }))?.archived_at ?? null, { timeout: 20_000 }).toBeNull();
});
