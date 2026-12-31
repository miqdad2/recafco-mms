import { expect, test, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_ORDERED_BY_MARKER, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — Edit Job Card > Job Details: finding the machine by typing,
 * and what choosing another one changes. DISPOSABLE local database only (*_test).
 */
test.use({ serviceWorkers: "block" });
const prisma = new PrismaClient();
type Cookies = Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["cookies"]>>;
const cookies = new Map<string, Cookies>();
const NAME = `${E2E_PREFIX} Mini Loader`;
const N = E2E_PREFIX.slice(-8);
const assets: Record<"old" | "twin" | "bare" | "site", { id: string; asset_code: string }> = {} as never;
let de = "";

const field = (page: Page) => page.getByRole("combobox", { name: "Machine / Asset" });
const option = (page: Page, code: string) => page.getByRole("option", { name: new RegExp(code) });
const input = (page: Page, name: string) => page.locator(`input[name="${name}"]`);
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const values = async (page: Page) => Promise.all(["asset_id", "asset_category", "serial_number", "plate_number", "job_location"].map((n) => input(page, n).inputValue()));
const shot = async (page: Page, name: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };

async function card(location = "spare", status = "In Progress") {
  return prisma.work_orders.create({
    data: {
      ordered_by: E2E_ORDERED_BY_MARKER, created_by: de, asset_id: assets.old.id, asset_category: "Bobcat", plate_number: `21099-${N}`, job_location: location, maintenance_type: "Repair", worker_type: "Mechanical",
      priority: "Normal", status, operator_complaint: "Leak", date_of_order: new Date("2026-12-20T00:00:00Z"), work_order_number: `E2E/ASSET/${N}/${Math.random().toString(36).slice(2, 7)}`,
    },
  });
}
async function open(page: Page, user: { email: string; password: string }, url: string) {
  await installCriticalPopupHandler(page);
  if (!cookies.has(user.email)) {
    await login(page, user.email, user.password);
    cookies.set(user.email, await page.context().cookies());
  } else await page.context().addCookies(cookies.get(user.email)!);
  await prisma.notifications.updateMany({ where: { is_read: false }, data: { is_read: true } });
  await page.goto(url);
}
const edit = async (page: Page, id: string, user = DATA_ENTRY) => {
  await open(page, user, `/maintenance/work-orders/${id}/edit`);
  await expect(field(page)).toBeVisible();
};
/** Keyboard focus, once the page reacts to it. */
const focusField = (page: Page) =>
  expect(async () => {
    await field(page).blur();
    await field(page).focus();
    await expect(field(page)).toHaveAttribute("aria-expanded", "true", { timeout: 500 });
  }).toPass();
async function choose(page: Page, search: string, code: string) {
  await field(page).click();
  await page.keyboard.type(search);
  await option(page, code).click();
}
const stored = async (id: string) => {
  const w = await prisma.work_orders.findUniqueOrThrow({ where: { id } });
  return [w.asset_id, w.asset_category, w.serial_number, w.plate_number, w.job_location];
};
const save = async (page: Page) => {
  await button(page, "Save Changes").click();
  await page.waitForURL(/success=work-order-saved/);
};

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards and assets: use a disposable *_test database.");
  de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  const make = (key: keyof typeof assets, data: object) =>
    prisma.assets.create({ data: { asset_code: `AST-${N}-${key.toUpperCase()}`, asset_name: NAME, category: "Bobcat", created_by: de, ...data } }).then((a) => { assets[key] = a; });
  await make("old", { plate_number: `21099-${N}`, location: "spare" });
  await make("twin", { plate_number: `33121-${N}`, serial_number: `SN-${N}`, chassis_number: `CH-${N}`, location: "Workshop", notes: `Excel Sr#: 1 | File #: F${N}` });
  await make("bare", { category: "Loader" });
  await make("site", { plate_number: `55000-${N}`, location: `Site ${N}` });
  await prisma.asset_movements.create({ data: { asset_id: assets.site.id, status: "ACTIVE", from_location: "Workshop", to_location: `Site ${N}`, sent_date: new Date("2026-12-20T00:00:00Z"), sent_by_user_id: de } });
});
test.afterAll(() => prisma.$disconnect());

