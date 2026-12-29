import { test, expect, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_PREFIX, installCriticalPopupHandler, login } from "./helpers";

/**
 * RECAFCO MMS — New Materials Request (General Inventory): removing a row and
 * adding a replacement must never lose a material. Each case compares what is
 * on screen, what the browser submits and what the database holds.
 * DISPOSABLE local database only (name ending in _test).
 */

const ENTRY_POINTS = [
  ["popup", "/store/parts-requests?newRequest=1"],
  ["standalone page", "/store/parts-requests/new"],
] as const;
const ROWS = 8;
const prisma = new PrismaClient();

// Every material has its own quantity, price, basis and details. Even ones are
// bought by the BOX of 12 and stocked in PCS, so their price basis is chosen.
type Material = { name: string; quantity: number; price: number; twoUnits: boolean; basis: "purchase_unit" | "stock_unit" };
const materials = (tag: string): Material[] =>
  Array.from({ length: 12 }, (_, i) => ({
    name: `${E2E_PREFIX}-${tag}-${String(i + 1).padStart(2, "0")}`,
    quantity: i + 1,
    // Low enough that no line needs the large-total confirmation.
    price: Number((0.511 + i / 10).toFixed(3)),
    twoUnits: i % 2 === 1,
    basis: i % 4 === 1 ? "stock_unit" : "purchase_unit",
  }));

// One sign-in for the whole file, so the sign-in rate limit is never reached.
let session: Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["storageState"]>>;

test.beforeAll(async ({ browser }) => {
  const database = new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname;
  if (!database.endsWith("_test")) throw new Error("This suite writes requests: use a disposable *_test database.");
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  const page = await context.newPage();
  await installCriticalPopupHandler(page);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
  session = await context.storageState();
  await context.close();
});
test.afterAll(() => prisma.$disconnect());

async function seed(items: Material[]) {
  const { profile_id } = await prisma.auth_users.findFirstOrThrow({ where: { email: DATA_ENTRY.email }, select: { profile_id: true } });
  await prisma.offline_inventory_movements.createMany({
    data: items.map((m) => ({ movement_type: "OPENING_STOCK", movement_date: new Date(), manual_material_name: m.name, category: "Other", quantity: 0, unit: "PCS", created_by: profile_id })),
  });
  await prisma.inventory_material_settings.createMany({
    data: items.map((m) => ({ manual_material_name: m.name, unit: "PCS", ...(m.twoUnits ? { purchase_unit: "BOX", conversion_quantity: 12 } : {}), created_by: profile_id })),
  });
}

async function openForm(page: Page, url: string) {
  await installCriticalPopupHandler(page);
  await page.context().addCookies(session.cookies);
  await page.goto(url);
  await expect(page.locator('[name="purpose"]')).toHaveCount(1);
  await page.locator('[name="purpose"]').fill("E2E replace rows");
}

const field = (page: Page, name: string, position: number) => page.locator(`[name^="${name}_"]`).nth(position);
const addButton = (page: Page) => page.getByRole("button", { name: "Add another material" });
const removeRow = (page: Page, position: number) => page.getByRole("button", { name: new RegExp(`^Remove item ${position + 1}(:|$)`) }).click();

async function pick(page: Page, position: number, m: Material) {
  await field(page, "material_name", position).fill(m.name);
  await page.getByRole("option").filter({ has: page.getByText(m.name, { exact: true }) }).click();
  await field(page, "quantity", position).fill(String(m.quantity));
}

async function fillRow(page: Page, position: number, m: Material) {
  await pick(page, position, m);
  await field(page, "unit_price", position).fill(String(m.price));
  if (m.twoUnits) {
    await page.getByRole("radiogroup", { name: `Price basis, item ${position + 1}` }).getByRole("radio", { name: m.basis === "stock_unit" ? "1 PCS" : "1 BOX" }).click();
  }
  const details = page.getByRole("button", { name: new RegExp(`^More details, item ${position + 1}(,|$)`) });
  await details.click();
  for (const name of ["description", "supplier", "remarks"]) await page.locator(`input[name^="${name}_"]`).nth(position).fill(`${name} of ${m.name}`);
  await details.click();
}

