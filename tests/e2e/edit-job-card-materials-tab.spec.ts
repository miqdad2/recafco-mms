import { randomUUID } from "node:crypto";
import { test, expect, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_ORDERED_BY_MARKER, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login, received } from "./helpers";

/**
 * RECAFCO MMS — Edit Job Card > Materials: adding from the inline Inventory
 * search, missing prices, notes under More details, price access and layout.
 * Display only: nothing here may change what is submitted or saved.
 * DISPOSABLE local database only (*_test).
 */

// The app's service worker would load pages outside received().
test.use({ serviceWorkers: "block" });
const prisma = new PrismaClient();
const BELT = `${E2E_PREFIX} Fan Belt`;
const PART = `FB-${E2E_PREFIX}`;
const LONG = `${E2E_PREFIX} Hydraulic return line filter element for a crawler excavator, 10 micron, high pressure version`;
const NO_PRICE = { email: `${E2E_PREFIX.toLowerCase()}-supervisor@recafco.test`, password: DATA_ENTRY.password };
type Cookies = Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["cookies"]>>;
const cookies = new Map<string, Cookies>();
let de = "";
// Data Entry with "Edit Job Card prices" off, and stock whose amounts appear nowhere else.
const READ_ONLY = { email: `${E2E_PREFIX.toLowerCase()}-readonly@recafco.test`, password: DATA_ENTRY.password };
const COSTED = `${E2E_PREFIX} Costed Seal`;
const AMOUNT = { stock: 4137.519, fallback: 5263.417, jobCard: 3712.823, manager: 6387.291, issue: 2962.637 };

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const search = (page: Page) => page.getByRole("combobox", { name: "Add from Inventory" });
const materials = (page: Page) => page.locator("#edit-panel-materials");
const details = (page: Page, name: string) => materials(page).getByRole("button", { name: new RegExp(`^More details.* for ${name}$`) });
const submitted = (page: Page) => materials(page).evaluate((el) => JSON.stringify([...new FormData(el.closest("form")!).entries()].map(([k, v]) => [k, String(v)])));

