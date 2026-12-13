import { expect, test, type Locator, type Page } from "@playwright/test";
import { DATA_ENTRY, FIXTURE_ASSET_CODE, login } from "./helpers";

const pdf = (name: string, content = "test") => ({
  name, mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7 " + content)
});

async function pick(area: Locator, ...files: ReturnType<typeof pdf>[]) {
  await area.locator("[data-attachment-picker]").setInputFiles(files);
  await expect(area.getByRole("status")).not.toContainText("Checking");
}

async function openAttachments(page: Page) {
  await page.goto("/dashboard?new_job_card=1");
  const wizard = page.locator('[aria-labelledby="new-job-card-heading"]');
  const next = wizard.getByRole("button", { name: /^Next/ });
  await wizard.getByLabel("Search assets, vehicles, and machines").fill(FIXTURE_ASSET_CODE);
  await wizard.getByRole("button", { name: new RegExp(FIXTURE_ASSET_CODE) }).first().click();
  await next.click();
  await wizard.locator('[name="ordered_by"]').fill("Attachment UI test");
  await wizard.locator('[name="operator_complaint"]').fill("Check attachment selection");
  await next.click();
  await wizard.locator('input[name="worker_type"][value="Mechanical"]').check({ force: true });
  await next.click();
  await next.click();
  return wizard;
}

test("Job Card attachments survive navigation but stay out of the parent form", async ({ page, baseURL }) => {
  test.skip(!baseURL || !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname), "Local only");
  page.setDefaultTimeout(8000);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
  const wizard = await openAttachments(page);
  const next = wizard.getByRole("button", { name: /^Next/ });
  const area = wizard.getByRole("region", { name: "File selection" });
  const choose = area.getByRole("button", { name: "Choose Files" });
  await expect(choose).toBeEnabled();
  await expect(area.getByRole("heading", { name: "Attachments (Optional)" })).toBeVisible();
  await expect(area.getByText("Add photos or documents related to this Job Card.", { exact: true })).toBeVisible();
  await expect(area.getByText("or drag files here", { exact: true })).toBeVisible();
  await expect(area.getByText("PDF, JPG, PNG, WEBP, XLS, XLSX, DOC, or DOCX", { exact: true })).toBeVisible();
  await expect(area.getByRole("status")).toHaveText("No files selected");
  await expect(wizard).not.toContainText(/MB per file|MB total|sent individually/);
  if (process.env.MMS_UPLOAD_TEST_DIR) await area.screenshot({ path: "playwright/.cache/selector-empty.png" });
  await choose.focus();
  const chooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await chooser).setFiles([pdf("first.pdf"), pdf("same.pdf")]);
  await expect(area.getByRole("status")).toContainText("2 files selected");
  await area.locator("summary").last().click();
  await area.getByLabel("Description (optional)").last().fill("Second file");
  await area.locator("summary").last().click();
  await pick(area, pdf("same.pdf"), pdf("same.pdf", "else"));
  await expect(area.getByRole("alert")).toContainText("already selected");
  await area.getByRole("button", { name: "Remove first.pdf" }).click();
  await expect(area.getByRole("button", { name: "Choose Files" })).toBeFocused();
  await expect(area.locator('[name="doc_attachment_remarks_0"]')).toHaveValue("Second file");
  await area.locator("div").first().evaluate(el => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["%PDF-drop"], "dropped.pdf", { type: "application/pdf" }));
    el.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true }));
  });
  await expect(area.getByRole("status")).toContainText("3 files selected");
  await pick(area, pdf("fourth.pdf"), pdf("fifth.pdf"));
  await expect(area.getByRole("status")).toHaveText("5 files selected");
  await page.setViewportSize({ width: 320, height: 850 });
  for (const file of ["fourth.pdf", "fifth.pdf"]) await area.getByRole("button", { name: "Remove " + file }).click();
  await pick(area, { name: "bad.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
  await expect(area.getByRole("alert")).toContainText("Unsupported file type");
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(area.getByRole("button", { name: "Remove dropped.pdf" })).toHaveText("Remove");
    if (width === 320 && process.env.MMS_UPLOAD_TEST_DIR) {
      const row = area.getByRole("group", { name: "File 3: dropped.pdf" });
      await row.evaluate(el => el.scrollIntoView({ block: "center" }));
      await row.screenshot({ path: "playwright/.cache/selector-mobile.png" });
    }
    expect(await area.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientWidth <= innerWidth)).toBe(true);
  }
  await wizard.getByRole("button", { name: "Back", exact: true }).click();
  await next.click();
  await expect(area.getByRole("status")).toContainText("3 files selected");
  await next.click();
  await expect(wizard.getByText("dropped.pdf", { exact: true }).filter({ visible: true })).toBeVisible();
  const sent: FormData[] = [];
  await page.route("**/api/job-cards", async route => {
    const request = route.request();
    const payload = new Response(new Uint8Array(request.postDataBuffer()!), { headers: { "content-type": request.headers()["content-type"] } });
    sent.push(await payload.formData());
    await route.fulfill({ status: 400, json: { ok: false, category: "validation", step: 5, field: "attachments", message: "Test validation response" } });
  });
  await wizard.getByRole("button", { name: "Create Job Card", exact: true }).click();
  await expect(wizard.getByText("Test validation response").first()).toBeVisible();
  await expect(area.getByRole("status")).toContainText("3 files selected");
  await next.click();
  await wizard.getByRole("button", { name: "Create Job Card", exact: true }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[0].get("submission_id")).toBeTruthy();
  expect(sent[1].get("submission_id")).toBe(sent[0].get("submission_id"));
  for (const body of sent) {
    expect(body.get("ordered_by")).toBe("Attachment UI test");
    expect(body.has("doc_attachment_remarks_0")).toBe(false);
    expect([...body.values()].filter(v => typeof v !== "string").map(f => f.name)).toEqual([]);
  }
});

