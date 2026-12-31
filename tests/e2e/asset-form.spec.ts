import { PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";

import { DATA_ENTRY, MANAGER, installCriticalPopupHandler, login } from "./helpers";

// Add Asset / Edit Asset in the browser. Writes assets: disposable *_test
// database only (the app under test must use the same one).
const prisma = new PrismaClient();
const RUN = `E2E-MMS-${Date.now()}`;
const TECHNICIAN = { email: "technician@recafco.com", password: DATA_ENTRY.password };
const dialog = (page: Page) => page.getByRole("dialog").filter({ has: page.locator("#large-form-modal-heading") });
const register = (page: Page, title: string) => page.getByRole("dialog").filter({ hasText: title }).filter({ has: page.getByPlaceholder(/Search by asset/) });
const code = async (page: Page) => (await dialog(page).getByText(/^AST-[A-Z]+-\d{4}$/).innerText()).trim();
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};
const summary = async (page: Page, title: string) =>
  Number((await page.locator("section").first().locator("div.rounded-md.border").filter({ hasText: title }).first().locator("span").first().innerText()).replace(/,/g, ""));

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("Use a disposable *_test database.");
  await prisma.notifications.updateMany({ where: { read_at: null }, data: { read_at: new Date(), is_read: true } });
});
test.afterAll(() => prisma.$disconnect());

