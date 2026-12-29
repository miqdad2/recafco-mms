import { test, expect, type Browser, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login } from "./helpers";

/**
 * One delivery, two Receive buttons: the Materials Requests list popup and the
 * request detail page, in both orders, with the second page opened before the
 * first receipt too. A page opened earlier sends exactly what it showed then,
 * so it also proves the server's answer where the button is gone.
 * DISPOSABLE local database only (*_test). The Store Keeper signs in with
 * E2E_STORE_PASSWORD.
 */

const prisma = new PrismaClient();
const STORE = { email: "", password: process.env.E2E_STORE_PASSWORD ?? "" };
type User = { email: string; password: string };
let ids = { de: "", asset: "" };
let n = 0;

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards and stock: use a disposable *_test database.");
  ids = {
    de: (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id,
    asset: (await prisma.assets.findFirstOrThrow({ where: { deleted_at: null } })).id,
  };
  STORE.email = (await prisma.auth_users.findFirstOrThrow({ where: { is_active: true, deleted_at: null, profiles: { roles: { slug: "store_keeper" } } } })).email;
});
// Open pages keep refreshing: close them, or they slow every later test down.
test.afterEach(async ({ browser }) => {
  for (const context of browser.contexts()) await context.close();
});
test.afterAll(() => prisma.$disconnect());

/** An Active Job Card with an approved request for 15. Linked: a coded item with 5 on hand at 7.000. */
async function delivery(linked = true) {
  const name = `${E2E_PREFIX} Delivery ${++n}`;
  const itemKey = `manual:${name.toLowerCase()}|nos`;
  if (linked) {
    await prisma.offline_inventory_movements.create({
      data: { movement_type: "OPENING_STOCK", movement_date: new Date("2026-12-01"), manual_material_name: name, category: "Other", quantity: 5, unit: "Nos", unit_cost: 7, total_cost: 35, created_by: ids.de },
    });
    await prisma.inventory_material_settings.create({ data: { manual_material_name: name, unit: "Nos", item_code: `${E2E_PREFIX}-${n}`, created_by: ids.de } });
  }
  const wo = await prisma.work_orders.create({
    data: { ordered_by: "E2E-MMS-Test", created_by: ids.de, asset_id: ids.asset, maintenance_type: "Repair", worker_type: "Auto", priority: "Normal", status: "In Progress", operator_complaint: name },
  });
  const pr = await prisma.parts_requests.create({
    data: {
      work_order_id: wo.id, requested_by: ids.de, created_by: ids.de, status: "Approved",
      parts_request_items: { create: [{ description: name, quantity_requested: 15, unit: "Nos", inventory_material_key: linked ? itemKey : null }] },
    },
  });
  return { name, linked, id: pr.id, list: `/store/parts-requests?tab=all&sendPreview=${pr.id}`, detail: `/store/parts-requests/${pr.id}` };
}
type Delivery = Awaited<ReturnType<typeof delivery>>;