const picker = (page: Page) => page.getByRole("dialog", { name: "Select Material from Inventory" });
type Line = { type: "inventory" | "manual"; name: string; unit?: string; quantity?: number; price?: number | null; confirmed?: number; notes?: string };
async function card(lines: Line[]) {
  const wo = await prisma.work_orders.create({
    data: { ordered_by: E2E_ORDERED_BY_MARKER, created_by: de, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: "Approved", operator_complaint: "Belt noise", date_of_order: new Date("2026-12-20T00:00:00Z") },
  });
  for (const [i, l] of lines.entries()) {
    const unit = l.unit ?? "PCS";
    await prisma.workOrderRequiredPart.create({
      data: {
        work_order_id: wo.id, entry_type: l.type, description: l.name, quantity_required: l.quantity ?? 1, unit_of_measure: unit, estimated_unit_cost: l.price ?? null, ...(l.confirmed !== undefined ? { confirmed_unit_cost: l.confirmed, cost_confirmed_by: de, cost_confirmed_at: new Date() } : {}), notes: l.notes ?? null,
        inventory_material_key: l.type === "inventory" ? `manual:${l.name.toLowerCase()}|${unit.toLowerCase()}` : null, created_at: new Date(Date.now() + i * 1000),
      },
    });
  }
  return wo.id;
}
async function open(page: Page, user: { email: string; password: string }, id: string) {
  await installCriticalPopupHandler(page);
  if (!cookies.has(user.email)) {
    await login(page, user.email, user.password);
    cookies.set(user.email, await page.context().cookies());
  } else await page.context().addCookies(cookies.get(user.email)!);
  // Old notifications would open the workflow popup over the search list.
  await prisma.notifications.updateMany({ where: { is_read: false }, data: { is_read: true } });
  await page.goto(`/maintenance/work-orders/${id}/edit?tab=materials`);
  await expect(search(page)).toBeVisible();
}
/** Everything saving, cancelling or opening More details may not touch. */
const untouched = async (id: string) =>
  JSON.stringify([
    await prisma.workOrderWorkerAssignment.count(), await prisma.workOrderWorkSession.count(), await prisma.offline_inventory_movements.count(),
    await prisma.parts_requests.count(), await prisma.approvals.count({ where: { work_order_id: id } }), (await prisma.work_orders.findUniqueOrThrow({ where: { id } })).status,
  ]);

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards and stock: use a disposable *_test database.");
  const account = await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } });
  de = account.profile_id;
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: BELT, manual_part_number: PART, category: "Other", quantity: 12, unit: "PCS", created_by: de, created_at: new Date(Date.now() - 86_400_000) },
  });
  // May edit Job Cards, may not see prices.
  const role = await prisma.roles.findFirstOrThrow({ where: { slug: "maintenance_supervisor" } });
  const profile = await prisma.profiles.create({ data: { id: randomUUID(), full_name: "E2E Supervisor", role_id: role.id, is_active: true, can_view_costs: false } });
  await prisma.auth_users.create({ data: { email: NO_PRICE.email, password_hash: account.password_hash, profile_id: profile.id, is_active: true } });
  const deProfile = await prisma.profiles.findUniqueOrThrow({ where: { id: de } });
  const readOnly = await prisma.profiles.create({ data: { id: randomUUID(), full_name: "E2E Data Entry read-only prices", role_id: deProfile.role_id, is_active: true, can_view_costs: false } });
  await prisma.auth_users.create({ data: { email: READ_ONLY.email, password_hash: account.password_hash, profile_id: readOnly.id, is_active: true } });
  await prisma.user_permission_overrides.create({ data: { profile_id: readOnly.id, permission_key: "material_prices.edit_job_card", override_type: "deny" } });
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "RECEIVED", movement_date: new Date(), manual_material_name: COSTED, category: "Other", quantity: 9, unit: "PCS", unit_cost: AMOUNT.stock, total_cost: AMOUNT.stock * 9, created_by: de, created_at: new Date(Date.now() - 86_400_000) },
  });
  await prisma.inventory_material_settings.create({ data: { manual_material_name: COSTED, unit: "PCS", default_job_card_price: AMOUNT.fallback, created_by: de } });
});
test.afterAll(() => prisma.$disconnect());

test("empty list; add from the search by part number with the keyboard; searching alone is not a change", async ({ page }) => {
  const id = await card([]);
  await open(page, DATA_ENTRY, id);
  await expect(page.getByText("No materials on this Job Card yet. Add them with the controls above.")).toBeVisible();
  await expect(page.getByText("Estimated Material Cost")).toHaveCount(0);
  const before = await submitted(page);
  await search(page).fill(PART);
  const option = page.getByRole("option").filter({ hasText: BELT });
  await expect(option).toContainText("In stock: 12 PCS");
  expect(await submitted(page)).toBe(before);
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  await search(page).press("ArrowDown");
  await search(page).press("Enter");
  // The new row is ready for its quantity.
  await expect(page.getByLabel(`Quantity for ${BELT}`)).toBeFocused();
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await expect(materials(page).getByText("Estimated Material Cost: Not priced yet")).toBeVisible();
  await search(page).fill(PART);
  await expect(option).toContainText("Already on this Job Card");
  await option.click({ force: true });
  await expect(page.getByLabel(`Quantity for ${BELT}`)).toHaveCount(1);
  await search(page).fill("no such material anywhere");
  await expect(page.getByText(/No Inventory material found/)).toBeVisible();
});

