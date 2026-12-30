// Return Request for Correction — pure rules and wording, client-safe.
//
// A Job Card's Materials Request that was made by mistake (wrong unit, or for
// a material that is already in stock) can be sent back by the Manager while
// nothing was received or issued. The request keeps its number and goes back
// to "Requested"; Data Entry corrects the material on the SAME Job Card
// (Edit Job Card > Materials), the request then follows the Job Card, and the
// Manager approves it again. No new status: "returned" is Requested plus a
// recorded return (audit_logs, written in the same transaction).

export const REQUEST_RETURNED_ACTION = "parts_request.returned_for_correction";
export const REQUEST_CORRECTED_ACTION = "parts_request.corrected";
/** A request not approved yet, changed together with its Job Card (Edit Materials). */
export const REQUEST_CHANGED_ACTION = "parts_request.changed_with_job_card";

/** Statuses a request may be returned from (nothing received or issued yet). */
export const RETURNABLE_REQUEST_STATUSES = ["Requested", "Approved", "Waiting Stock"] as const;

export const RETURN_REASON_MIN = 5;
export const RETURN_REASON_MAX = 1000;

export function checkReturnReason(reason: string): string | null {
  const text = reason.trim();
  if (text.length < RETURN_REASON_MIN) return "Please write what needs to be corrected (at least 5 letters).";
  if (text.length > RETURN_REASON_MAX) return "The reason is too long. Please keep it under 1000 letters.";
  return null;
}

/** "REC/STORE/PR/0071" -> "PR/0071", the way staff say it. */
export function shortRequestNumber(number: string | null | undefined): string {
  if (!number) return "";
  const parts = number.split("/").filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join("/") : number;
}

export function requestStatusWord(status: string): string {
  if (status === "Approved") return "is approved";
  if (status === "Waiting Stock") return "is waiting for stock";
  if (status === "Partially Issued") return "is partly received";
  return "is open";
}

/** Told to Data Entry while the request still locks the Job Card's materials. */
export function askManagerToReturn(number: string | null | undefined, status: string): string {
  return `Request ${shortRequestNumber(number)} ${requestStatusWord(status)}. Ask your Manager to return it for correction.`;
}

export type RequestActivity = {
  /** Received against the request's own items. */
  received: number;
  /** Stock movements recorded for the request or for its materials on this Job Card. */
  movements: number;
  /** A purchase request made from it that is not cancelled / rejected. */
  purchaseNumber: string | null;
};

/** Why a request may not be returned, or null when it may. */
export function returnBlockedReason(number: string | null | undefined, status: string, activity: RequestActivity): string | null {
  const name = `Request ${shortRequestNumber(number)}`;
  if (status === "Issued") return `${name} is already completed, so it cannot be returned.`;
  if (status === "Partially Issued" || activity.received > 0 || activity.movements > 0) {
    return `${name} already has material received or issued, so it cannot be returned. Stock is never taken back automatically. Check the movements in Inventory Control first.`;
  }
  if (activity.purchaseNumber) return `${name} already has purchase request ${activity.purchaseNumber}, so it cannot be returned.`;
  if (!(RETURNABLE_REQUEST_STATUSES as readonly string[]).includes(status)) return `${name} cannot be returned now.`;
  return null;
}

/**
 * What the open request allows on the Job Card's Inventory list:
 *   "none"      not approved yet (or returned): edit freely, the request follows;
 *   "list"      approved, nothing moved: the Manager returns it first;
 *   "requested" it cannot be returned any more: only its own lines are locked.
 */
export type MaterialsLock = "none" | "list" | "requested";

export function materialsLockFor(status: string, returned: boolean, activity: RequestActivity): MaterialsLock {
  if (returned) return "none";
  // Stock issued from the shelf does not move anything for an unapproved request.
  if (status === "Requested") return activity.received > 0 || activity.purchaseNumber !== null ? "requested" : "none";
  return returnBlockedReason(null, status, activity) === null ? "list" : "requested";
}

/** The exact state of an open request, in words. */
export function openRequestStatusLabel(r: { status: string; returned: boolean; corrected?: boolean; needsApproval: boolean }): string {
  if (r.returned) return r.corrected ? "Corrected, waiting for Manager approval" : "Returned for correction";
  if (r.needsApproval) return "Waiting for Manager approval";
  if (r.status === "Requested") return "Requested, nothing received yet";
  if (r.status === "Partially Issued") return "Partly received";
  if (r.status === "Waiting Stock") return "Approved, waiting for stock";
  return r.status;
}

