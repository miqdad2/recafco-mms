import assert from "node:assert/strict";
import { it } from "node:test";

import { withoutLaborCosts } from "@/lib/work-orders/hide-labor-costs";

it("rates and labour amounts are removed at every level; hours, names and the original data stay", () => {
  const summary = { total_minutes: 90, total_amount: 7.5, workers: [{ worker_name: "A", hourly_rate_snapshot: 5, today_amount: 7.5, total_hours: 1.5, estimated_hours: null }] };
  assert.deepEqual(withoutLaborCosts(summary), { total_minutes: 90, total_amount: 0, workers: [{ worker_name: "A", hourly_rate_snapshot: 0, today_amount: 0, total_hours: 1.5, estimated_hours: null }] });
  assert.equal(summary.workers[0].hourly_rate_snapshot, 5);
  const activity = { today: { hours: 2, amount: 9, jobCardCount: 1 }, jobCards: [{ hoursWeek: 2, amountToday: 9, amountWeek: 9, amountMonth: 9 }], recentSessions: [{ durationMinutes: 120, calculatedAmount: 9 }] };
  assert.deepEqual(withoutLaborCosts(activity), { today: { hours: 2, amount: 0, jobCardCount: 1 }, jobCards: [{ hoursWeek: 2, amountToday: 0, amountWeek: 0, amountMonth: 0 }], recentSessions: [{ durationMinutes: 120, calculatedAmount: 0 }] });
});