test("one manual material without a price is never shown as 0.000; zero stays zero", async ({ page }) => {
  const id = await card([{ type: "manual", name: "test123456789" }]);
  await open(page, DATA_ENTRY, id);
  const tab = materials(page);
  await expect(tab.getByText("Manual material · Not from stock")).toBeVisible();
  await expect(tab.getByText("N/A", { exact: true })).toHaveCount(2);
  // Without cost access a saved line never says whether a price exists.
  await expect(tab.getByText("Not shown", { exact: true })).toHaveCount(2); // the row and the cost line
  await expect(tab.getByText("Estimated Material Cost: Not shown")).toBeVisible();
  await expect(tab.getByText("0.000")).toHaveCount(0);
  const price = page.getByLabel("Unit price for test123456789");
  await expect(price).toHaveAttribute("placeholder", "Enter price");
  await price.fill("0");
  await expect(tab.getByText("Estimated Material Cost: 0.000 KWD")).toBeVisible();
  await button(page, "Add Outside Service").click();
  await page.getByLabel("Material or service 2").fill("Welding");
  await expect(tab.getByText("Priced items: 0.000 KWD · 1 item missing a price")).toBeVisible();
  await page.getByLabel("Unit price for Welding").fill("105");
  await expect(tab.getByText("Estimated Material Cost: 105.000 KWD")).toBeVisible();
});

test("More details keeps the note, changes no field and is no change by itself; save and cancel", async ({ page }) => {
  const id = await card([{ type: "manual", name: "Hose clamp", price: 0.25, notes: "Old size" }, { type: "manual", name: "Rewinding", unit: "SERVICE" }]);
  const before = await untouched(id);
  await open(page, DATA_ENTRY, id);
  const fields = await submitted(page);
  await expect(details(page, "Hose clamp")).toHaveText(/More details · Note added/);
  await expect(details(page, "Rewinding")).not.toHaveText(/Note added/);
  const note = page.getByLabel("Notes for Hose clamp");
  await expect(note).toBeHidden();
  await details(page, "Hose clamp").click();
  await expect(note).toHaveValue("Old size");
  await details(page, "Hose clamp").click();
  await expect(note).toBeHidden();
  expect(await submitted(page)).toBe(fields);
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);

  await details(page, "Rewinding").click();
  await page.getByLabel("Notes for Rewinding").fill("Collect receipt");
  await details(page, "Rewinding").click();
  await expect(details(page, "Rewinding")).toHaveText(/Note added/);
  await button(page, "Cancel Edit").click();
  await button(page, "Discard Changes").click();
  await expect(page).not.toHaveURL(/\/edit/);
  const saved = () => prisma.workOrderRequiredPart.findMany({ where: { work_order_id: id }, orderBy: { created_at: "asc" }, select: { description: true, notes: true } });
  expect(await saved()).toEqual([{ description: "Hose clamp", notes: "Old size" }, { description: "Rewinding", notes: null }]);

  // Saved with the section closed again.
  await open(page, DATA_ENTRY, id);
  await details(page, "Rewinding").click();
  await page.getByLabel("Notes for Rewinding").fill("Collect receipt");
  await details(page, "Rewinding").click();
  await button(page, "Save Changes").click();
  await expect(page).not.toHaveURL(/\/edit/, { timeout: 20_000 });
  expect(await saved()).toEqual([{ description: "Hose clamp", notes: "Old size" }, { description: "Rewinding", notes: "Collect receipt" }]);
  expect(await untouched(id)).toBe(before);
});

test("a note that cannot be saved opens its row by itself", async ({ page }) => {
  const id = await card([{ type: "manual", name: "Grease" }, { type: "manual", name: "Too long", notes: "x".repeat(501) }]);
  await open(page, DATA_ENTRY, id);
  await expect(page.getByLabel("Notes for Too long")).toBeVisible();
  await expect(page.getByText("Keep the note under 500 characters.")).toBeVisible();
  await expect(page.getByLabel("Notes for Grease")).toBeHidden();
  await button(page, "Save Changes").click();
  await expect(page.getByRole("alert").filter({ hasText: "Keep the notes for" })).toBeVisible();
  await expect(page.getByLabel("Notes for Too long")).toBeVisible();
});

