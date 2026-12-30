import Link from "next/link";
import { AlertTriangle, PencilLine } from "lucide-react";

import { ProcessMaterialsButton } from "@/components/work-orders/process-materials-button";
import { requestStockNote } from "@/components/work-orders/request-stock-note";
import { ReturnRequestButton } from "@/components/work-orders/return-request-button";
import type { ClosureReturnFact, RequestFacts } from "@/lib/backend/parts-requests/correction-state";
import { formatKuwaitDateTime } from "@/lib/format/kuwait-time";
import { openRequestMessage, type OpenRequestStep } from "@/lib/parts-requests/request-correction";

// Shown on every tab of a Job Card that the Manager returned for correction,
// or whose Materials Request blocks it: the remarks, the one next step, and
// what still remains before closure.

const primary = "focus-ring inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white transition hover:bg-[#c8181e]";
const secondary = "focus-ring inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-[#D1D5DB] bg-white px-4 py-2 text-sm font-bold text-[#111827] transition hover:bg-gray-50";

export function correctionPanelVisible(closureReturned: boolean, step: OpenRequestStep | null): boolean {
  return closureReturned || step === "return" || step === "correct" || step === "approve";
}

export function JobCardCorrectionPanel({
  workOrderId,
  jobCardNumber,
  closureReturn,
  request,
  step,
  returnBlocked,
  ready: closureReady,
  remaining,
  materialsMissing,
  can,
  closureHref,
}: {
  workOrderId: string;
  jobCardNumber: string | null;
  closureReturn: ClosureReturnFact | null;
  request: RequestFacts | null;
  step: OpenRequestStep | null;
  /** Why the Manager may not return the request (only asked when step is "return"). */
  returnBlocked: string | null;
  /** Every closure check on the Job Card passes. */
  ready: boolean;
  remaining: string[];
  /** The Job Card has no materials and none are confirmed as not required. */
  materialsMissing: boolean;
  can: { edit: boolean; approve: boolean; process: boolean; requestClosure: boolean };
  closureHref: string;
}) {
  if (!correctionPanelVisible(closureReturn !== null, step)) return null;
  const editHref = `/maintenance/work-orders/${workOrderId}/edit`;
  // The Materials tab opens directly only when the saved data shows that a
  // material is missing — never guessed from the Manager's text.
  const aboutMaterials = materialsMissing || step === "correct" || step === "return";
  const waitingForManager = step === "approve" || step === "await_approval" || (step === "return" && !returnBlocked);
  const ready = closureReturn !== null && closureReady;
  // Said once: the request's own message is in the box above the list.
  const requestMessage = request && step && step !== "receive" ? openRequestMessage(step, request.number, request.status, can.approve) : null;
  const others = remaining.filter((r) => r !== requestMessage);

  return (
    <section aria-labelledby="correction-heading" className="rounded-lg border border-amber-300 border-l-4 border-l-amber-500 bg-amber-50 p-5 shadow-sm">
      <h2 id="correction-heading" className="flex items-center gap-2 text-base font-black text-[#92400E]">
        <AlertTriangle className="h-5 w-5" aria-hidden="true" /> {closureReturn ? "Returned for correction" : "Materials Request needs correction"}
      </h2>
      {closureReturn ? (
        <div className="mt-2">
          <p className="whitespace-pre-line break-words text-base font-semibold text-[#111827]">{closureReturn.remarks || "No remarks were written."}</p>
          <p className="mt-1 text-sm text-[#4B5563]">
            {closureReturn.byName ?? "Manager"} · {formatKuwaitDateTime(closureReturn.at)}
          </p>
        </div>
      ) : null}

      {request && step && step !== "receive" ? (
        <div className="mt-3 rounded-md border border-amber-200 bg-white p-3 text-sm">
          <p className="font-bold text-[#111827]">
            {step === "return" && returnBlocked ? returnBlocked : requestMessage}
          </p>
          {step === "correct" && request.returned?.reason ? <p className="mt-1 text-[#374151]">Manager&apos;s note: {request.returned.reason}</p> : null}
          {step === "return" || step === "correct" ? (
            <ul className="mt-2 space-y-1 text-[#374151]">
              {request.items.map((i) => (
                <li key={i.id}>
                  {i.description} — {i.quantity} {i.unit}
                  {requestStockNote(i) ? <span className="block text-xs text-[#92400E]">{requestStockNote(i)}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {closureReturn ? (
        ready ? (
          <p className="mt-3 text-sm font-bold text-green-800">Everything needed is complete. Submit the Job Card for closure again.</p>
        ) : others.length === 0 ? null : (
          <div className="mt-3 text-sm">
            <p className="font-bold text-[#111827]">{requestMessage ? "Also remaining:" : "What remains:"}</p>
            <ul className="mt-1 list-inside list-disc text-[#374151]">
              {others.map((r) => <li key={r}>{r}</li>)}
            </ul>
          </div>
        )
      ) : null}

      <div className="mt-4 flex flex-wrap gap-2">
        {ready && can.requestClosure ? <Link href={closureHref} className={primary}>Submit for Closure Again</Link> : null}
        {step === "process" && can.process ? <ProcessMaterialsButton workOrderId={workOrderId} className={primary} /> : null}
        {step === "approve" && can.approve && request ? <Link href={`/store/parts-requests/${request.id}`} className={primary}>Check and Approve Request</Link> : null}
        {step === "return" && can.approve && request && !returnBlocked ? (
          <ReturnRequestButton
            requestId={request.id}
            requestNumber={request.number}
            jobCardNumber={jobCardNumber}
            items={request.items.map((i) => ({ description: i.description, quantity: i.quantity, unit: i.unit, stockNote: requestStockNote(i) }))}
          />
        ) : null}
        {can.edit ? (
          <Link href={aboutMaterials ? `${editHref}?tab=materials` : editHref} className={ready || waitingForManager || step === "process" ? secondary : primary}>
            <PencilLine className="h-4 w-4" aria-hidden="true" /> Correct Job Card
          </Link>
        ) : null}
        {can.edit && !aboutMaterials ? <Link href={`${editHref}?tab=materials`} className={secondary}>Materials</Link> : null}
      </div>
    </section>
  );
}
