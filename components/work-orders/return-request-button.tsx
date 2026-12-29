"use client";

import { useActionState, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { Loader2, Undo2, X } from "lucide-react";

import { returnPartsRequestForCorrectionAction, type ReturnRequestActionState } from "@/app/actions/phase4";
import { Button } from "@/components/ui/button";
import { dispatchActionToast } from "@/lib/action-messages";
import { RETURN_REASON_MAX, RETURN_REASON_MIN } from "@/lib/parts-requests/request-correction";

// Manager: Return Request for Correction. The request keeps its number and
// history; the server checks again that nothing was received or issued.

export function ReturnRequestButton({
  requestId,
  requestNumber,
  jobCardNumber,
  items,
  className,
}: {
  requestId: string;
  requestNumber: string | null;
  jobCardNumber: string | null;
  items: Array<{ description: string; quantity: number; unit: string; stockNote: string | null }>;
  className?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState<ReturnRequestActionState, FormData>(async (prev, formData) => {
    const result = await returnPartsRequestForCorrectionAction(prev, formData);
    if (result?.ok) {
      dispatchActionToast({ tone: "success", title: "Request returned for correction", description: result.message });
      setOpen(false);
      router.refresh();
    }
    return result;
  }, null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !pending) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, pending]);

  return (
    <>
      <Button type="button" onClick={() => setOpen(true)} className={`min-h-11 ${className ?? ""}`}>
        <Undo2 className="h-4 w-4" aria-hidden="true" /> Return Request for Correction
      </Button>
      {open
        ? createPortal(
            <>
              <div className="fixed inset-0 z-[60] bg-black/50" aria-hidden="true" onClick={() => !pending && setOpen(false)} />
              <div className="fixed inset-0 z-[70] flex items-center justify-center p-4" role="presentation">
                <div role="dialog" aria-modal="true" aria-labelledby="return-request-heading" className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white shadow-2xl">
                  <div className="flex items-start justify-between gap-3 border-b border-[#F3F4F6] px-5 py-4">
                    <h2 id="return-request-heading" className="text-lg font-black text-[#111827]">Return Request for Correction</h2>
                    <button type="button" onClick={() => setOpen(false)} disabled={pending} className="focus-ring flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[#6B7280] hover:bg-gray-100" aria-label="Close">
                      <X className="h-5 w-5" aria-hidden="true" />
                    </button>
                  </div>
                  <form action={formAction} className="space-y-4 px-5 py-4">
                    <input type="hidden" name="parts_request_id" value={requestId} />
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md border border-[#E5E7EB] bg-[#F9FAFB] p-3 text-sm">
                      <dt className="font-bold text-[#6B7280]">Request</dt>
                      <dd className="break-words font-black text-[#111827]">{requestNumber ?? "-"}</dd>
                      <dt className="font-bold text-[#6B7280]">Job Card</dt>
                      <dd className="break-words text-[#111827]">{jobCardNumber ?? "-"}</dd>
                    </dl>
                    <ul className="space-y-1 text-sm text-[#111827]">
                      {items.map((i, n) => (
                        <li key={n}>
                          {i.description} — <strong>{i.quantity} {i.unit}</strong>
                          {i.stockNote ? <span className="block text-xs text-[#92400E]">{i.stockNote}</span> : null}
                        </li>
                      ))}
                    </ul>
                    <p className="text-sm text-[#374151]">
                      Data Entry can then correct the material on the same Job Card. The request keeps its number and history, and you approve it again after the correction. Stock does not change.
                    </p>
                    <div>
                      <label htmlFor="return-request-reason" className="block text-sm font-bold text-[#111827]">
                        What needs to be corrected? <span className="text-[#ED1C24]">*</span>
                      </label>
                      <textarea
                        id="return-request-reason"
                        name="reason"
                        required
                        minLength={RETURN_REASON_MIN}
                        maxLength={RETURN_REASON_MAX}
                        rows={3}
                        disabled={pending}
                        placeholder="Example: Material is already in stock. Add it to the Job Card from Inventory."
                        className="focus-ring mt-1 w-full rounded-md border border-[#D1D5DB] px-3 py-2 text-base"
                      />
                    </div>
                    {state?.ok === false ? (
                      <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm font-semibold text-red-700">{state.error}</p>
                    ) : null}
                    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                      <Button type="button" variant="secondary" onClick={() => setOpen(false)} disabled={pending} className="min-h-11">Keep Request</Button>
                      <Button type="submit" disabled={pending} className="min-h-11">
                        {pending ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                        {pending ? "Returning..." : "Return Request"}
                      </Button>
                    </div>
                  </form>
                </div>
              </div>
            </>,
            document.body
          )
        : null}
    </>
  );
}