test("price access: none is shown without the right; the Manager sees them", async ({ page, browser }) => {
  const id = await card([{ type: "inventory", name: BELT, price: 37.125, quantity: 2 }, { type: "manual", name: "Rewinding" }]);
  await open(page, NO_PRICE, id);
  await expect(materials(page).getByText("Not shown", { exact: true })).toHaveCount(4);
  await expect(page.getByLabel(/Unit price for/)).toHaveCount(0);
  await expect(page.getByText(/Estimated Material Cost|Priced items|Not priced yet|missing a price/)).toHaveCount(0);
  const html = await page.content();
  for (const amount of ["37.125", "74.25"]) expect(html).not.toContain(amount);
  const manager = await (await browser.newContext()).newPage();
  await open(manager, MANAGER, id);
  await expect(materials(manager).getByText("Priced items: 74.250 KWD · 1 item missing a price")).toBeVisible();
  await manager.context().close();
});

async function pricedCard() {
  const id = await card([
    { type: "inventory", name: COSTED, quantity: 2 },
    { type: "inventory", name: BELT, price: AMOUNT.jobCard },
    { type: "manual", name: "Rewinding", confirmed: AMOUNT.manager },
    { type: "manual", name: "Grease" },
  ]);
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "ISSUED", movement_date: new Date(), manual_material_name: BELT, category: "Other", quantity: 1, unit: "PCS", unit_cost: AMOUNT.issue, total_cost: AMOUNT.issue, unit_cost_source: "manual", related_work_order_id: id, created_by: de },
  });
  return id;
}
async function searchAndBrowse(page: Page, text: string) {
  await search(page).fill(text);
  const option = page.getByRole("option").filter({ hasText: text });
  await expect(option.first()).toBeVisible();
  const inline = await option.count();
  await button(page, "Browse Inventory").click();
  await picker(page).getByRole("searchbox").fill(text);
  await expect(picker(page).getByText(`of ${inline} materials`)).toBeVisible();
  return inline;
}

test("typing and Browse: same materials, same rules, one row for each choice", async ({ page }) => {
  const id = await card([]);
  await open(page, DATA_ENTRY, id);
  // Same materials, order and stock for the same words.
  for (const words of ["filter", "seal kit", PART, "oil"]) {
    await search(page).fill(words);
    await expect(page.locator("#add-inventory-results [role=option]").first()).toBeVisible();
    const typed = await page.locator("#add-inventory-results [role=option] > span:first-child > span:first-child").allTextContents();
    const typedStock = (await page.locator("#add-inventory-results [role=option] > span:last-child").allTextContents()).map((t) => t.replace("In stock: ", ""));
    await button(page, "Browse Inventory").click();
    await picker(page).getByRole("searchbox").fill(words);
    await expect.poll(async () => (await picker(page).locator("li").count()) > 0 && (await picker(page).locator("li p.font-bold.break-words").allTextContents()).slice(0, typed.length)).toEqual(typed);
    const browsedStock = (await picker(page).locator("li div.text-right > p:first-child").allTextContents()).slice(0, typed.length).map((t) => t.trim());
    expect(typedStock.map((t) => [parseFloat(t).toFixed(2), t.split(" ").slice(1).join(" ")])).toEqual(browsedStock.map((t) => [parseFloat(t).toFixed(2), t.split(" ").slice(1).join(" ")]));
    await picker(page).getByRole("button", { name: "Close" }).click();
  }
  const quantity = (name: string) => page.getByLabel(`Quantity for ${name}`);
  // A double click on a choice adds one row, either way.
  await search(page).fill(PART);
  await page.getByRole("option").filter({ hasText: BELT }).dblclick();
  await expect(quantity(BELT)).toHaveCount(1);
  await button(page, "Browse Inventory").click();
  await picker(page).getByRole("searchbox").fill(COSTED);
  await picker(page).getByRole("button", { name: `Select ${COSTED}, PCS` }).dblclick();
  await expect(quantity(COSTED)).toHaveCount(1);
  await expect(materials(page).locator("li[data-row]")).toHaveCount(2);
  // Chosen again the other way: refused by both.
  await button(page, "Browse Inventory").click();
  await picker(page).getByRole("searchbox").fill(BELT);
  await picker(page).getByRole("button", { name: `Select ${BELT}, PCS` }).click();
  await expect(page.getByText(`${BELT} (PCS) is already on this Job Card. Change its quantity instead.`)).toBeVisible();
  await search(page).fill(COSTED);
  await page.getByRole("option").filter({ hasText: COSTED }).click({ force: true });
  await expect(materials(page).locator("li[data-row]")).toHaveCount(2);
  await search(page).press("Escape");
  await button(page, "Save Changes").click();
  await expect(page).not.toHaveURL(/\/edit/, { timeout: 20_000 });
  // Both are saved as the same kind of line: linked to their Inventory item.
  const saved = await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: id }, select: { entry_type: true, inventory_material_key: true, unit_of_measure: true } });
  expect(saved.sort((a, b) => a.inventory_material_key!.localeCompare(b.inventory_material_key!))).toEqual(
    [COSTED, BELT].sort().map((name) => ({ entry_type: "inventory", inventory_material_key: `manual:${name.toLowerCase()}|pcs`, unit_of_measure: "PCS" }))
  );
});

