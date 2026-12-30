import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { DATA_ENTRY, E2E_ORDERED_BY_MARKER, E2E_PREFIX, MANAGER, installCriticalPopupHandler, login, received } from "./helpers";

/**
 * Worker rates, salaries and labour amounts reach the Manager's browser only.
 * DISPOSABLE local database only (*_test).
 */

// The app's service worker would load pages outside received().
test.use({ serviceWorkers: "block" });
const prisma = new PrismaClient();
const RATE = 7391.417;
const SALARY = 8462.359;
const AMOUNT = 14782.834; // 2 hours
const WORKER = `${E2E_PREFIX} Costed Worker`;
let id = "";

test.beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? "postgres://unset/unset").pathname.endsWith("_test")) throw new Error("This suite writes Job Cards: use a disposable *_test database.");
  const de = (await prisma.auth_users.findUniqueOrThrow({ where: { email: DATA_ENTRY.email } })).profile_id;
  const worker = await prisma.workerProfile.create({ data: { name: WORKER, worker_type: "Mechanical", hourly_rate: RATE, basic_salary: SALARY } });
  id = (await prisma.work_orders.create({ data: { ordered_by: E2E_ORDERED_BY_MARKER, created_by: de, maintenance_type: "Repair", worker_type: "Mechanical", priority: "Normal", status: "Approved", operator_complaint: "Labour cost check", date_of_order: new Date() } })).id;
  const assignment = await prisma.workOrderWorkerAssignment.create({ data: { work_order_id: id, worker_id: worker.id, worker_role: "Main Worker", hourly_rate_snapshot: RATE } });
  const end = new Date();
  await prisma.workOrderWorkSession.create({
    data: { work_order_id: id, worker_assignment_id: assignment.id, worker_id: worker.id, started_at: new Date(end.getTime() - 7_200_000), stopped_at: end, status: "Stopped", duration_minutes: 120, hourly_rate_snapshot: RATE, calculated_amount: AMOUNT },
  });
});
test.afterAll(() => prisma.$disconnect());

async function visit(page: Page, user: { email: string; password: string }) {
  await installCriticalPopupHandler(page);
  await login(page, user.email, user.password);
  const texts = await received(page);
  const opened: string[] = [];
  for (const path of [`/maintenance/work-orders/${id}`, `/maintenance/work-orders/${id}/edit?tab=team`, `/maintenance/daily-activity?card=${id}`, "/maintenance/assignments", "/admin/worker-profiles", "/dashboard"]) {
    const answer = await page.goto(path);
    opened.push(`${answer?.status()} ${new URL(page.url()).pathname}`);
    await page.waitForTimeout(1500); // link prefetches
  }
  // Every page was really read, not only the first.
  expect(texts().split("<!DOCTYPE html>").length - 1, opened.join(", ")).toBeGreaterThanOrEqual(opened.length);
  return texts().replace(/(?<=\d),(?=\d{3})/g, "");
}

test("Data Entry receives no worker rate, salary or labour amount", async ({ page }) => {
  const all = await visit(page, DATA_ENTRY);
  expect(all).toContain(WORKER); // the check read the right pages
  for (const amount of [RATE, SALARY, AMOUNT]) expect(all.includes(String(amount)), `${amount} must not be received`).toBe(false);
});

test("the Manager still sees them", async ({ page }) => {
  const all = await visit(page, MANAGER);
  expect(all).toContain(String(RATE));
  expect(all).toContain(String(AMOUNT));
});