test("20 files, lost response, retry, Materials Request and tab recovery", async ({ page, baseURL }) => {
  test.skip(baseURL !== "http://127.0.0.1:3217" || !process.env.MMS_UPLOAD_TEST_DIR ||
    new URL(process.env.DATABASE_URL!).pathname !== "/recafco_upload_test", "Run with verify-independent-uploads.mjs only");
  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient();
  const { readFile } = await import("node:fs/promises");
  const files = Array.from({ length: 20 }, (_, i) => pdf("proof-" + i + ".pdf", "body-" + i));
  const attempts: string[] = [];
  let created = 0, parent = "", material = "", batch = "";
  let hold = false;
  const materialAttempts: string[] = [];
  page.setDefaultTimeout(15000);
  page.on("request", req => { if (new URL(req.url()).pathname === "/api/job-cards") created++; });
  await page.route("**/api/attachments", async route => {
    const metadata = JSON.parse(decodeURIComponent(route.request().headers()["x-attachment"]));
    if (metadata.kind === "new-job") {
      parent = metadata.parent;
      batch = metadata.batch;
    }
    if (metadata.kind === "new-materials") {
      material = metadata.parent;
      materialAttempts.push(metadata.id);
      if (materialAttempts.length === 1) return route.abort("internetdisconnected");
    }
    if (hold) return;
    if (metadata.name === "proof-0.pdf") {
      attempts.push(metadata.id);
      if (attempts.length === 1) {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.abort("internetdisconnected");
        return;
      }
    }
    await route.continue();
  });

  try {
    await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
    const wizard = await openAttachments(page);
    const area = wizard.getByRole("region", { name: "File selection" });
    await expect(area.getByRole("button", { name: "Choose Files" })).toBeEnabled();
    await pick(area, ...files);
    await expect(area.getByRole("status")).toContainText("20 files selected");
    await wizard.getByRole("button", { name: /^Next/ }).click();
    await wizard.getByRole("button", { name: "Create Job Card", exact: true }).evaluate(button => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
    const queue = page.getByRole("region", { name: "Attachment results" });
    await expect(queue.getByRole("status")).toContainText("19 of 20 attachments uploaded", { timeout: 40000 });
    await expect(queue.getByRole("status")).toContainText("1 failed");
    await expect(queue.getByText("Couldn't upload this file. Try again.", { exact: true })).toBeVisible();
    await expect(queue.getByText("File uploaded.", { exact: true })).toHaveCount(19);
    await queue.getByRole("button", { name: "Retry proof-0.pdf" }).click();
    await expect(queue.getByRole("status")).toContainText("20 of 20 attachments uploaded");
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    expect(created).toBe(1);
    expect(await db.work_order_attachments.count({ where: { work_order_id: parent } })).toBe(20);
    const links = await db.attachment_uploads.findMany({ where: { batch_id: batch } });
    expect(links).toHaveLength(20);
    const request = await page.request.post("/api/attachments", {
      headers: { origin: baseURL!, "content-type": "application/pdf", "x-attachment": encodeURIComponent(JSON.stringify({
        kind: "new-job", parent, batch, id: crypto.randomUUID(), category: "Report", name: "extra.pdf",
      })) }, data: files[0].buffer,
    });
    expect(request.status()).toBe(409);

    await page.goto("/store/parts-requests/new?repair_order_id=" + parent);
    const next = page.getByRole("button", { name: /^Next/ });
    await next.click();
    await page.locator("[name=description_0]").fill("oil");
    await page.locator("li button").filter({ hasText: /Balance/ }).first().click();
    await page.locator("[name=purchase_quantity_0]").fill("1");
    await next.click();
    const selection = page.getByRole("region", { name: "File selection" });
    await expect(selection.getByRole("button", { name: "Choose Files" })).toBeEnabled();
    await pick(selection, pdf("material.pdf"));
    await next.click();
    let parentReplayed = false;
    await page.route("**/store/parts-requests/new**", async route => {
      const req = route.request();
      if (req.method() === "POST" && req.postDataBuffer()?.includes("description_0")) {
        // Deliver the same mutation twice as if the first response were lost.
        const first = await route.fetch();
        expect(first.ok()).toBe(true);
        parentReplayed = true;
      }
      await route.continue();
    });
    await page.getByRole("button", { name: "Submit Materials Request" }).click();
    await queue.getByRole("button", { name: "Retry material.pdf" }).click();
    await expect(queue.getByRole("status")).toContainText("1 of 1 attachments uploaded");
    expect(parentReplayed).toBe(true);
    expect(materialAttempts).toEqual([materialAttempts[0], materialAttempts[0]]);
    const link = await db.parts_request_attachments.findFirstOrThrow({ where: { parts_request_id: material } });
    expect(link.work_order_id).toBe(parent);
    expect(await readFile("playwright/.cache/" + process.env.MMS_UPLOAD_TEST_DIR + "/work-order-files/" + link.file_path)).toEqual(pdf("material.pdf").buffer);
    expect(await db.parts_requests.count({ where: { work_order_id: parent } })).toBe(1);

    await page.setViewportSize({ width: 375, height: 820 });
    await page.goto("/maintenance/work-orders/" + parent + "?tab=attachments");
    await expect(selection.getByRole("button", { name: "Choose Files" })).toBeEnabled();
    await pick(selection, pdf("interrupted.pdf"));
    hold = true;
    const started = page.waitForRequest("**/api/attachments");
    await page.getByRole("button", { name: "Upload files", exact: true }).click();
    await started;
    await expect(queue.getByText(/Uploading\.\.\./)).toBeVisible();
    await queue.getByRole("button", { name: "Cancel upload of interrupted.pdf" }).click();
    await expect(queue.getByText(/Upload stopped/)).toBeVisible();
    expect(await db.work_order_attachments.count({ where: { work_order_id: parent } })).toBe(20);
    const restarted = page.waitForRequest("**/api/attachments");
    await queue.getByRole("button", { name: "Retry interrupted.pdf" }).click();
    await restarted;
    await page.goto("/dashboard");
    hold = false;
    await page.reload();
    await page.getByRole("button", { name: "Recover files" }).click();
    await queue.getByLabel("Reselect interrupted.pdf").setInputFiles(pdf("interrupted.pdf"));
    await expect(queue.getByRole("status")).toContainText("1 of 1 attachments uploaded");
    expect(await db.work_order_attachments.count({ where: { work_order_id: parent } })).toBe(21);
    expect(created).toBe(1);
  } finally {
    await db.$disconnect();
  }
});

test("refresh after creation recovers the original Job Card without a second create", async ({ page, baseURL }) => {
  test.skip(baseURL !== "http://127.0.0.1:3217" || !process.env.MMS_UPLOAD_TEST_DIR ||
    new URL(process.env.DATABASE_URL!).pathname !== "/recafco_upload_test", "Isolated runner only");
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
  const wizard = await openAttachments(page);
  const area = wizard.getByRole("region", { name: "File selection" });
  await expect(area.getByRole("button", { name: "Choose Files" })).toBeEnabled();
  await pick(area, pdf("resume.pdf"));
  await wizard.getByRole("button", { name: /^Next/ }).click();
  let creates = 0;
  const uploads: string[] = [];
  page.on("request", req => { if (new URL(req.url()).pathname === "/api/job-cards") creates++; });
  await page.route("**/api/attachments", async route => {
    uploads.push(route.request().headers()["x-attachment"]);
    if (uploads.length === 1) return route.abort("internetdisconnected");
    await route.continue();
  });
  await wizard.getByRole("button", { name: "Create Job Card", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry resume.pdf" })).toBeVisible();
  const number = await page.locator("#jc-created-number").innerText();
  await page.reload();
  const recovery = page.getByRole("complementary", { name: "Interrupted attachments" });
  await expect(recovery).toContainText(number);
  await recovery.getByRole("button", { name: "Recover files" }).click();
  await recovery.getByLabel("Reselect resume.pdf").setInputFiles(pdf("resume.pdf"));
  await expect(recovery.getByRole("status")).toContainText("1 of 1 attachments uploaded");
  expect(uploads).toHaveLength(2);
  expect(uploads[0]).toBe(uploads[1]);
  expect(creates).toBe(1);
});

test("large Job Card upload rejects 101 MB, retries a timeout and saves 100 MB", async ({ page, baseURL }) => {
  const source = process.env.MMS_LARGE_FIXTURE;
  test.skip(!source || !process.env.MMS_UPLOAD_TEST_DIR || baseURL !== "http://127.0.0.1:3217", "Isolated large fixture only");
  test.setTimeout(120000);
  await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
  const wizard = await openAttachments(page);
  const area = wizard.getByRole("region", { name: "File selection" });
  await expect(area.getByRole("button", { name: "Choose Files" })).toBeEnabled();
  const picker = area.locator("[data-attachment-picker]");
  const { stat } = await import("node:fs/promises");
  expect((await stat(source!)).size).toBe(101 * 1024 * 1024);
  await picker.setInputFiles(source!);
  await expect(area.getByRole("alert")).toHaveText("This file is too large. Please choose a smaller file.");
  await expect(area.getByRole("status")).toContainText("No files selected");
  const { truncate } = await import("node:fs/promises");
  const path = await import("node:path");
  expect(source).toBe(path.resolve("playwright", ".cache", process.env.MMS_UPLOAD_TEST_DIR!, "source.pdf"));
  await truncate(source!, 100 * 1024 * 1024);
  await picker.setInputFiles(source!);
  await expect(area.getByRole("status")).toContainText("1 file selected");
  await wizard.getByRole("button", { name: /^Next/ }).click();
  await page.evaluate(() => {
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function(body) {
      if (body instanceof File) {
        this.timeout = 1;
        XMLHttpRequest.prototype.send = send;
      }
      return send.call(this, body);
    };
  });
  await wizard.getByRole("button", { name: "Create Job Card", exact: true }).click();
  const results = page.getByRole("region", { name: "Attachment results" });
  const retry = results.getByRole("button", { name: "Retry source.pdf" });
  await retry.waitFor({ timeout: 30000 });
  await results.evaluate(element => {
    const observer = new MutationObserver(() => {
      const progress = element.querySelector("progress");
      if (progress && progress.value > 0 && progress.value <= 100) {
        element.setAttribute("data-progress-observed", "yes");
        observer.disconnect();
      }
    });
    observer.observe(element, { attributes: true, childList: true, subtree: true });
  });
  await retry.click();
  await expect(results).toHaveAttribute("data-progress-observed", "yes", { timeout: 30000 });
  await expect(results.getByRole("status")).toContainText("1 of 1 attachments uploaded", { timeout: 60000 });
});