test("Data Entry, Job Card price editing off: permitted prices read-only, no cost-only price received, prices kept on save", async ({ page }) => {
  const id = await pricedCard();
  const texts = await received(page);
  await open(page, READ_ONLY, id);
  const tab = materials(page);
  await expect(page.getByLabel(/^Unit price for/)).toHaveCount(0);
  await expect(tab.locator("[data-readonly-price]")).toHaveText(["4137.519", "3712.823", "Not shown", "Not shown"]);
  await expect(tab.getByText(/^Priced items: 11987\.861 KWD · 2 items not shown$/)).toBeVisible();
  expect(await tab.locator('input[name*="_price_"]').count()).toBe(0);
  await button(page, "Add Manual Material").click();
  await expect(page.getByLabel(/^Unit price for/)).toHaveCount(0);
  await page.getByLabel("Material or service 5").fill("Hose clamp");
  await button(page, "Save Changes").click();
  await expect(page).not.toHaveURL(/\/edit/, { timeout: 20_000 });
  const prices = (await prisma.workOrderRequiredPart.findMany({ where: { work_order_id: id }, orderBy: { created_at: "asc" } })).map((l) => [l.estimated_unit_cost, l.confirmed_unit_cost].map((v) => (v === null ? null : Number(v))));
  expect(prices).toEqual([[null, null], [AMOUNT.jobCard, null], [null, AMOUNT.manager], [null, null], [null, null]]);
  // The Manager's price and the issue price are for cost viewers only: never sent, on screen or not.
  await page.waitForTimeout(3000); // the Job Card page and its link prefetches
  const all = texts();
  expect(all).toContain(String(AMOUNT.jobCard));
  for (const costOnly of [AMOUNT.manager, AMOUNT.issue]) expect(all).not.toContain(String(costOnly));
  // Not even the names of the fields: nothing says that such a price exists.
  expect(all).not.toMatch(/actualIssuePrice|confirmedPrice|confirmed_unit_cost|unit_cost_source/);
});

test("no price access: no amount reaches the browser, also through search and Browse", async ({ page }) => {
  const id = await pricedCard();
  const texts = await received(page);
  await open(page, NO_PRICE, id);
  expect(await searchAndBrowse(page, COSTED)).toBe(1);
  await expect(picker(page).getByText(/Unit cost/)).toHaveCount(0);
  await picker(page).getByRole("button", { name: "Close" }).click();
  await button(page, "Add Manual Material").click();
  await expect(materials(page).getByText("Not shown", { exact: true })).toHaveCount(10);
  const all = texts();
  // The check itself works: the material's name and stock were received.
  expect(all).toContain(COSTED);
  for (const [name, amount] of Object.entries(AMOUNT)) expect(all.includes(String(amount)), `${name} price must not be received`).toBe(false);
  expect(all).not.toMatch(/8275\.038/);
});