test("1. Data Entry adds a car from the overview; the reference and the counts are right", async ({ page }) => {
  await installCriticalPopupHandler(page);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
  await page.goto("/assets");
  await expect(page.getByRole("link", { name: "Import Excel" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Manage Categories" })).toHaveCount(0);
  const before = await summary(page, "Total Assets");

  await page.getByRole("link", { name: "Add Asset" }).click();
  const form = dialog(page);
  await expect(form.getByRole("heading", { name: "Add Asset" })).toBeVisible();
  await expect(form.getByLabel(/Asset Type/)).toBeFocused();
  await form.getByRole("button", { name: "Add Asset" }).click();
  await expect(form.getByText("Select an asset type.")).toBeVisible();
  await expect(form.getByText(/Enter the make or asset name/)).toBeVisible();
  await expect(form.getByLabel("Asset Type *")).toBeFocused();

  await form.getByLabel("Asset Type *").selectOption("Car");
  await form.getByLabel("Make / Asset Name *").fill(`${RUN} Toyota - Camry`);
  await form.getByLabel("Model / Year").fill("2022");
  await form.getByLabel("File No.").fill("61461");
  await form.getByLabel("Plate No.").fill("12/34567");
  await form.getByLabel("Chassis No.").fill("JTDBR32E720012345");
  await form.getByLabel("Colour").fill("White");
  await form.getByLabel("Registration Expires On").fill("2026-12-30");
  await expect(form.getByText("30 Dec 2026", { exact: true })).toBeVisible();
  // Status is shown, not editable.
  await expect(form.getByText("New assets start as Active.")).toBeVisible();
  await expect(form.locator("select[name=status]")).toHaveCount(0);
  await shot(page, "after-new-car-filled");

  await form.getByRole("button", { name: "Add Asset" }).dblclick();
  await expect(form.getByText("Asset added", { exact: true })).toBeVisible();
  await shot(page, "after-saved");
  const saved = await code(page);
  expect(await prisma.assets.count({ where: { asset_name: `${RUN} Toyota - Camry` } })).toBe(1);
  await form.getByRole("button", { name: "Done" }).click();
  await expect(form).toHaveCount(0);
  await expect(page).toHaveURL(/\/assets$/);
  await expect.poll(() => summary(page, "Total Assets")).toBe(before + 1);

  const row = await prisma.assets.findUniqueOrThrow({ where: { asset_code: saved } });
  await page.goto(`/assets/${row.id}`);
  for (const value of ["2022", "61461", "White", "12/34567", "JTDBR32E720012345"]) await expect(page.getByText(value, { exact: true })).toBeVisible();
  await expect(page.getByText("Registration Expires On").locator("..")).toContainText("Dec 30, 2026");
  await page.goto(`/assets/${row.id}?tab=history`);
  await expect(page.getByText(`Created asset ${saved}`).first()).toBeVisible();
  await expect(page.getByText(/· by /).first()).toBeVisible();
});

test("2. From the Generator register: type is chosen, search and filters come back", async ({ page }) => {
  await installCriticalPopupHandler(page);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
  await page.goto("/assets");
  await page.getByRole("button", { name: /^Generator/ }).click();
  const list = register(page, "Generator Assets");
  await list.getByPlaceholder(/Search by asset/).fill("GEN-00");
  await list.locator("select").first().selectOption("Active");
  await expect(list.getByRole("link", { name: "Send to Site" })).toHaveCount(0);
  await list.getByRole("link", { name: "Add Asset" }).click();
  const form = dialog(page);
  await expect(form.getByLabel("Asset Type *")).toHaveValue("Generator");
  await expect(form.getByLabel("Plate No.")).toHaveCount(0);
  await form.getByLabel("Make / Asset Name *").fill(`${RUN} Perkins`);
  await form.getByLabel("Model / Specification").fill("320 KVA");
  await form.getByRole("button", { name: "More details" }).click();
  await form.getByLabel("Colour").fill("Yellow");
  // A filled field can no longer be hidden, and survives a type change.
  await expect(form.getByRole("button", { name: /details/ })).toHaveCount(0);
  await form.getByLabel("Asset Type *").selectOption("Car");
  await expect(form.getByLabel("Colour")).toHaveValue("Yellow");
  await form.getByLabel("Asset Type *").selectOption("Generator");
  await expect(form.getByLabel("Colour")).toHaveValue("Yellow");
  await form.getByRole("button", { name: "Add Asset" }).click();
  await expect(form.getByText("Asset added", { exact: true })).toBeVisible();
  const saved = await code(page);
  await form.getByRole("button", { name: "Done" }).click();
  await expect(list.getByPlaceholder(/Search by asset/)).toHaveValue("GEN-00");
  await expect(list.locator("select").first()).toHaveValue("Active");
  await expect(list.getByText(saved)).toBeVisible();

  // View → tab → Back to the same register; and the browser's own Back.
  await list.getByRole("row").filter({ hasText: saved }).getByRole("link", { name: "View" }).click();
  await expect(page.getByRole("heading", { name: `${RUN} Perkins` })).toBeVisible();
  await page.getByRole("navigation", { name: "Asset sections" }).getByRole("link", { name: "History", exact: true }).click();
  await page.getByRole("link", { name: "Back to Assets & Equipment" }).click();
  await expect(list.getByPlaceholder(/Search by asset/)).toHaveValue("GEN-00");
  await list.getByRole("link", { name: "View" }).first().click();
  await expect(page.getByRole("link", { name: "Edit Asset", exact: true })).toBeVisible();
  await page.goBack();
  await expect(list.getByPlaceholder(/Search by asset/)).toHaveValue("GEN-00");
  await page.reload();
  await expect(list.getByPlaceholder(/Search by asset/)).toHaveValue("GEN-00");
  await list.getByRole("button", { name: "Close" }).click();
  await expect(list).toHaveCount(0);
  await expect(page).toHaveURL(/\/assets$/);
});

test("3. Data Entry edits a Manager's asset from the row and from its page; cancel asks first", async ({ page }) => {
  const manager = (await prisma.auth_users.findUniqueOrThrow({ where: { email: MANAGER.email } })).profile_id;
  const row = await prisma.assets.create({ data: { asset_code: `AST-TST-${Date.now()}`, asset_name: `${RUN} Manager Car`, category: "Car", model_year: 2019, notes: "Excel Sr#: 5 | File #: 1 | Colour: Grey", created_by: manager } });
  await installCriticalPopupHandler(page);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
  await page.goto("/assets");
  await page.getByRole("link", { name: "View All Assets" }).click();
  const list = register(page, "All Assets");
  await expect(list.getByRole("link", { name: "Add Asset" })).toBeVisible();
  await list.getByPlaceholder(/Search by asset/).fill(RUN);
  await list.getByRole("link", { name: `Edit Asset ${row.asset_code}` }).click();
  const form = dialog(page);
  await form.getByLabel("Plate No.").fill("99/1");
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Discard changes?")).toBeVisible();
  await page.getByRole("button", { name: "Continue Editing" }).click();
  await expect(form.getByLabel("Plate No.")).toHaveValue("99/1");
  await form.getByRole("button", { name: "Save Changes" }).click();
  await expect(form.getByText("Changes saved")).toBeVisible();
  await expect(form.getByText("Updated: Plate No.")).toBeVisible();
  await form.getByRole("button", { name: "Done" }).click();
  await expect(list.getByRole("row").filter({ hasText: row.asset_code })).toContainText("99/1");

  // Someone else changes it while the form is open: nothing is overwritten.
  await page.goto(`/assets/${row.id}`);
  await page.getByRole("link", { name: "Edit Asset", exact: true }).click();
  await form.getByLabel("Remarks").fill("mine");
  await prisma.assets.update({ where: { id: row.id }, data: { remarks: "theirs" } });
  await form.getByRole("button", { name: "Save Changes" }).click();
  await expect(form.getByRole("alert")).toContainText("changed by someone else");
  await expect(form.getByLabel("Remarks")).toHaveValue("mine");
  await form.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(form).toHaveCount(0);
  const now = await prisma.assets.findUniqueOrThrow({ where: { id: row.id } });
  expect([now.remarks, now.plate_number, now.notes, now.model_year]).toEqual(["theirs", "99/1", "Excel Sr#: 5 | File #: 1 | Colour: Grey", 2019]);
});

test("4. A lost connection keeps the entries and does not save twice", async ({ page }) => {
  await installCriticalPopupHandler(page);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
  await page.goto("/assets?new_asset=1&asset_type=Car");
  const form = dialog(page);
  await form.getByLabel("Make / Asset Name *").fill(`${RUN} Lost`);
  // The save reaches the server; its answer does not come back.
  let lost = false;
  await page.route((url) => url.pathname === "/assets", async (route) => {
    if (lost || route.request().method() !== "POST") return route.fallback();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await form.getByRole("button", { name: "Add Asset" }).click();
  await expect(form.getByRole("alert")).toContainText("connection was lost");
  await expect(form.getByLabel("Make / Asset Name *")).toHaveValue(`${RUN} Lost`);
  await form.getByRole("button", { name: "Add Asset" }).click();
  await expect(form.getByText("Asset added", { exact: true })).toBeVisible();
  expect(await prisma.assets.count({ where: { asset_name: `${RUN} Lost` } })).toBe(1);
});

test("5. Manager keeps status, types and import; a Technician gets nothing", async ({ page, browser }) => {
  await installCriticalPopupHandler(page);
  await login(page, MANAGER.email, MANAGER.password);
  await page.goto("/assets");
  await expect(page.getByRole("link", { name: "Import Excel" })).toBeVisible();
  await page.goto("/assets/new");
  await expect(dialog(page).locator("select[name=status]")).toHaveValue("Active");

  const other = await (await browser.newContext()).newPage();
  await installCriticalPopupHandler(other);
  await other.goto("/login");
  await other.locator('input[name="email"]').fill(TECHNICIAN.email);
  await other.locator('input[name="password"]').fill(TECHNICIAN.password);
  await other.getByRole("button", { name: "Sign in" }).click();
  await other.waitForURL((url) => !url.pathname.startsWith("/login"));
  const car = await prisma.assets.findFirstOrThrow({ where: { deleted_at: null, category: "Car" } });
  for (const path of ["/assets", "/assets?new_asset=1", "/assets/new", `/assets/${car.id}/edit`, `/assets/${car.id}?edit_asset=1`]) {
    await other.goto(path);
    await expect(other.getByRole("dialog").filter({ hasText: "Make / Asset Name" })).toHaveCount(0);
    await expect(other).not.toHaveURL(/\/assets/);
  }
  await other.context().close();
});

const typeDialog = (page: Page) => page.getByRole("dialog", { name: "Add New Asset Type" });

for (const [who, user] of [["Data Entry", DATA_ENTRY], ["Manager", MANAGER]] as const) {
  test(`7. ${who} adds a missing type, uses it, and finds it again`, async ({ page }) => {
    const name = `Air Dryer ${who === "Manager" ? "M" : "D"}${Date.now()}`;
    await installCriticalPopupHandler(page);
    await login(page, user.email, user.password);
    await page.goto("/assets?new_asset=1");
    const form = dialog(page);
    const type = form.getByLabel("Asset Type *");
    const small = typeDialog(page);
    await expect(type).toBeFocused();
    // The arrow opens the list; it never lands on the action by itself.
    await page.keyboard.press("ArrowDown");
    await expect(small).toHaveCount(0);
    await expect(type).toHaveValue("");
    await page.keyboard.press("Escape");
    const options = await type.locator("option").allInnerTexts();
    expect(options.filter((o) => !o.startsWith("Select"))[0]).toBe("+ Add New Asset Type");
    expect(options).not.toContain("Needs Review");

    // Opening and cancelling is not a change: the form closes without asking.
    await type.selectOption("+ Add New Asset Type");
    await expect(small.getByLabel("Asset Type Name")).toBeFocused();
    await expect(type).toHaveValue("");
    await small.getByLabel("Asset Type Name").fill("Nothing");
    await page.keyboard.press("Escape");
    await expect(small).toHaveCount(0);
    await expect(type).toBeFocused();
    await form.getByRole("button", { name: "Cancel" }).click();
    await expect(form).toHaveCount(0);

    // With entries: Cancel keeps the type and every value.
    await page.goto("/assets?new_asset=1&asset_type=Car");
    const entries = { "Make / Asset Name *": `${RUN} Atlas ${who}`, "File No.": "77", "Plate No.": "5/55", "Colour": "Blue", "Remarks": "typed before", "Registration Expires On": "2027-02-03" };
    for (const [label, value] of Object.entries(entries)) await form.getByLabel(label).fill(value);
    const kept = async () => { for (const [label, value] of Object.entries(entries)) await expect(form.getByLabel(label)).toHaveValue(value); };
    await type.selectOption("+ Add New Asset Type");
    await small.getByRole("button", { name: "Cancel" }).click();
    await expect(small).toHaveCount(0);
    await expect(type).toHaveValue("Car");
    await kept();

    // An existing type is offered, not duplicated.
    await type.selectOption("+ Add New Asset Type");
    await small.getByRole("button", { name: "Save & Select" }).click();
    await expect(small.getByRole("alert")).toContainText("Enter the asset type name");
    await small.getByLabel("Asset Type Name").fill("  GENERATOR ");
    await small.getByRole("button", { name: "Save & Select" }).click();
    await expect(small.getByRole("alert")).toContainText('"Generator" already exists');
    await shot(page, `type-exists-${who.replace(" ", "-")}`);
    await small.getByRole("button", { name: "Select Generator" }).click();
    await expect(type).toHaveValue("Generator");
    await kept();

    // Save & Select, pressed twice.
    await type.selectOption("+ Add New Asset Type");
    await small.getByLabel("Asset Type Name").fill(name.toLowerCase());
    await shot(page, `type-dialog-${who.replace(" ", "-")}`);
    await small.getByRole("button", { name: "Save & Select" }).dblclick();
    await expect(small).toHaveCount(0);
    await expect(type).toHaveValue(name);
    await expect(form.getByText(`"${name}" was added and selected.`)).toBeVisible();
    await kept();
    await shot(page, `type-selected-${who.replace(" ", "-")}`);
    expect(await prisma.asset_categories.count({ where: { name: { equals: name, mode: "insensitive" } } })).toBe(1);

    // Still listed after a reload, before any asset uses it.
    const second = await page.context().newPage();
    await second.goto("/assets?new_asset=1");
    await expect(dialog(second).getByRole("option", { name, exact: true })).toHaveCount(1);
    await second.close();

    await form.getByRole("button", { name: "Add Asset" }).click();
    await expect(form.getByText("Asset added", { exact: true })).toBeVisible();
    await form.getByRole("button", { name: "Done" }).click();
    await page.goto("/assets");
    await page.getByRole("button", { name: new RegExp(`^${name}`) }).click();
    await expect(register(page, `${name} Assets`).getByText(`${RUN} Atlas ${who}`)).toBeVisible();
    await page.reload();
    await expect(register(page, `${name} Assets`).getByText(`${RUN} Atlas ${who}`)).toBeVisible();
    await shot(page, `type-register-${who.replace(" ", "-")}`);
  });
}

test("8. Edit Asset: a new type from the list, an imported Needs Review asset, and phone size", async ({ page }) => {
  const row = await prisma.assets.create({ data: { asset_code: `AST-RVW-${Date.now()}`, asset_name: `${RUN} Imported`, category: "Needs Review", plate_number: "8/8" } });
  await installCriticalPopupHandler(page);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
  await page.goto("/assets");
  await expect(page.getByRole("button", { name: /^Needs Review/ })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/assets/${row.id}?edit_asset=1`);
  const form = dialog(page);
  const type = form.getByLabel("Asset Type *");
  await expect(type).toHaveValue("Needs Review");
  await form.getByLabel("Remarks").fill("sorted");
  await type.selectOption("+ Add New Asset Type");
  const small = typeDialog(page);
  for (const button of ["Cancel", "Save & Select"]) await expect(small.getByRole("button", { name: button })).toBeInViewport({ ratio: 1 });
  await shot(page, "type-dialog-390");
  const name = `Dehumidifier ${Date.now()}`;
  await small.getByLabel("Asset Type Name").fill(name);
  await page.keyboard.press("Enter");
  await expect(type).toHaveValue(name);
  await expect(form.getByLabel("Remarks")).toHaveValue("sorted");
  await form.getByRole("button", { name: "Save Changes" }).click();
  await expect(form.getByText("Changes saved")).toBeVisible();
  const now = await prisma.assets.findUniqueOrThrow({ where: { id: row.id } });
  expect([now.category, now.remarks, now.plate_number, now.asset_code]).toEqual([name, "sorted", "8/8", row.asset_code]);
});

for (const [width, height] of [[1366, 768], [1920, 1080], [390, 844]] as const) {
  test(`6. Layout and keyboard at ${width} × ${height}`, async ({ page }) => {
    await installCriticalPopupHandler(page);
    // The sign-in helper looks for a dashboard line that phones do not show.
    await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
    await page.setViewportSize({ width, height });
    const long = `${RUN} ${"Very long equipment name ".repeat(5)}`.slice(0, 160).trim();
    const gen = await prisma.assets.findUniqueOrThrow({ where: { asset_code: "AST-GEN-0001" } });
    const car = await prisma.assets.findUniqueOrThrow({ where: { asset_code: "AST-CAR-0001" } });
    for (const [name, path] of [["new-car", "/assets?asset_type=Car&new_asset=1"], ["new-generator", "/assets?asset_type=Generator&new_asset=1"], ["edit-car", `/assets/${car.id}?edit_asset=1`], ["edit-generator", `/assets/${gen.id}?edit_asset=1`]]) {
      await page.goto(path);
      const form = dialog(page);
      await expect(form.getByLabel("Make / Asset Name *")).toBeFocused();
      const box = (await form.boundingBox())!;
      if (width >= 1366) {
        expect(box.width).toBeGreaterThanOrEqual(860);
        expect(box.width).toBeLessThanOrEqual(920);
        expect(Math.abs(box.x + box.width / 2 - width / 2)).toBeLessThan(10);
      }
      const save = form.getByRole("button", { name: name.startsWith("new") ? "Add Asset" : "Save Changes" });
      await expect(save).toBeInViewport({ ratio: 1 });
      await expect(form.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });
      expect(await form.evaluate((el) => [...el.querySelectorAll("*")].filter((n) => n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX === "auto").length)).toBe(0);
      expect(await form.locator("label").first().evaluate((el) => [getComputedStyle(el).fontSize, getComputedStyle(el).fontWeight])).toEqual(["14px", "600"]);
      await shot(page, `after-${name}-${width}`);
      await form.getByLabel("Remarks").scrollIntoViewIfNeeded();
      await shot(page, `after-${name}-${width}-bottom`);
      await expect(save).toBeInViewport({ ratio: 1 });
    }
    await page.goto("/assets?asset_type=Car&new_asset=1");
    const form = dialog(page);
    await form.getByLabel("Make / Asset Name *").fill(long);
    // Tab stays in the dialog: past the last button comes the first control.
    await form.getByRole("button", { name: "Add Asset" }).focus();
    await page.keyboard.press("Tab");
    await expect(form.getByRole("button", { name: "Close" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByText("Discard changes?")).toBeVisible();
    await page.getByRole("button", { name: "Continue Editing" }).click();
    await form.getByLabel("Make / Asset Name *").focus();
    await page.keyboard.press("Enter");
    await expect(form.getByText("Asset added", { exact: true })).toBeVisible();
    const box = (await form.boundingBox())!;
    const name = (await form.getByText(long).boundingBox())!;
    expect(name.x + name.width).toBeLessThanOrEqual(box.x + box.width);
  });
}