/** Submits and returns the material names sent by the browser and the rows saved in the database. */
async function submit(page: Page) {
  const sent = page.waitForRequest((r) => r.method() === "POST" && (r.postData() ?? "").includes("material_name_"));
  await page.getByRole("button", { name: "Submit Materials Request" }).click();
  const request = await sent;
  const form = await new Response(new Uint8Array(request.postDataBuffer()!), { headers: { "content-type": request.headers()["content-type"] } }).formData();
  const submitted = [...form].flatMap(([key, value]) => {
    const row = key.match(/material_name_(\d+)$/)?.[1];
    return row !== undefined && value ? [{ row: Number(row), name: String(value) }] : [];
  });
  await page.waitForURL(/genPreview=/);
  const id = new URL(page.url()).searchParams.get("genPreview")!;
  const saved = await prisma.general_inventory_request_items.findMany({ where: { request_id: id } });
  return { submitted, saved };
}

const expectedRow = (m: Material) => ({
  name: m.name,
  quantity: m.quantity,
  unit: m.twoUnits ? "BOX" : "PCS",
  stockQuantity: m.twoUnits ? m.quantity * 12 : m.quantity,
  price: m.price,
  basis: m.basis,
  description: `description of ${m.name}`,
  supplier: `supplier of ${m.name}`,
  remarks: `remarks of ${m.name}`,
});
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

for (const [where, url] of ENTRY_POINTS) {
  // Positions removed one after another; each is followed by a new material.
  for (const [label, removals] of [
    ["a middle row", [3]],
    ["the first row", [0]],
    ["the last row", [7]],
    ["several rows in turn", [2, 7, 0, 4]],
  ] as const) {
    test(`${where}: replacing ${label} of 8 keeps all 8 materials`, async ({ page }) => {
      const all = materials(`${where === "popup" ? "P" : "S"}${removals.join("")}`);
      await seed(all);
      await openForm(page, url);

      const visible = all.slice(0, ROWS);
      for (const [i, m] of visible.entries()) {
        if (i > 0) await addButton(page).click();
        await fillRow(page, i, m);
      }
      await expect(addButton(page)).toHaveCount(0);

      for (const [i, position] of removals.entries()) {
        await removeRow(page, position);
        visible.splice(position, 1);
        await addButton(page).click();
        visible.push(all[ROWS + i]);
        await fillRow(page, ROWS - 1, all[ROWS + i]);
        await expect(addButton(page)).toHaveCount(0);
      }
      await expect(page.locator('[name^="material_name_"]')).toHaveCount(ROWS);
      expect(await page.locator('[name^="material_name_"]').evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value))).toEqual(visible.map((m) => m.name));

      const { submitted, saved } = await submit(page);
      console.log(`${where}, ${label}: on screen ${visible.length}, submitted rows ${submitted.map((s) => s.row).join()}, saved ${saved.length}`);
      expect(submitted.map((s) => s.name)).toEqual(visible.map((m) => m.name));
      expect(
        saved
          .map((s) => ({
            name: s.material_name,
            quantity: Number(s.quantity_requested),
            unit: s.unit,
            stockQuantity: Number(s.request_quantity),
            price: Number(s.entered_unit_price),
            basis: s.price_basis,
            description: s.description,
            supplier: s.supplier,
            remarks: s.remarks,
          }))
          .sort(byName)
      ).toEqual(visible.map(expectedRow).sort(byName));
    });
  }

  // Two materials, first with six blank rows between them, then alone.
  for (const [label, tag, visibleRows] of [
    ["eight visible rows, six blank", "eight", ROWS],
    ["only two visible rows", "two", 2],
  ] as const) {
    test(`${where}: two materials with ${label} are saved once each`, async ({ page }) => {
      const [first, second] = materials(`${where === "popup" ? "P" : "S"}-${tag}`);
      await seed([first, second]);
      await openForm(page, url);
      for (let i = 1; i < ROWS; i++) await addButton(page).click();
      // Remove from the top, then add one: the last row is always a replacement.
      for (let left = ROWS; left >= visibleRows; left--) await removeRow(page, 0);
      await addButton(page).click();
      await expect(page.locator('[name^="material_name_"]')).toHaveCount(visibleRows);
      await pick(page, 0, first);
      await pick(page, visibleRows - 1, second);

      const { submitted, saved } = await submit(page);
      console.log(`${where}, ${label}: submitted rows ${submitted.map((s) => s.row).join()}, saved ${saved.length}`);
      expect(submitted).toEqual([{ row: 0, name: first.name }, { row: visibleRows - 1, name: second.name }]);
      expect(saved.map((s) => [s.material_name, Number(s.quantity_requested)]).sort()).toEqual([[first.name, 1], [second.name, 2]]);
    });
  }
}
