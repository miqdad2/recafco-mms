// When a Job Card's Materials Request needs the Manager's approval before a
// delivery can be recorded. Pure rules, client-safe.
//
// The request made together with a New Job Card keeps its existing rule: it can
// be received while the Job Card is open. A request made later (a shortage on
// an open Job Card) must be approved first. The two are told apart by the text
// the system itself writes on the first kind; nobody can type that text on
// another request (assertNotReservedRemarks in the service).

export const NEW_JOB_CARD_REQUEST_REMARKS = "Auto-created from the Job Card's Required Parts list at creation.";

/** Written instead once more material was asked for on the open Job Card: from then on it is a later request. */
export const CHANGED_JOB_CARD_REQUEST_REMARKS = "Created with the Job Card. More material was added later on Edit Job Card, so it needs the Manager's approval.";

export const isNewJobCardRequest = (remarks: string | null | undefined): boolean => (remarks ?? "").trim() === NEW_JOB_CARD_REQUEST_REMARKS;

/** Nothing may be received for this request until the Manager approves it. */
export function awaitsApproval(request: { status: string; remarks: string | null | undefined }): boolean {
  return request.status === "Requested" && !isNewJobCardRequest(request.remarks);
}

export const AWAITING_APPROVAL_LABEL = "Waiting for Manager approval";
