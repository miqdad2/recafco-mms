import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, installCriticalPopupHandler, login } from "./helpers";

// Files added to a Materials Request made from a Job Card. They are sent after
// the request is saved, so the form must stay open until they arrive.
// Same isolated storage and database as attachment-selection.spec.ts:
// recafco_upload_test, port 3217, MMS_UPLOAD_TEST_DIR.
const db = new PrismaClient();
test.afterAll(() => db.$disconnect());
test.beforeEach(async ({ page, baseURL }) => {
  test.skip(baseURL !== "http://127.0.0.1:3217" || !process.env.MMS_UPLOAD_TEST_DIR ||
    new URL(process.env.DATABASE_URL!).pathname !== "/recafco_upload_test", "Needs the isolated upload database and storage");
  test.setTimeout(120_000);
  await installCriticalPopupHandler(page);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
});

const MB = 1024 * 1024;
const pdf = (name: string, size = 2000) => ({ name, mimeType: "application/pdf", buffer: Buffer.concat([Buffer.from("%PDF-1.7 " + name + "\n"), Buffer.alloc(size, name)]) });
const NOTICE = "This Job Card already has an open request";
const queue = (page: Page) => page.getByRole("region", { name: "Attachment results" });
const submit = (page: Page) => page.getByRole("button", { name: "Submit Materials Request" });

async function newJobCard() {
  const owner = await db.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } });
  const asset = await db.assets.findFirstOrThrow({ where: { deleted_at: null } });
  return (await db.work_orders.create({ data: {
    ordered_by: "E2E-MMS-Test", created_by: owner.profile_id, asset_id: asset.id, maintenance_type: "Repair",
    worker_type: "Auto", priority: "Normal", status: "In Progress", operator_complaint: "Materials Request files",
  } })).id;
}

/** Fills the form up to the last step. */
async function fill(page: Page, jobCard: string, files: ReturnType<typeof pdf>[], popup = false) {
  await page.goto(popup ? `/store/parts-requests?newRequest=1&jobCardId=${jobCard}` : `/store/parts-requests/new?repair_order_id=${jobCard}`);
  const next = page.getByRole("button", { name: /^Next/ });
  await next.click();
  await page.locator("[name=description_0]").fill("oil");
  await page.locator("li button").filter({ hasText: /Balance/ }).first().click();
  await page.locator("[name=purchase_quantity_0]").fill("1");
  await next.click();
  const area = page.getByRole("region", { name: "File selection" });
  await expect(area.getByRole("button", { name: "Choose Files" })).toBeEnabled();
  await area.locator("[data-attachment-picker]").setInputFiles(files);
  await expect(area.getByRole("status")).not.toContainText("Checking");
  await next.click();
}

/** One request with exactly these files, and each opens with its own contents, also after a reload. */
async function expectSaved(page: Page, jobCard: string, files: ReturnType<typeof pdf>[]) {
  const requests = await db.parts_requests.findMany({ where: { work_order_id: jobCard } });
  expect(requests).toHaveLength(1);
  const id = requests[0].id;
  expect(await db.parts_request_attachments.count({ where: { parts_request_id: id } })).toBe(files.length);
  expect(await db.attachment_uploads.count({ where: { parent_id: id } })).toBe(files.length);
  await page.goto("/store/parts-requests/" + id);
  for (const visit of ["after saving", "after reloading"]) {
    if (visit === "after reloading") await page.reload();
    for (const file of files) {
      const row = page.locator("div.py-3").filter({ hasText: file.name });
      await expect(row).toHaveCount(1);
      const view = await page.request.get((await row.getByRole("link", { name: "View" }).getAttribute("href"))!);
      expect(view.status(), visit).toBe(200);
      expect(view.headers()["content-type"]).toContain("application/pdf");
      expect((await view.body()).equals(file.buffer), visit).toBe(true);
      const download = page.waitForEvent("download");
      await row.getByRole("link", { name: "Download" }).click();
      expect((await readFile(await (await download).path())).equals(file.buffer), visit).toBe(true);
    }
  }
}

for (const popup of [false, true]) {
  test(`${popup ? "popup" : "page"}: slow files all arrive and open after saving and reloading`, async ({ page, context }) => {
    const jobCard = await newJobCard();
    const files = [pdf("one.pdf", 3 * MB), pdf("two.pdf", 3 * MB)];
    await fill(page, jobCard, files, popup);
    const network = await context.newCDPSession(page);
    await network.send("Network.enable");
    await network.send("Network.emulateNetworkConditions", { offline: false, latency: 20, downloadThroughput: 1280 * 1024, uploadThroughput: 1280 * 1024 });
    await submit(page).click();
    await expect(queue(page).getByRole("status")).toContainText("2 of 2 attachments uploaded", { timeout: 60_000 });
    await expect(page.getByText(NOTICE)).toHaveCount(0);
    await network.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await queue(page).getByRole("button", { name: "View Materials Requests" }).click();
    await expect(page).toHaveURL(/success=materials-request-created/);
    await expectSaved(page, jobCard, files);
  });
}

test("retry after lost answers keeps one request and one file; a new visit shows the open request", async ({ page }) => {
  const jobCard = await newJobCard();
  const files = [pdf("retry.pdf")];
  await fill(page, jobCard, files);

  // The request is saved but its answer never reaches the browser.
  let saves = 0;
  await page.route("**/store/parts-requests/new**", async (route) => {
    const request = route.request();
    if (request.method() !== "POST" || !request.postDataBuffer()?.includes("description_0")) return route.continue();
    if (++saves > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort("internetdisconnected");
  });
  // Then the file is saved but its answer is lost too.
  const uploads: string[] = [];
  await page.route("**/api/attachments", async (route) => {
    uploads.push(JSON.parse(decodeURIComponent(route.request().headers()["x-attachment"])).id);
    if (uploads.length > 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort("internetdisconnected");
  });

  await submit(page).click();
  await expect(page.getByText(/Save not confirmed\. Check your connection/)).toBeVisible();
  await submit(page).click();
  await queue(page).getByRole("button", { name: "Retry retry.pdf" }).click();
  await expect(queue(page).getByRole("status")).toContainText("1 of 1 attachments uploaded");
  expect(saves).toBe(2);
  expect(uploads).toEqual([uploads[0], uploads[0]]);
  await expectSaved(page, jobCard, files);

  await page.goto(`/store/parts-requests/new?repair_order_id=${jobCard}`);
  await expect(page.getByRole("heading", { name: NOTICE })).toBeVisible();
  await expect(page.locator("[name=description_0]")).toHaveCount(0);
});

test("a second form that was already open cannot make a second request", async ({ page, context }) => {
  const jobCard = await newJobCard();
  const other = await context.newPage();
  await fill(other, jobCard, [pdf("second.pdf")]);
  const files = [pdf("first.pdf")];
  await fill(page, jobCard, files);
  await submit(page).click();
  await expect(queue(page).getByRole("status")).toContainText("1 of 1 attachments uploaded");
  await submit(other).click();
  await expect(other.getByRole("alert").filter({ hasText: /request/i }).first()).toBeVisible();
  await other.close();
  await expectSaved(page, jobCard, files);
});
