"use client";

import { useActionState, useState } from "react";

import { reviewRequestQuantitiesAction, type ReviewQuantitiesState } from "@/app/actions/phase4";
import { Button } from "@/components/ui/button";
import { endsCorrectionFromStock, missingOf, outstandingOf, type ReviewLine } from "@/lib/parts-requests/quantity-review";

/**
 * The Manager checks how much a request still has to bring, before the next
 * receipt. The request's own quantities are shown and stay unless another one is
 * typed. approve: the request still waits for approval; saving approves it.
 * returned: the Manager sent it back for correction.
 */
export function RequestQuantityForm({ requestId, version, lines, approve, returned = false }: { requestId: string; version: string; lines: ReviewLine[]; approve: boolean; returned?: boolean }) {
  const [state, action, pending] = useActionState<ReviewQuantitiesState, FormData>(reviewRequestQuantitiesAction, null);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  // The page refreshes itself. When the request changed meanwhile, what was typed
  // for the old quantities is dropped and the Manager is told; a refusal stays.
  const [seen, setSeen] = useState(version);
  const [moved, setMoved] = useState(false);
  if (seen !== version) {
    setSeen(version);
    setTyped({});
    setMoved(true);
  }
  const valueOf = (l: ReviewLine) => typed[l.itemId] ?? String(outstandingOf(l));
  const changed = lines.some((l) => Number(valueOf(l)) !== outstandingOf(l));
  const over = lines.some((l) => Number(valueOf(l)) > missingOf(l));
  const nothingMissing = lines.length > 0 && lines.every((l) => missingOf(l) <= 0);
  const endsCorrection = approve && endsCorrectionFromStock(lines, returned);
  const needsReason = changed || (over && !endsCorrection);

  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="parts_request_id" value={requestId} />
      <input type="hidden" name="expected_version" value={version} />
      {nothingMissing ? (
        <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm font-semibold text-[#92400E]">
          Everything on this request is already in stock.{" "}
          {endsCorrection
            ? "No delivery is expected. Approve the correction, then Data Entry issues it with Process Materials."
            : `${approve ? "No approval is needed: " : ""}Process Materials issues it, and the request is then completed. ${approve ? "Approve only if another delivery is still coming." : ""}`}
        </p>
      ) : null}
      <ul className="space-y-3">
        {lines.map((l) => {
          const missing = missingOf(l);
          const tooMuch = Number(valueOf(l)) > missing;
          return (
            <li key={l.itemId} className="rounded-md border border-[#E5E7EB] p-3">
              <p className="break-words text-sm font-bold text-[#111827]">{l.description}</p>
              <p className="mt-1 text-sm text-[#4B5563]">
                Requested: {l.requested} {l.unit} · Received: {l.received} · In stock: {l.inStock} · Still needed: {l.needed}
              </p>
              <label className="mt-2 block text-sm font-semibold text-[#374151]" htmlFor={`outstanding_${l.itemId}`}>
                Still to receive ({l.unit})
              </label>
              <input
                id={`outstanding_${l.itemId}`}
                name={`outstanding_${l.itemId}`}
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                required
                value={valueOf(l)}
                onChange={(e) => setTyped((t) => ({ ...t, [l.itemId]: e.target.value }))}
                className="focus-ring mt-1 min-h-11 w-32 rounded-md border border-[#E5E7EB] px-3 py-2"
              />
              {l.conversion ? <span className="ml-2 text-xs text-[#4B5563]">1 {l.purchaseUnit} = {l.conversion} {l.unit}</span> : null}
              {tooMuch ? (
                <p className="mt-2 text-sm font-semibold text-[#92400E]">
                  {missing > 0 ? `Only ${missing} ${l.unit} ${missing === 1 ? "is" : "are"} missing.` : "Nothing is missing: it is in stock."}{" "}
                  {nothingMissing ? null : <button type="button" className="focus-ring min-h-11 underline" onClick={() => setTyped((t) => ({ ...t, [l.itemId]: String(missing) }))}>
                    Use {missing}
                  </button>}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
      <div>
        <label className="block text-sm font-semibold text-[#374151]" htmlFor="review-note">
          {changed ? "Why does the quantity change?" : needsReason ? "Why is another delivery needed?" : "Note (optional)"}
          {needsReason ? <span className="text-[#B91C1C]"> *</span> : null}
        </label>
        <textarea id="review-note" name="comments" required={needsReason} value={note} onChange={(e) => setNote(e.target.value)} className="focus-ring mt-1 min-h-20 w-full rounded-md border border-[#E5E7EB] px-3 py-2" />
      </div>
      {state?.ok === false ? <p role="alert" className="text-sm font-semibold text-[#B91C1C]">{state.error}</p> : null}
      {moved && !state ? <p role="status" className="text-sm font-semibold text-[#92400E]">This request changed after you opened it. Check the latest quantities before you save.</p> : null}
      {state?.ok ? <p role="status" className="text-sm font-semibold text-green-700">Saved.</p> : null}
      <Button type="submit" disabled={pending || (!approve && !changed)} className="w-full">
        {pending ? "Saving…" : approve ? "Approve" : "Save Quantity"}
      </Button>
    </form>
  );
}