for (const user of [DATA_ENTRY, MANAGER]) {
  test(`${user === MANAGER ? "Manager" : "Data Entry"}: same-name machine with another plate, saved, reopened, and in Asset Repair History once`, async ({ page }) => {
    const wo = await card();
    const charges = () => prisma.work_orders.findUniqueOrThrow({ where: { id: wo.id }, select: { total_labor_cost: true, total_material_cost: true, total_work_order_cost: true } }).then(String);
    const before = await charges();
    await edit(page, wo.id, user);
    await expect(field(page)).toHaveValue(`${assets.old.asset_code} - ${NAME}`);
    await expect(page.getByText("Choosing a different asset updates its details on this Job Card. The asset record stays unchanged.")).toBeVisible();
    await field(page).click();
    await page.keyboard.type(NAME);
    await expect(page.getByRole("listbox", { name: "Machines and assets" }).getByRole("option")).toHaveCount(4);
    await expect(option(page, assets.old.asset_code)).toContainText(`Plate 21099-${N} · spare`);
    await expect(option(page, assets.bare.asset_code)).toContainText("No plate · No location");
    await expect(option(page, assets.site.asset_code)).toContainText(`At site: Site ${N}`);
    await expect(option(page, assets.twin.asset_code)).toBeInViewport();
    await shot(page, "asset-search-results");
    await option(page, assets.twin.asset_code).click();
    const expected = [assets.twin.id, "Bobcat", `SN-${N}`, `33121-${N}`, "Workshop"];
    expect(await values(page)).toEqual(expected);
    expect(await stored(wo.id)).toEqual([assets.old.id, "Bobcat", null, `21099-${N}`, "spare"]); // draft only
    await shot(page, "asset-changed");
    await save(page);
    expect(await stored(wo.id)).toEqual(expected);
    expect(await charges()).toBe(before);

    await page.goto(`/maintenance/work-orders/${wo.id}`);
    await expect(page.getByText(`33121-${N}`).first()).toBeVisible();
    await expect(page.locator("main").getByText(assets.twin.asset_code).first()).toBeVisible();
    await page.goto(`/maintenance/work-orders/${wo.id}/edit`);
    await expect(field(page)).toHaveValue(`${assets.twin.asset_code} - ${NAME}`);
    expect(await values(page)).toEqual(expected);

    for (const [asset, count] of [[assets.twin, 1], [assets.old, 0]] as const) {
      await page.goto(`/reports/asset-history/print?range=all&assetId=${asset.id}`);
      await expect(page.getByText(asset.asset_code).locator("visible=true").first()).toBeVisible();
      await expect(page.getByText(wo.work_order_number!).locator("visible=true")).toHaveCount(count);
    }
  });
}

test("no plate or serial: cleared; an asset at a site: its site; a typed job location: the user decides", async ({ page }) => {
  const wo = await card();
  await edit(page, wo.id);
  await choose(page, assets.bare.asset_code, assets.bare.asset_code);
  expect(await values(page)).toEqual([assets.bare.id, "Loader", "", "", ""]);
  await choose(page, `55000-${N}`, assets.site.asset_code);
  expect(await values(page)).toEqual([assets.site.id, "Bobcat", "", `55000-${N}`, `Site ${N}`]);
  await expect(button(page, "Keep job location")).toHaveCount(0);

  await input(page, "job_location").fill("Customer yard");
  await choose(page, `F${N}`, assets.twin.asset_code);
  await expect(input(page, "job_location")).toHaveValue("Customer yard");
  await shot(page, "asset-location-choice");
  await button(page, "Use asset location").click();
  await expect(input(page, "job_location")).toHaveValue("Workshop");
  await button(page, "Keep job location").click();
  await save(page);
  expect(await stored(wo.id)).toEqual([assets.twin.id, "Bobcat", `SN-${N}`, `33121-${N}`, "Customer yard"]);

  await edit(page, wo.id);
  await choose(page, assets.bare.asset_code, assets.bare.asset_code);
  await save(page);
  expect(await stored(wo.id)).toEqual([assets.bare.id, "Loader", null, null, "Customer yard"]);
});