/** The database: one receipt of 15 on the one item, 15 received, 0 remaining, cost kept. */
async function assertReceivedOnce(d: Delivery) {
  const rows = await prisma.offline_inventory_movements.findMany({ where: { manual_material_name: { equals: d.name, mode: "insensitive" }, deleted_at: null }, orderBy: { created_at: "asc" } });
  const receipts = rows.filter((r) => r.movement_type === "RECEIVED");
  expect(receipts.map((r) => [Number(r.quantity), r.unit, r.parts_request_id])).toEqual([[15, "Nos", d.id]]);
  expect(new Set(rows.map((r) => r.unit.toLowerCase())).size).toBe(1);
  expect(rows.reduce((s, r) => s + Number(r.quantity), 0)).toBe(d.linked ? 20 : 15);
  const [line] = await prisma.parts_request_items.findMany({ where: { parts_request_id: d.id } });
  expect([Number(line.issued_quantity), Number(line.quantity_requested) - Number(line.issued_quantity)]).toEqual([15, 0]);
  expect((await prisma.parts_requests.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("Issued");
  if (d.linked) {
    // The last priced stock record sets the unit cost: still 7.000, so 20 are worth 140.000.
    const priced = rows.filter((r) => r.unit_cost !== null);
    expect(priced.map((r) => Number(r.unit_cost))).toEqual([7]);
  }
}

const states = new Map<string, Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["cookies"]>>>();
async function as(browser: Browser, user: User, url: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await installCriticalPopupHandler(page);
  if (states.has(user.email)) await context.addCookies(states.get(user.email)!);
  else {
    await login(page, user.email, user.password);
    states.set(user.email, await context.cookies());
  }
  await page.goto(url);
  return page;
}
const listButton = (p: Page) => p.getByRole("dialog").getByRole("button", { name: "Receive Materials", exact: true });
const detailButton = (p: Page) => p.locator("section").getByRole("button", { name: "Receive Materials", exact: true });
async function receiveInList(p: Page) {
  await listButton(p).click();
  await expect(p.getByText("Materials received successfully")).toBeVisible();
}
async function receiveInDetail(p: Page) {
  await detailButton(p).click();
  await expect(p.getByText("Materials received and recorded in Offline Inventory Control.")).toBeVisible();
}
/** Presses the button of a page opened earlier; a live refresh may take the button away first. */
async function pressStale(p: Page, button: (p: Page) => ReturnType<Page["locator"]>) {
  const pressed = await button(p).click({ timeout: 5_000 }).then(() => true, () => false);
  if (pressed) await expect(p.getByText(REFUSED).first()).toBeVisible();
  else await expect(button(p)).toHaveCount(0);
}
const REFUSED = /not ready to receive|cannot be decreased|Enter a quantity received|already been fully/i;

for (const [first, second, label] of [
  [DATA_ENTRY, MANAGER, "Data Entry then Manager"],
  [MANAGER, STORE, "Manager then Store Keeper"],
  [STORE, DATA_ENTRY, "Store Keeper then Data Entry"],
] as const) {
  test(`list, then detail: ${label}`, async ({ browser }) => {
    const d = await delivery();
    const open = await as(browser, second, d.detail); // opened before the first receipt
    await expect(detailButton(open)).toBeVisible();
    await receiveInList(await as(browser, first, d.list));
    await assertReceivedOnce(d);
    await expect(detailButton(await as(browser, second, d.detail))).toHaveCount(0); // a fresh page offers nothing
    await pressStale(open, detailButton);
    await assertReceivedOnce(d);
  });

  test(`detail, then list: ${label}`, async ({ browser }) => {
    const d = await delivery();
    const open = await as(browser, second, d.list);
    await expect(listButton(open)).toBeVisible();
    await receiveInDetail(await as(browser, first, d.detail));
    await assertReceivedOnce(d);
    const fresh = await as(browser, second, "/store/parts-requests?tab=all&q=" + encodeURIComponent(d.name));
    await expect(fresh.locator(`a[href*="sendPreview=${d.id}"]`)).toHaveCount(0);
    await pressStale(open, listButton);
    await assertReceivedOnce(d);
  });
}

test("a page kept from before the receipt: the server refuses its submission, both buttons", async ({ browser }) => {
  for (const second of ["detail", "list"] as const) {
    const d = await delivery();
    const open = await as(browser, MANAGER, d[second]);
    const button = second === "detail" ? detailButton(open) : listButton(open);
    await expect(button).toBeVisible();
    // No live refresh: the page stays exactly as it was opened.
    await open.route("**/*", (route) => (route.request().method() === "GET" && !route.request().isNavigationRequest() ? route.abort() : route.continue()));
    if (second === "detail") await receiveInList(await as(browser, DATA_ENTRY, d.list));
    else await receiveInDetail(await as(browser, DATA_ENTRY, d.detail));
    const [sent] = await Promise.all([open.waitForRequest((r) => r.method() === "POST" && (r.postData() ?? "").includes("issued_")), button.click()]);
    expect(sent.postData() ?? "").toContain(d.id);
    // The server's answer: the popup shows the refusal; the request page comes back as already received.
    if (second === "list") await expect(open.getByText(REFUSED).first()).toBeVisible();
    else await expect(button).toHaveCount(0);
    await assertReceivedOnce(d);
  }
});

test("both buttons at the same moment: one receipt", async ({ browser }) => {
  const d = await delivery();
  const [a, b] = [await as(browser, DATA_ENTRY, d.list), await as(browser, MANAGER, d.detail)];
  await Promise.all([listButton(a).click(), detailButton(b).click()]);
  await expect(async () => assertReceivedOnce(d)).toPass({ timeout: 15_000 });
  await a.waitForTimeout(1500);
  await assertReceivedOnce(d);
});

test("a material new to Inventory: Store Keeper then Data Entry, one receipt and no typed form", async ({ browser }) => {
  const d = await delivery(false);
  await prisma.parts_requests.update({ where: { id: d.id }, data: { status: "Requested" } });
  const waiting = await as(browser, STORE, d.detail);
  await expect(waiting.getByRole("heading", { name: "Items", exact: true })).toBeVisible();
  await expect(waiting.locator('input[name="material_name"]')).toHaveCount(0);
  await prisma.parts_requests.update({ where: { id: d.id }, data: { status: "Approved" } });
  const open = await as(browser, DATA_ENTRY, d.list);
  await expect(listButton(open)).toBeVisible();
  await receiveInDetail(await as(browser, STORE, d.detail));
  await pressStale(open, listButton);
  await assertReceivedOnce(d);
});
