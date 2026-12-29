import { test, expect, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login, seedOpeningStock } from "./helpers";

/**
 * RECAFCO MMS — New Materials Request (General Inventory), Manager override:
 * a large estimated total shows the same confirmation box as an Inventory
 * material, so the request can be confirmed and saved. Ordinary totals need
 * no extra step, and only a Manager / Super Admin can use the override.
 * DISPOSABLE local database only (name ending in _test).
 */

const ENTRY_POINTS = [
  ["popup", "/store/parts-requests?newRequest=1"],
  ["standalone page", "/store/parts-requests/new"],
] as const;
const prisma = new PrismaClient();
type Cookies = Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["cookies"]>>;
let managerCookies: Cookies;
let dataEntryCookies: Cookies;

test.beforeAll(async ({ browser }) => {
  const database = new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname;
  if (!database.endsWith("_test")) throw new Error("This suite writes requests: use a disposable *_test database.");
  const signIn = async (user: { email: string; password: string }) => {
    const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
    const page = await context.newPage();
    await installCriticalPopupHandler(page);
    await login(page, user.email, user.password);
    const cookies = await context.cookies();
    await context.close();
    return cookies;
  };
  managerCookies = await signIn(MANAGER);
  dataEntryCookies = await signIn(DATA_ENTRY);
});
test.afterAll(() => prisma.$disconnect());

const row = (page: Page, name: string) => page.locator(`[name="${name}_0"]`);
const overrideBox = (page: Page) => page.getByLabel(/Manager override/);
const confirmBox = (page: Page) => page.getByLabel(/I confirm the price basis is correct/);
const submit = (page: Page) => page.getByRole("button", { name: "Submit Materials Request" });
const savedItems = (name: string) => prisma.general_inventory_request_items.findMany({ where: { material_name: name } });

async function openForm(page: Page, url: string, cookies: Cookies, material: string) {
  await installCriticalPopupHandler(page);
  await page.context().addCookies(cookies);
  await page.goto(url);
  await expect(page.locator('[name="purpose"]')).toHaveCount(1);
  await page.locator('[name="purpose"]').fill("E2E Manager override");
  await row(page, "material_name").fill(material);
  // The search has finished: a late result would clear a validation message.
  await expect(page.getByText("No matching inventory material.")).toBeVisible();
}

for (const [where, url] of ENTRY_POINTS) {
  const name = (label: string) => `${E2E_PREFIX}-override-${where === "popup" ? "P" : "S"}-${label}`;

  test(`${where}: a large override request is saved once, only after confirmation`, async ({ page }) => {
    const material = name("large");
    let posts = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && (r.postData() ?? "").includes("material_name_")) posts++;
    });
    await openForm(page, url, managerCookies, material);
    await overrideBox(page).check();
    await row(page, "unit_price").fill("10");
    await row(page, "quantity").fill("99.99"); // 999.900: just below the limit
    await expect(confirmBox(page)).toHaveCount(0);

    await row(page, "quantity").fill("100"); // 1,000.000: large
    await submit(page).click();
    await expect(page.getByText("Estimated total is 1,000.000 KWD. Please confirm the price basis is correct.")).toBeVisible();
    expect([posts, (await savedItems(material)).length]).toEqual([0, 0]);

    await expect(confirmBox(page)).toBeVisible();
    await confirmBox(page).check();
    await row(page, "quantity").fill("200"); // different figures ask again
    await expect(confirmBox(page)).not.toBeChecked();
    await submit(page).click();
    await expect(page.getByText("Estimated total is 2,000.000 KWD. Please confirm the price basis is correct.")).toBeVisible();
    expect([posts, (await savedItems(material)).length]).toEqual([0, 0]);

    await expect(confirmBox(page)).toBeVisible();
    await confirmBox(page).check();
    await submit(page).dblclick();
    await page.waitForURL(/genPreview=/);
    const saved = await savedItems(material);
    expect(saved.map((s) => [Number(s.quantity_requested), s.unit, Number(s.entered_unit_price), s.price_basis, Number(s.total_price), s.inventory_material_key])).toEqual([
      [200, "PCS", 10, "purchase_unit", 2000, null],
    ]);
    expect(await prisma.offline_inventory_movements.count({ where: { manual_material_name: material } })).toBe(0);
  });

  test(`${where}: an ordinary override request needs no confirmation`, async ({ page }) => {
    const material = name("ordinary");
    await openForm(page, url, managerCookies, material);
    await overrideBox(page).check();
    await row(page, "quantity").fill("5");
    await row(page, "unit_price").fill("2");
    await expect(confirmBox(page)).toHaveCount(0);
    await submit(page).click();
    await page.waitForURL(/genPreview=/);
    expect((await savedItems(material)).map((s) => [Number(s.quantity_requested), Number(s.total_price)])).toEqual([[5, 10]]);
  });

  test(`${where}: Data Entry cannot use the override, even with a changed submission`, async ({ page }) => {
    const missing = name("refused");
    const linked = name("linked");
    await seedOpeningStock(linked, 0);
    await openForm(page, url, dataEntryCookies, missing);
    await row(page, "quantity").fill("100");
    await row(page, "unit_price").fill("20");
    await expect(page.getByText("Material not found in Inventory.")).toBeVisible();
    await expect(overrideBox(page)).toHaveCount(0);
    await expect(confirmBox(page)).toHaveCount(0);
    await submit(page).click();
    await expect(page.getByText(`"${missing}" is not in Inventory. Add this material in Inventory first`)).toBeVisible();

    // A valid request, rewritten on its way out to claim the override.
    await row(page, "material_name").fill(linked);
    await page.getByRole("option").filter({ has: page.getByText(linked, { exact: true }) }).click();
    await row(page, "unit_price").fill("1");
    let rewritten = false;
    await page.route("**/*", async (route) => {
      const body = route.request().postData() ?? "";
      if (route.request().method() !== "POST" || !body.includes("material_name_0")) return route.continue();
      const changed = body.replace(/material_key_0"(\r\n\r\n)[^\r]*/, 'unlinked_override_0"$11').replace(/(material_name_0"\r\n\r\n)[^\r]*/, `$1${missing}`);
      rewritten = changed.includes("unlinked_override_0") && changed.includes(missing);
      await route.continue({ postData: changed });
    });
    await submit(page).click();
    // Refused by the server; the form stays open with its entries.
    await expect(page.getByRole("alert").filter({ hasText: `"${missing}" is not in Inventory. Add this material in Inventory first` })).toBeVisible();
    expect(rewritten).toBe(true);
    expect([(await savedItems(missing)).length, (await savedItems(linked)).length]).toEqual([0, 0]);
  });
}