test("searching, Escape, the same asset and unrelated edits change no details; Cancel Edit saves nothing", async ({ page }) => {
  const wo = await card();
  // The register changed after the Job Card was made: the card keeps its own copy.
  await prisma.work_orders.update({ where: { id: wo.id }, data: { plate_number: "OLD-PLATE", serial_number: "OLD-SERIAL" } });
  const own = [assets.old.id, "Bobcat", "OLD-SERIAL", "OLD-PLATE", "spare"];
  await edit(page, wo.id);
  expect(await values(page)).toEqual(own);
  // Keyboard only: type, no match, Escape.
  await focusField(page);
  await page.keyboard.type("no such machine");
  await expect(page.getByText(/No asset matches “no such machine”/)).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox", { name: "Machines and assets" })).toHaveCount(0);
  await expect(field(page)).toHaveValue(`${assets.old.asset_code} - ${NAME}`);
  // The same asset again.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.type(assets.old.asset_code);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  expect(await values(page)).toEqual(own);
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  await page.locator('textarea[name="operator_complaint"]').fill("Leak at the left hose");
  await save(page);
  expect(await stored(wo.id)).toEqual(own);

  await edit(page, wo.id);
  await focusField(page);
  await page.keyboard.type(assets.twin.asset_code);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  expect((await values(page))[0]).toBe(assets.twin.id);
  // Back to its own asset: its own details again.
  await choose(page, assets.old.asset_code, assets.old.asset_code);
  expect(await values(page)).toEqual(own);
  await choose(page, assets.twin.asset_code, assets.twin.asset_code);
  await button(page, "Cancel Edit").click();
  await button(page, "Discard Changes").click();
  await page.waitForURL((url) => !url.pathname.endsWith("/edit"));
  expect(await stored(wo.id)).toEqual(own);
});

test("No asset selected asks first; a typed location stays", async ({ page }) => {
  const wo = await card("Bay 2");
  await edit(page, wo.id);
  await field(page).click();
  await page.getByRole("option", { name: "No asset selected" }).click();
  await button(page, "Keep Asset").click();
  expect((await values(page))[0]).toBe(assets.old.id);
  await field(page).click();
  await page.getByRole("option", { name: "No asset selected" }).click();
  await button(page, "Remove Asset").click();
  expect(await values(page)).toEqual(["", "", "", "", "Bay 2"]);
  await save(page);
  expect(await stored(wo.id)).toEqual([null, null, null, null, "Bay 2"]);
});

test("an asset removed or changed meanwhile is refused; the latest details are shown and can be saved", async ({ page }) => {
  const wo = await card();
  await edit(page, wo.id);
  await choose(page, assets.twin.asset_code, assets.twin.asset_code);
  await prisma.assets.update({ where: { id: assets.twin.id }, data: { deleted_at: new Date() } });
  await button(page, "Save Changes").click();
  await expect(page.getByRole("alert").filter({ hasText: "no longer available" })).toBeVisible();
  await prisma.assets.update({ where: { id: assets.twin.id }, data: { deleted_at: null, plate_number: `NEW-${N}` } });
  await button(page, "Save Changes").click();
  await expect(page.getByRole("alert").filter({ hasText: "changed since you opened this page" })).toBeVisible();
  await expect(input(page, "plate_number")).toHaveValue(`NEW-${N}`);
  expect((await stored(wo.id))[0]).toBe(assets.old.id);
  await save(page);
  expect(await stored(wo.id)).toEqual([assets.twin.id, "Bobcat", `SN-${N}`, `NEW-${N}`, "Workshop"]);
  await prisma.assets.update({ where: { id: assets.twin.id }, data: { plate_number: `33121-${N}` } });
});

test("phone width: the list fits and works", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  const wo = await card();
  await edit(page, wo.id);
  await field(page).click();
  await page.keyboard.type(NAME);
  const row = option(page, assets.twin.asset_code);
  const box = (await row.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await shot(page, "asset-search-phone");
  await row.click();
  await expect(input(page, "plate_number")).toHaveValue(`33121-${N}`);
});

test("a closed Job Card and a user without the edit permission cannot open the editor", async ({ page, browser }) => {
  const closed = await card("spare", "Closed");
  await open(page, DATA_ENTRY, `/maintenance/work-orders/${closed.id}/edit`);
  await page.waitForURL(/not-editable/);
  const wo = await card();
  const other = await (await browser.newContext()).newPage();
  await login(other, "technician@recafco.com", DATA_ENTRY.password).catch(() => {});
  await other.goto(`/maintenance/work-orders/${wo.id}/edit`);
  await expect(field(other)).toHaveCount(0);
  await expect(other.locator('input[name="plate_number"]')).toHaveCount(0);
  await other.context().close();
});