test("without cost access a line looks the same whether a Manager's price is saved or not", async ({ page }) => {
  const shown: string[] = [];
  for (const confirmed of [undefined, AMOUNT.manager]) {
    await open(page, DATA_ENTRY, await card([{ type: "manual", name: "Rewinding", confirmed }, { type: "manual", name: "Grease", price: 2 }]));
    await expect(materials(page).getByText("Priced items: 2.000 KWD · 1 item not shown")).toBeVisible();
    await expect(materials(page).getByText(/Not priced yet|missing a price|Manager's price/)).toHaveCount(0);
    shown.push(await materials(page).innerHTML().then((html) => html.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>").replace(/_r_\w+_/g, "<uid>")
        // React writes a tag's attributes in another order when it renders in the browser instead of on the server.
        .replace(/<(\w+)((?: [\w:-]+="[^"]*")+)/g, (_, tag: string, attributes: string) => `<${tag}${attributes.match(/ [\w:-]+="[^"]*"/g)!.sort().join("")}`)));
  }
  expect(shown[1]).toBe(shown[0]);
});

test("a saved issue price or Manager's price says where it comes from; the estimate is unchanged", async ({ page }) => {
  const id = await card([
    { type: "manual", name: "Rewinding", confirmed: 63.5 },
    { type: "manual", name: "Welding", price: 10, confirmed: 12, quantity: 2 },
    { type: "inventory", name: BELT, quantity: 2 },
    { type: "manual", name: "Grease" },
  ]);
  await prisma.offline_inventory_movements.create({
    data: { movement_type: "ISSUED", movement_date: new Date(), manual_material_name: BELT, category: "Other", quantity: 1, unit: "PCS", unit_cost: 7.25, total_cost: 7.25, unit_cost_source: "manual", related_work_order_id: id, created_by: de },
  });
  await open(page, MANAGER, id);
  const row = (name: string) => materials(page).locator("li[data-row]").filter({ has: page.getByLabel(`Unit price for ${name}`) });
  await expect(page.getByLabel("Unit price for Rewinding")).toHaveAttribute("placeholder", "63.500");
  await expect(row("Rewinding")).toContainText("Manager's price, used at closure");
  await expect(row("Rewinding")).toContainText("Not in estimate");
  await expect(page.getByLabel(`Unit price for ${BELT}`)).toHaveAttribute("placeholder", "7.250");
  await expect(row(BELT)).toContainText("Issue price, used at closure");
  await expect(row("Welding")).toContainText("Manager's price 12.000 is used at closure");
  await expect(row("Welding")).toContainText("20.000");
  await expect(row("Welding")).toContainText("At Job Card price");
  await expect(row("Grease")).toContainText("Not priced yet");
  await expect(materials(page).getByText("Priced items: 20.000 KWD · 1 item missing a price · 2 items using a saved price, not included")).toBeVisible();
  // Shown, not entered: the blank fields are submitted blank.
  const fields = JSON.parse(await submitted(page)) as [string, string][];
  expect(fields.filter(([k]) => /_price_\d/.test(k)).map(([, v]) => v).sort()).toEqual(["", "", "", "10.000"]);
});

for (const [width, height] of [[1366, 768], [1920, 1080], [390, 844]] as const) {
  test(`${width} x ${height}: nothing is cut off and the footer never covers the last row`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const id = await card([{ type: "inventory", name: BELT, quantity: 3, price: 1.25 }, { type: "manual", name: LONG }, { type: "manual", name: "Rewinding", unit: "SERVICE", quantity: 12345.25, price: 123456.789 }]);
    await open(page, DATA_ENTRY, id);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    // The search field and both buttons share one line on the desktop.
    if (width >= 1280) {
      const tops = await Promise.all([search(page), button(page, "Add Manual Material"), button(page, "Add Outside Service")].map(async (l) => Math.round((await l.boundingBox())!.y)));
      expect(new Set(tops).size).toBe(1);
      const cut = await materials(page).locator("li input:visible, li textarea:visible").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 2).map((e) => e.getAttribute("aria-label")));
      expect(cut).toEqual([]);
    }
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const last = (await materials(page).locator("section").boundingBox())!;
    const footer = (await button(page, "Save Changes").locator("..").boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual(footer.y);
  });
}
