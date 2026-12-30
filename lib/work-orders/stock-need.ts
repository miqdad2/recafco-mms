// "1 in stock · 3 needed": what is on hand and what is missing for one Job
// Card material, said the same way on every screen. Client-safe.

const fmt = (n: number) => String(Math.round(n * 100) / 100);

export function stockNeedText(line: { available_now: number; shortage_qty: number }): string | null {
  if (line.shortage_qty <= 1e-9) return null;
  return `${fmt(Math.max(line.available_now, 0))} in stock · ${fmt(line.shortage_qty)} needed`;
}

export const REQUEST_FOR_JOB_LABEL = "Request Materials for This Job";
export const requestForJobHref = (workOrderId: string) => `/store/parts-requests/new?repair_order_id=${workOrderId}`;
