import "server-only";

import { runAssetExpiryReminders } from "@/lib/backend/assets/expiry-reminders";

// Runs the asset expiry reminder check inside the MMS server process
// (started from instrumentation.ts): about two minutes after start-up, then
// every hour. No PM2, Task Scheduler or extra process is needed. A restart
// simply runs the check again; reminders already sent are never repeated (the
// unique reminder row, lib/backend/assets/expiry-reminders.ts), and a missed
// day sends one up-to-date reminder.
//
// MMS_EXPIRY_REMINDERS=off stops the scheduler in this process (e.g. a test
// server). To stop reminders for everyone, disable the notification events
// asset.registration_expiry / asset.insurance_expiry / asset.document_expiry
// in Notification Settings.

const FIRST_RUN_MS = 2 * 60 * 1000;
const INTERVAL_MS = 60 * 60 * 1000;

type SchedulerState = { started: boolean; running: boolean; lastError: string | null };
const g = globalThis as typeof globalThis & { __mmsAssetExpiryScheduler?: SchedulerState };

async function tick(state: SchedulerState) {
  if (state.running) return;
  state.running = true;
  try {
    const s = await runAssetExpiryReminders();
    state.lastError = null;
    // One line per hourly check (PM2 log), so a silent scheduler is visible.
    console.info(`[expiry-reminders] ${s.kuwaitDate}: ${s.subjectsChecked} dates checked, ${s.due} due, ${s.created} new, ${s.resent} re-sent, ${s.sent} delivered, ${s.noRecipients} with no recipient, ${s.failed} failed (retried later)`);
    if (s.failed) console.error(`[expiry-reminders] ${s.failed} reminder(s) could not be delivered; they will be retried`);
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    // Log a repeated failure once (e.g. the migration is not applied yet).
    if (message !== state.lastError) console.error(`[expiry-reminders] check failed: ${message}`);
    state.lastError = message;
  } finally {
    state.running = false;
  }
}

export function startAssetExpiryReminderScheduler() {
  if (g.__mmsAssetExpiryScheduler?.started) return;
  if ((process.env.MMS_EXPIRY_REMINDERS ?? "").toLowerCase() === "off") {
    console.info("[expiry-reminders] scheduler off (MMS_EXPIRY_REMINDERS=off)");
    return;
  }
  const state: SchedulerState = { started: true, running: false, lastError: null };
  g.__mmsAssetExpiryScheduler = state;
  setTimeout(() => void tick(state), FIRST_RUN_MS).unref();
  setInterval(() => void tick(state), INTERVAL_MS).unref();
  console.info("[expiry-reminders] scheduler started (first check in 2 minutes, then hourly)");
}
