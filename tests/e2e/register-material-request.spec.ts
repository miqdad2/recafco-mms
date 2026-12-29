import { test, expect, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — register a material once, enter the purchase once, add stock
 * only when the delivery is confirmed. Checks the saved records after every
 * step. DISPOSABLE local database only (name ending in _test).
 * Set SHOTS to a folder to keep screenshots.
 */

const ENTRY_POINTS = [
  ["popup", "/store/offline-inventory?addMaterial=1"],
  ["standalone page", "/store/offline-inventory/add-material"],
] as const;
const USERS = {
  "Data Entry": DATA_ENTRY,
  Manager: MANAGER,
  "Super Admin": { email: "superadmin@recafco.local", password: DATA_ENTRY.password },
  "Store Keeper": { email: "store@recafco.com", password: DATA_ENTRY.password },
} as const;
type Role = keyof typeof USERS;
type Cookies = Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["cookies"]>>;
const prisma = new PrismaClient();
// One sign-in per role, so the sign-in rate limit is never reached.
const cookies = new Map<Role, Cookies>();

test.beforeAll(() => {
  const database = new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname;
  if (!database.endsWith("_test")) throw new Error("This suite writes materials, requests and stock: use a disposable *_test database.");
});
test.afterAll(() => prisma.$disconnect());

async function open(page: Page, role: Role, url: string) {
  await installCriticalPopupHandler(page);
  if (!cookies.has(role)) {
    await login(page, USERS[role].email, USERS[role].password);
    cookies.set(role, await page.context().cookies());
  } else await page.context().addCookies(cookies.get(role)!);
  await page.goto(url);
}
const shot = async (page: Page, name: string) => {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};

const form = (page: Page) => page.getByRole("form", { name: "Add New Material" });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const field = (page: Page, name: string, row = 0) => page.locator(`[name="${name}_${row}"]`);
const dialog = (page: Page, name: string) => page.getByRole("dialog", { name });
const material = (label: string) => `${E2E_PREFIX} ${label}`;

type Units = { purchaseUnit: string; stockUnit?: string; conversion?: string };
const COOLANT: Units = { purchaseUnit: "DRUM", stockUnit: "LITER", conversion: "208" };
const OIL: Units = { purchaseUnit: "LITER" };

async function fillMaterial(page: Page, name: string, units: Units) {
  const f = form(page);
  await f.getByLabel(/^Material Name/).fill(name);
  await f.getByLabel(/^Purchase Unit/).selectOption(units.purchaseUnit);
  if (units.stockUnit) {
    await f.getByLabel("Use a different stock unit").check();
    await f.getByLabel(/^Stock Unit/).selectOption(units.stockUnit);
    await f.locator('[name="conversion_quantity"]').fill(units.conversion!);
  }
}

const movements = (name: string) =>
  prisma.offline_inventory_movements.findMany({ where: { manual_material_name: name, deleted_at: null }, orderBy: { created_at: "asc" } });
const receipts = async (name: string) =>
  (await movements(name)).filter((m) => m.movement_type === "RECEIVED").map((m) => [Number(m.quantity), m.unit, Number(m.unit_cost).toFixed(6), Number(m.total_cost).toFixed(3)]);
const stock = async (name: string) => (await movements(name)).reduce((sum, m) => sum + Number(m.quantity), 0);
const requests = (name: string) =>
  prisma.general_inventory_requests.findMany({ where: { items: { some: { material_name: name } } }, include: { items: true }, orderBy: { created_at: "asc" } });

/** The request form with this material already selected; nothing was searched. */
async function expectPreselected(page: Page, name: string, units: Units) {
  await expect(field(page, "material_name")).toHaveValue(name);
  await expect(field(page, "purchase_unit")).toHaveValue(units.purchaseUnit);
  await expect(field(page, "unit")).toHaveValue(units.stockUnit ?? units.purchaseUnit);
  if (units.conversion) await expect(field(page, "conversion_quantity")).toHaveValue(units.conversion);
  await expect(page.locator("[data-item-summary]")).toContainText(units.conversion ? `1 ${units.purchaseUnit} = ${units.conversion} ${units.stockUnit}` : "Same unit");
  expect(await field(page, "material_key").inputValue()).not.toBe("");
  // Registered once, at zero, with no request yet.
  expect((await movements(name)).map((m) => Number(m.quantity))).toEqual([0]);
  expect(await requests(name)).toHaveLength(0);
}

async function fillRequest(page: Page, r: { quantity: string; price: string; basis?: string; poTotal?: string }, row = 0) {
  await field(page, "quantity", row).fill(r.quantity);
  await field(page, "unit_price", row).fill(r.price);
  if (r.basis) await page.getByRole("radiogroup", { name: `Price basis, item ${row + 1}` }).getByRole("radio", { name: r.basis }).click();
  if (r.poTotal) await field(page, "printed_total", row).fill(r.poTotal);
}
const submitRequest = (page: Page) => button(page, "Submit Materials Request");
const savedRequestId = async (page: Page) => {
  await page.waitForURL(/genPreview=/);
  return new URL(page.url()).searchParams.get("genPreview")!;
};

// ── Register Only ───────────────────────────────────────────────────────────

for (const [where, url] of ENTRY_POINTS) {
  for (const role of ["Data Entry", "Manager", "Super Admin"] as const) {
    test(`${where}, ${role}: Register Only, then Done — one material, zero stock, no request`, async ({ page }) => {
      const name = material(`only ${where} ${role}`);
      await open(page, role, url);
      const f = form(page);
      await expect(page.getByText("Register the material first. Stock is added when you confirm delivery.")).toBeVisible();
      for (const gone of ["order_quantity", "order_unit_price", "order_total"]) await expect(f.locator(`[name="${gone}"]`)).toHaveCount(0);
      await expect(f.getByRole("button", { name: "Register & Material Request", exact: true })).toHaveCSS("background-color", "rgb(237, 28, 36)");
      await expect(button(page, "Register Only")).toHaveCSS("border-top-color", "rgb(237, 28, 36)");
      await expect(f.getByText("Starting stock")).toHaveCount(role === "Super Admin" ? 1 : 0);
      await fillMaterial(page, name, COOLANT);
      if (role === "Data Entry") await shot(page, `1-add-new-material-${where.split(" ")[0]}`);
      await button(page, "Register Only").dblclick();

      const saved = dialog(page, "Material registered");
      await expect(saved).toContainText(name);
      await expect(saved).toContainText("Current balance: 0 LITER");
      if (role === "Data Entry") await shot(page, `2-material-registered-${where.split(" ")[0]}`);
      await button(page, "Done").click();
      await expect(saved).toHaveCount(0);
      await expect(page).toHaveURL(/\/store\/offline-inventory$/);
      await page.getByPlaceholder(/search/i).first().fill(name);
      await expect(page.getByRole("row").filter({ hasText: name })).toContainText(/0\s*LITER/);
      expect((await movements(name)).map((m) => [m.movement_type, Number(m.quantity), m.unit_cost])).toEqual([["OPENING_STOCK", 0, null]]);
      expect(await requests(name)).toHaveLength(0);
      expect(await prisma.inventory_cost_estimates.count({ where: { material_name: name } })).toBe(0);
    });
  }
}

test("the Store Keeper registers, but is not offered a request they may not make", async ({ page }) => {
  const name = material("store keeper");
  await open(page, "Store Keeper", ENTRY_POINTS[1][1]);
  await fillMaterial(page, name, OIL);
  await expect(button(page, "Register & Material Request")).toHaveCount(0);
  await button(page, "Register Only").click();
  await expect(dialog(page, "Material registered")).toBeVisible();
  await expect(page.getByRole("link", { name: "Start Material Request" })).toHaveCount(0);
  expect(await movements(name)).toHaveLength(1);
});

// ── Both routes to the request ──────────────────────────────────────────────

test("coolant: Register & Material Request, PO total 720.000, received as 1 drum then 2", async ({ page }) => {
  const name = material("coolant");
  await open(page, "Data Entry", ENTRY_POINTS[0][1]);
  await fillMaterial(page, name, COOLANT);
  await button(page, "Register & Material Request").dblclick();
  await expect(field(page, "material_name")).toHaveCount(1);
  await expect(dialog(page, "Material registered")).toHaveCount(0);
  await expectPreselected(page, name, COOLANT);
  await shot(page, "3-request-preselected");

  await page.locator('[name="purpose"]').fill("Stock");
  await fillRequest(page, { quantity: "3", price: "1.154", basis: "1 LITER", poTotal: "720.000" });
  const differ = page.locator("[data-totals-differ]");
  await expect(differ).toContainText("PO total: 720.000 KWD");
  await expect(differ).toContainText("Calculated total: 720.096 KWD");
  await submitRequest(page).click();
  await expect(page.getByText(/Choose which total is correct/)).toBeVisible();
  expect(await requests(name)).toHaveLength(0);
  await shot(page, "4-request-totals-differ");
  await differ.getByLabel(/PO total/).check();
  await expect(page.locator("[data-po-total]")).toContainText("Order total: 720.000 KWD");
  // A changed figure needs a new choice.
  await field(page, "quantity").fill("2");
  await expect(differ.getByLabel(/PO total/)).not.toBeChecked();
  await field(page, "quantity").fill("3");
  await differ.getByLabel(/PO total/).check();
  await shot(page, "5-request-total-chosen");
  await submitRequest(page).dblclick();
  const id = await savedRequestId(page);

  const [request, ...others] = await requests(name);
  expect(others).toHaveLength(0);
  const [item] = request.items;
  expect([request.id, request.status, Number(item.quantity_requested), item.unit, Number(item.entered_unit_price), item.price_basis, Number(item.printed_total), item.amount_choice]).toEqual([id, "Pending", 3, "DRUM", 1.154, "stock_unit", 720, "printed"]);
  const popup = dialog(page, "Material request submitted");
  await expect(popup).toContainText(`${request.request_number} · ${name}`);
  await expect(popup).toContainText("Requested: 3 DRUM");
  await expect(popup).toContainText("Has the material arrived? If yes, record the quantity received now.");
  await shot(page, "6-request-submitted");
  await button(page, "Receive Later").click();
  await expect(popup).toHaveCount(0);
  await expect(page).toHaveURL(/\/store\/parts-requests$|tab=pending/);
  await page.goto(`/store/parts-requests?tab=pending&q=${encodeURIComponent(request.request_number!)}`);
  await expect(page.getByRole("row").filter({ hasText: request.request_number! })).toContainText("Pending");
  expect(await stock(name)).toBe(0);

  // First delivery: 1 of 3 drums, with the whole order's total by mistake.
  await page.goto(`/store/parts-requests?genPreview=${id}&receive=1`);
  const received = page.getByLabel("Received quantity in DRUM");
  const amount = page.getByLabel(/Amount for this delivery \(KWD\)/);
  const add = button(page, "Add to Inventory");
  await expect(received).toHaveValue("");
  await expect(page.locator("[data-delivery-amounts]")).toContainText("Order total (3 DRUM)720.000 KWD");
  await received.fill("1");
  await expect(page.locator("[data-delivery-amounts]")).toContainText("Suggested for this delivery (1 DRUM)240.000 KWD");
  await expect(page.locator("[data-delivery-amounts]")).toContainText("Remaining after it (2 DRUM)480.000 KWD");
  await shot(page, "7-receipt-partial");
  await amount.fill("720");
  await expect(page.locator("[data-whole-order]")).toContainText("720.000 KWD looks like the total of the whole order");
  await expect(add).toBeDisabled();
  await shot(page, "8-receipt-whole-order-stopped");
  expect(await stock(name)).toBe(0);
  await button(page, "Use 240.000 KWD").click();
  await add.click();
  await expect(page.getByText("The rest of the order is on a new request.")).toBeVisible();
  expect(await receipts(name)).toEqual([[208, "LITER", "1.153846", "240.000"]]);

  // Second delivery: 2 drums; the first order's total is refused here too.
  const rest = (await requests(name))[1];
  expect([rest.status, Number(rest.items[0].quantity_requested), Number(rest.items[0].printed_total)]).toEqual(["Pending", 2, 480]);
  await page.goto(`/store/parts-requests?genPreview=${rest.id}&receive=1`);
  await expect(page.locator("[data-delivery-amounts]")).toContainText("Rest of the order (2 DRUM)480.000 KWDWhole order was 720.000 KWD");
  await received.fill("2");
  await amount.fill("720");
  await expect(page.locator("[data-whole-order]")).toContainText("Part of this order was already received");
  await expect(add).toBeDisabled();
  await amount.fill("");
  await shot(page, "9-receipt-second-delivery");
  await add.dblclick();
  await expect(page.getByText("Inventory movement reference")).toBeVisible();
  expect(await receipts(name)).toEqual([[208, "LITER", "1.153846", "240.000"], [416, "LITER", "1.153846", "480.000"]]);
  expect(await stock(name)).toBe(624);
  expect((await requests(name)).map((r) => r.status)).toEqual(["Completed", "Completed"]);
});

test("engine oil: Register Only, Start Material Request, Receive Materials — 416 L for 410.000", async ({ page }) => {
  const name = material("engine oil");
  await open(page, "Data Entry", ENTRY_POINTS[1][1]);
  await fillMaterial(page, name, OIL);
  await button(page, "Register Only").click();
  await page.getByRole("link", { name: "Start Material Request" }).click();
  await expect(field(page, "material_name")).toHaveCount(1);
  await expectPreselected(page, name, OIL);
  await page.locator('[name="purpose"]').fill("Stock");
  await fillRequest(page, { quantity: "416", price: "0.986", poTotal: "410.000" });
  await expect(page.locator("[data-totals-differ]")).toContainText("Calculated total: 410.176 KWD");
  await page.locator("[data-totals-differ]").getByLabel(/PO total/).check();
  await submitRequest(page).click();
  const id = await savedRequestId(page);
  await dialog(page, "Material request submitted").getByRole("link", { name: "Receive Materials" }).click();
  const received = page.getByLabel("Received quantity in LITER");
  await expect(received).toHaveValue("");
  expect(new URL(page.url()).searchParams.get("genPreview")).toBe(id);
  expect(await stock(name)).toBe(0);
  await received.fill("416");
  await shot(page, "10-receipt-oil-full");
  await button(page, "Add to Inventory").click();
  await expect(page.getByText("Inventory movement reference")).toBeVisible();
  expect(await receipts(name)).toEqual([[416, "LITER", "0.985577", "410.000"]]);
  await page.goto("/store/offline-inventory");
  await page.getByPlaceholder(/search/i).first().fill(name);
  await expect(page.getByRole("row").filter({ hasText: name })).toContainText("410.000");
  await shot(page, "11-inventory-after-oil");
});

test("a second material is added to the request: the popup lists both and the whole request is received", async ({ page }) => {
  const [first, second] = [material("multi A"), material("multi B")];
  await open(page, "Manager", ENTRY_POINTS[1][1]);
  await fillMaterial(page, second, OIL);
  await button(page, "Register Only").click();
  await expect(dialog(page, "Material registered")).toBeVisible();
  await page.goto(ENTRY_POINTS[1][1]);
  await fillMaterial(page, first, COOLANT);
  await button(page, "Register & Material Request").click();
  await expect(field(page, "material_name")).toHaveCount(1);
  await page.locator('[name="purpose"]').fill("Two materials");
  await fillRequest(page, { quantity: "3", price: "240.032", basis: "1 DRUM", poTotal: "720.000" });
  await page.locator("[data-totals-differ]").getByLabel(/PO total/).check();
  await button(page, "Add another material").click();
  await field(page, "material_name", 1).fill(second);
  await page.getByRole("option").filter({ has: page.getByText(second, { exact: true }) }).click();
  await fillRequest(page, { quantity: "10", price: "2.000" }, 1);
  await submitRequest(page).click();
  const id = await savedRequestId(page);
  const popup = dialog(page, "Material request submitted");
  await expect(popup).toContainText("2 materials");
  await expect(popup.getByRole("listitem")).toHaveText([new RegExp(`${first}.*3 DRUM`), new RegExp(`${second}.*10 LITER`)]);
  await shot(page, "12-request-submitted-two-materials");
  await dialog(page, "Material request submitted").getByRole("link", { name: "Receive Materials" }).click();
  await page.getByLabel("Received quantity in DRUM").fill("1");
  await page.getByLabel("Received quantity in LITER").fill("10");
  await page.locator("[data-confirm-partial] input").check();
  await shot(page, "13-receipt-two-materials");
  await button(page, "Add to Inventory").click();
  await expect(page.getByText("The rest of the order is on a new request.")).toBeVisible();
  expect([await receipts(first), await receipts(second)]).toEqual([[[208, "LITER", "1.153846", "240.000"]], [[10, "LITER", "2.000000", "20.000"]]]);
  expect((await prisma.general_inventory_requests.findUniqueOrThrow({ where: { id } })).status).toBe("Completed");
  expect((await requests(second)).length).toBe(1);
  expect((await requests(first))[1].items.map((i) => [i.material_name, Number(i.quantity_requested), Number(i.printed_total)])).toEqual([[first, 2, 480]]);
});

// ── Lost answers, failed saves, existing materials ──────────────────────────

/** The next save reaches the server, but its answer is lost. */
async function loseNextAnswer(page: Page, marker: string) {
  let lost = false;
  await page.route("**/*", async (route) => {
    const request = route.request();
    if (lost || request.method() !== "POST" || !(request.postData() ?? "").includes(marker)) return route.fallback();
    lost = true;
    await route.fetch();
    await route.abort();
  });
}

test("the answer of a successful save is lost: trying again never saves twice", async ({ page }) => {
  const name = material("lost answer");
  await open(page, "Data Entry", ENTRY_POINTS[1][1]);
  await fillMaterial(page, name, COOLANT);
  await loseNextAnswer(page, "manual_material_name");
  await button(page, "Register & Material Request").click();
  await expect(page.getByText(/No answer from the server/)).toBeVisible();
  expect(await movements(name)).toHaveLength(1);
  await button(page, "Register & Material Request").click();
  await expect(page.getByText(/Your first try may have saved it/)).toBeVisible();
  expect(await movements(name)).toHaveLength(1);
  await form(page).getByRole("alert").getByRole("button", { name: "Receive this material" }).click();
  await expect(field(page, "material_name")).toHaveCount(1);
  await expectPreselected(page, name, COOLANT);

  await page.unrouteAll({ behavior: "wait" });
  await page.locator('[name="purpose"]').fill("Stock");
  await fillRequest(page, { quantity: "3", price: "240", basis: "1 DRUM" });
  await loseNextAnswer(page, "material_name_");
  await submitRequest(page).click();
  await expect(page.getByText(/not clear whether the request was saved/)).toBeVisible();
  await expect(dialog(page, "Material request submitted")).toHaveCount(0);
  await shot(page, "14-request-no-answer");
  const [saved] = await requests(name);
  await button(page, "Try Again").click();
  expect(await savedRequestId(page)).toBe(saved.id);
  await expect(dialog(page, "Material request submitted")).toContainText(saved.request_number!);
  expect(await requests(name)).toHaveLength(1);
});

test("the next screen does not open: the material is saved and staff continue without registering again", async ({ page }) => {
  const name = material("stuck");
  await open(page, "Data Entry", ENTRY_POINTS[1][1]);
  await fillMaterial(page, name, OIL);
  // No answer at all: a refused request makes the app load the page again itself.
  await page.route(/\/store\/parts-requests/, () => {});
  await button(page, "Register & Material Request").click();
  await expect(page.getByText(`${name} is saved. The next screen did not open.`)).toBeVisible();
  await expect(button(page, "Register & Material Request")).toBeDisabled();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.getByRole("link", { name: "Continue to Material Request" }).click();
  await expect(field(page, "material_name")).toHaveCount(1);
  await expectPreselected(page, name, OIL);
});

test("closing the request form keeps the material at zero; it is offered later, and an open request is not repeated", async ({ page }) => {
  const name = material("later");
  await open(page, "Data Entry", ENTRY_POINTS[0][1]);
  await fillMaterial(page, name, COOLANT);
  await button(page, "Register & Material Request").click();
  await expect(field(page, "material_name")).toHaveCount(1);
  await button(page, "Cancel").click();
  await expect(field(page, "material_name")).toHaveCount(0);
  expect([(await movements(name)).length, (await requests(name)).length]).toEqual([1, 0]);

  const receiveExisting = async () => {
    await page.goto(ENTRY_POINTS[0][1]);
    await form(page).getByLabel(/^Material Name/).fill(name);
    await page.locator("[data-existing-matches] li").filter({ hasText: name }).getByRole("button", { name: "Receive this material" }).click();
  };
  await receiveExisting();
  await expect(field(page, "material_name")).toHaveCount(1);
  await expectPreselected(page, name, COOLANT);
  await page.locator('[name="purpose"]').fill("Stock");
  await fillRequest(page, { quantity: "3", price: "" });
  await submitRequest(page).click();
  const id = await savedRequestId(page);

  await receiveExisting();
  await expect(page.getByText(/already has an open request/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Create another" })).toBeVisible();
  await shot(page, "15-open-request-warning");
  await page.getByRole("link", { name: /^Receive REC/ }).click();
  await expect(page.getByLabel("Received quantity in DRUM")).toHaveValue("");
  expect(new URL(page.url()).searchParams.get("genPreview")).toBe(id);
  expect([(await movements(name)).length, (await requests(name)).length]).toEqual([1, 1]);
});

test("a refused save keeps every entry; the price right switched off is explained", async ({ page }) => {
  const name = material("refused");
  await open(page, "Data Entry", ENTRY_POINTS[1][1]);
  await fillMaterial(page, name, OIL);
  await button(page, "Register & Material Request").click();
  await expect(field(page, "material_name")).toHaveCount(1);
  await page.locator('[name="purpose"]').fill("Kept purpose");
  await fillRequest(page, { quantity: "5", price: "2.000", poTotal: "10.000" });
  await expect(page.locator("[data-totals-differ]")).toHaveCount(0);

  const role = await prisma.roles.findFirstOrThrow({ where: { slug: "maintenance_data_entry" } });
  const permission = await prisma.permissions.findUniqueOrThrow({ where: { key: "material_prices.edit_request" } });
  const right = { role_id: role.id, permission_id: permission.id };
  await prisma.role_permissions.deleteMany({ where: right });
  try {
    await submitRequest(page).click();
    await expect(page.getByText(/You can still submit it without prices/)).toBeVisible();
    expect(await requests(name)).toHaveLength(0);
    await expect(page.locator('[name="purpose"]')).toHaveValue("Kept purpose");
    await expect(field(page, "quantity")).toHaveValue("5");
    await expect(field(page, "printed_total")).toHaveCount(0);
    await submitRequest(page).click();
    await savedRequestId(page);
    const [request] = await requests(name);
    expect([request.items[0].unit_price, request.items[0].printed_total]).toEqual([null, null]);
  } finally {
    await prisma.role_permissions.create({ data: right });
  }
});
