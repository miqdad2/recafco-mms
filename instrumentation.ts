// Next.js start-up hook (runs once per server process, not in the browser
// and not during `next build`). Starts the asset expiry reminder check —
// see lib/backend/assets/expiry-reminder-scheduler.ts.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { startAssetExpiryReminderScheduler } = await import("@/lib/backend/assets/expiry-reminder-scheduler");
  startAssetExpiryReminderScheduler();
}
