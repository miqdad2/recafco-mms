// Closure Review "Closure requested after entry" (client-safe, pure).
// Time from entering the Job Card into the system (created_at) to the closure
// request, shown as "Same day" / "5 hours" / "3 days" / "3 days 4 hours".
// "Same day" compares Kuwait calendar days, never the server's time zone.

import { toKuwaitInputValue } from "@/lib/format/kuwait-time";

export function daysTakenLabel(createdAt: Date, closureRequestedAt: Date): string {
  const ms = Math.max(closureRequestedAt.getTime() - createdAt.getTime(), 0);
  const totalHours = Math.floor(ms / (1000 * 60 * 60));
  const sameCalendarDay = toKuwaitInputValue(createdAt).slice(0, 10) === toKuwaitInputValue(closureRequestedAt).slice(0, 10);
  if (sameCalendarDay) return "Same day";
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (days === 0) return `${hours} hour${hours === 1 ? "" : "s"}`;
  if (hours === 0) return `${days} day${days === 1 ? "" : "s"}`;
  return `${days} day${days === 1 ? "" : "s"} ${hours} hour${hours === 1 ? "" : "s"}`;
}
