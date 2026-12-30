// When a Job Card's Materials Request needs the Manager's approval before a
// delivery can be recorded. Pure rules, client-safe.
//
// One rule for every Job Card request, made with the New Job Card or later:
// stock on hand is issued, the request asks only for what is missing, and
// nothing is received for it until the Manager approved it once. Later
// deliveries of the approved quantity need no second approval.

/**
 * Written on requests made with a New Job Card before this rule. They ask for the
 * full quantity, also for what is in stock, so the Manager checks the quantity
 * first (quantity-review.ts). Never rewritten automatically; nobody can type it.
 */
export const NEW_JOB_CARD_REQUEST_REMARKS = "Auto-created from the Job Card's Required Parts list at creation.";

/** Written on the request a New Job Card makes now: only the quantity not in stock. */
export const NEW_JOB_CARD_SHORTAGE_REMARKS = "Created with the Job Card for the quantity that is not in stock.";

export const asksForFullQuantity = (remarks: string | null | undefined): boolean => (remarks ?? "").trim() === NEW_JOB_CARD_REQUEST_REMARKS;

/**
 * Nothing may be received for this request until the Manager approves it. A
 * partly received request without an approval was received under the old rule:
 * the rest of it waits for the Manager too.
 */
export function awaitsApproval(request: { status: string; approved_by: string | null }): boolean {
  return request.status === "Requested" || (request.status === "Partially Issued" && request.approved_by === null);
}

export const AWAITING_APPROVAL_LABEL = "Waiting for Manager approval";