/** Why the lines of a request that cannot be returned are locked, and the next step. */
export function requestedLinesHelp(number: string | null | undefined, activity: RequestActivity, received?: string): string {
  const name = `Request ${shortRequestNumber(number)}`;
  if (activity.received > 0) return `${name} is partly received${received ? ` (${received})` : ""}. Receive the rest when it arrives, then use Process Materials.`;
  if (activity.purchaseNumber !== null) return `${name} already has purchase request ${activity.purchaseNumber}. Ask your Manager before changing what it buys.`;
  return `${name} is approved and some of its material was already issued, so it cannot be returned. Receive the rest when it arrives, then use Process Materials.`;
}

/** The one message about the open request on the Materials tab: what can be done now. */
export function editMaterialsNextStep(r: { lock: MaterialsLock; returned: boolean; corrected?: boolean; needsApproval: boolean; help: string; canReturn: boolean }): string {
  if (r.returned && r.corrected) return "The Manager checks it and approves it again. You can still change the materials here until then.";
  if (r.returned) return "Correct the materials here and save. This same request is corrected with them and goes to the Manager for approval.";
  if (r.lock === "none") {
    return r.needsApproval
      ? "You can change the materials here. Saving also updates this request, and the Manager approves the latest quantities."
      : "You can change the materials here. Saving also updates this request. An added material or a larger quantity needs the Manager's approval.";
  }
  if (r.lock === "list") return r.canReturn ? "To change Inventory materials, return this request for correction. Data Entry corrects it and you approve it again." : "Ask your Manager to return it for correction. Until then, its Inventory materials are locked here.";
  return "The materials on this request are locked below, with the reason. Other materials can still be changed.";
}

export type ComparableLine = { description: string; unit: string | null; quantity: number };

/** The request asks for exactly these materials (name, unit, quantity; any order). */
export function sameRequestLines(a: ComparableLine[], b: ComparableLine[]): boolean {
  if (a.length !== b.length) return false;
  const key = (l: ComparableLine) => `${l.description.trim().toLowerCase()}|${(l.unit ?? "").trim().toLowerCase()}|${l.quantity.toFixed(2)}`;
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.every((k, i) => k === right[i]);
}

/** The request asks only for Job Card lines, never more than is still needed, and covers every shortage. */
export function coversShortage(asked: ComparableLine[], lines: Array<ComparableLine & { shortage: number }>): boolean {
  const key = (l: ComparableLine) => `${l.description.trim().toLowerCase()}|${(l.unit ?? "").trim().toLowerCase()}`;
  const byKey = new Map(asked.map((l) => [key(l), l.quantity]));
  if (asked.length === 0 || byKey.size !== asked.length) return false;
  const needed = new Map(lines.map((l) => [key(l), l]));
  return (
    asked.every((a) => a.quantity <= (needed.get(key(a))?.quantity ?? 0) + 1e-9) &&
    lines.every((l) => l.shortage <= (byKey.get(key(l)) ?? 0) + 1e-9)
  );
}

/** What an open request needs next, in one place for every screen. */
export type OpenRequestStep = "correct" | "approve" | "process" | "return" | "receive" | "await_approval";

export function openRequestStep(r: {
  status: string;
  returned: boolean;
  corrected: boolean;
  /** Every item is on hand in Inventory Control and nothing was received for it yet. */
  coveredByStock: boolean;
  /** The Job Card still has Inventory lines to issue / some of that stock is on hand. */
  jobCardLinesOpen: boolean;
  jobCardStockOnHand: boolean;
  /** Made after the Job Card was created and not approved yet (approval-rule.ts). */
  needsApproval?: boolean;
}): OpenRequestStep {
  if (r.returned) return r.corrected ? "approve" : "correct";
  const arriving = r.needsApproval ? "await_approval" : "receive";
  if (r.jobCardLinesOpen) return r.jobCardStockOnHand ? "process" : arriving;
  return r.coveredByStock ? "return" : arriving;
}

export function openRequestMessage(step: OpenRequestStep, number: string | null | undefined, status: string, canApprove: boolean): string {
  const name = `Request ${shortRequestNumber(number)}`;
  switch (step) {
    case "correct":
      return `${name} was returned for correction. Add the correct material on this Job Card, then Save Changes.`;
    case "approve":
      return canApprove ? `${name} was corrected. Please check it and approve it again.` : `${name} was corrected. It is waiting for the Manager's approval.`;
    case "process":
      return "Material is in stock. Use Process Materials to issue it to this Job Card.";
    case "await_approval":
      return canApprove ? `${name} is waiting for your approval. Please check it and approve it.` : `${name} is waiting for the Manager's approval.`;
    case "return":
      return canApprove
        ? `${name} ${requestStatusWord(status)}, but its material is already in stock. Return it for correction so Data Entry can correct the Job Card.`
        : askManagerToReturn(number, status);
    case "receive":
      return `${name} is still open. Receive the materials when they arrive.`;
  }
}
