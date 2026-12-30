import { test, expect } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, FIXTURE_ASSET_CODE, FIXTURE_WORKER_NAME, login, installCriticalPopupHandler } from "./helpers";

/**
 * RECAFCO MMS — Task 14: Data Entry restriction checks. Independent of the
 * main workflow spec's Job Card (fresh login, no shared state) so this file
 * can run standalone against any local dev DB state.
 */

test.describe("Data Entry restrictions", () => {
  test("Worker Profiles: hourly rate / Edit / Deactivate hidden, Add Worker visible", async ({ page }) => {
    await installCriticalPopupHandler(page);
    await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
    await page.goto("/admin/worker-profiles");

    await expect(page.getByRole("columnheader", { name: "Hourly Rate (KWD)" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Edit" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Deactivate|Reactivate/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add Worker" }).or(page.getByRole("link", { name: "Add Worker" }))).toBeVisible();
  });

  test("New Job Card wizard: worker picker never shows KWD/hr", async ({ page }) => {
    await installCriticalPopupHandler(page);
    // A rate that appears nowhere else, so finding it means it leaked.
    const RATE = "4713.379";
    const prisma = new PrismaClient();
    const worker = await prisma.workerProfile.findFirstOrThrow({ where: { name: FIXTURE_WORKER_NAME }, select: { id: true, hourly_rate: true } });
    await prisma.workerProfile.update({ where: { id: worker.id }, data: { hourly_rate: RATE } });
    try {
      await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
      await page.goto("/dashboard?new_job_card=1");
      const wizard = page.locator('div[role="dialog"][aria-labelledby="new-job-card-heading"]');
      await expect(wizard).toBeVisible();

      // Step 1 requires an asset before Next advances (strict validation).
      await wizard.getByLabel("Search assets, vehicles, and machines").fill(FIXTURE_ASSET_CODE);
      await wizard.getByRole("button", { name: new RegExp(FIXTURE_ASSET_CODE) }).first().click();
      await wizard.getByRole("button", { name: "Next" }).click(); // -> step 2

      // Step 2 requires ordered_by/date_of_order/operator_complaint before Next
      // advances — leaving them empty would silently re-block on step 2.
      await wizard.locator('input[name="ordered_by"]').fill("Permissions Check");
      await wizard.locator('input[name="operator_complaint"], textarea[name="operator_complaint"]').fill("Permissions check — worker picker cost visibility");
      await wizard.getByRole("button", { name: "Next" }).click(); // -> step 3

      await expect(wizard.getByRole("heading", { name: "Work Team & Assignment" })).toBeVisible();
      // Open the picker itself: the worker is listed, without a rate.
      await wizard.getByLabel(/Assign work(ers)? now/).check();
      await wizard.getByRole("button", { name: "Internal Team" }).click();
      await wizard.getByRole("combobox", { name: "Find a helper" }).fill(FIXTURE_WORKER_NAME);
      await expect(wizard.getByRole("option", { name: new RegExp(FIXTURE_WORKER_NAME, "i") }).first()).toBeVisible();
      await expect(wizard.getByText(/KWD/).filter({ visible: true })).toHaveCount(0);
      // Step 4 (materials) is in the page but hidden. Data Entry may enter Job
      // Card material prices, so its column titles are the only KWD allowed.
      for (const text of await wizard.getByText(/KWD/).allTextContents()) expect(text.trim()).toMatch(/^(Unit Price|Total Amount) \(KWD\)$/);
      // Not on screen is not enough: the rate must not be in the page data either.
      for (const path of ["/dashboard?new_job_card=1", "/admin/worker-profiles", "/maintenance/assignments", "/maintenance/daily-activity?status=all"]) {
        const data = await (await page.request.get(path)).text();
        if (!path.includes("daily-activity")) expect(data.includes(FIXTURE_WORKER_NAME), `${path} lists the worker`).toBe(true);
        expect(data.includes(RATE), `${path} must not contain the hourly rate`).toBe(false);
      }
    } finally {
      await prisma.workerProfile.update({ where: { id: worker.id }, data: { hourly_rate: worker.hourly_rate } });
      await prisma.$disconnect();
    }
  });

  test("Dashboard: no Closure Requests / Manager-only entry points reachable", async ({ page }) => {
    await installCriticalPopupHandler(page);
    await login(page, DATA_ENTRY.email, DATA_ENTRY.password);
    await expect(page.getByRole("link", { name: /Closure Requests/ })).toHaveCount(0);
    await expect(page.getByText("Closed Jobs", { exact: true })).toHaveCount(0);

    // Direct navigation to the Manager-only closure requests query param must
    // not render the modal for a Data Entry session (isManager-gated).
    await page.goto("/dashboard?closureRequests=1");
    await expect(page.getByRole("dialog").filter({ hasText: "Closure Requests" })).toHaveCount(0);
  });
});
