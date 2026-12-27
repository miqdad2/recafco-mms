"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, Loader2, Pencil, Plus } from "lucide-react";

import { confirmUnitCostCorrectionAction, getUnitCostReviewAction, previewUnitCostCorrectionAction } from "@/app/actions/material-master";
import { fmtDate, inputCls, labelCls, movementTypeLabel } from "@/components/store/offline-inventory-types";
import { LargeFormModal, useLargeFormModal } from "@/components/ui/large-form-modal";
import type { StockCostRecord, UnitCostJob, UnitCostPreview, UnitCostReview, UnitCostUnchangedJob } from "@/lib/backend/store/unit-cost-corrections";
import { dispatchActionToast } from "@/lib/action-messages";
import { formatKuwaitDateTime } from "@/lib/format/kuwait-time";
import { formatUnitCost, MAX_REASON_LENGTH, NO_STOCK_YET_MESSAGE, parseCorrectedUnitCost, parseCorrectionReason } from "@/lib/store/unit-cost-correction";

// Correct Unit Cost / Add Missing Cost (Material Details). Two steps: enter the
// cost and reason, then check what will change and confirm. The server
// recalculates the same figures inside the save and refuses it if anything
// shown here is out of date.

export type UnitCostRequest = { mode: "correct" | "add"; review: UnitCostReview };

const money = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const qty = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 3 });
const costText = (v: number | null) => (v === null ? "Not recorded" : formatUnitCost(v));
const monthLabel = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const change = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${money(Math.abs(v))}`;
const recordLabel = (r: StockCostRecord) => `${movementTypeLabel(r.movementType, r.reference, r.quantity)} · ${fmtDate(r.date)} · ${qty(r.quantity)} ${r.unit}${r.reference ? ` · ${r.reference}` : ""}`;
const recordsFor = (review: UnitCostReview, mode: UnitCostRequest["mode"]) => review.records.filter((r) => (mode === "add" ? r.unitCost === null : r.unitCost !== null));

const primary = "focus-ring inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md bg-[#ED1C24] px-5 text-sm font-bold text-white hover:bg-[#c8181e] disabled:opacity-50";
const secondary = "focus-ring inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-[#D1D5DB] bg-white px-4 text-sm font-bold text-[#111827] hover:bg-gray-50 disabled:opacity-50";

/**
 * Material Details > Inventory Unit Cost: Last Unit Cost, the stock record it
 * comes from, any record without a cost, and the actions beside them. The same
 * section for every user with the right; it shows this material's stock cost
 * only, so a user without cost access needs no Cost Summary.
 */
export function UnitCostPanel({ materialKey, onOpen }: { materialKey: string; onOpen: (request: UnitCostRequest) => void }) {
  const [state, setState] = useState<{ review: UnitCostReview } | { error: string } | null>(null);
  useEffect(() => {
    let alive = true;
    getUnitCostReviewAction(materialKey)
      .then((r) => alive && setState(r.ok ? { review: r.data } : { error: r.error }))
      .catch(() => alive && setState({ error: "Could not load the unit cost. Close this window and try again." }));
    return () => {
      alive = false;
    };
  }, [materialKey]);

  const frame = (children: React.ReactNode) => (
    <section aria-label="Inventory Unit Cost" data-unit-cost-panel className="rounded-md border border-[#D1D5DB] bg-white px-4 py-3 text-sm text-[#4B5563]">
      <p className="font-bold">Inventory Unit Cost</p>
      {children}
    </section>
  );
  if (state === null) {
    return frame(
      <p className="mt-1 flex items-center gap-2">
        <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Loading unit cost…
      </p>
    );
  }
  if ("error" in state) return frame(<p role="alert" className="mt-1 font-semibold text-[#B91C1C]">{state.error}</p>);
  const { review } = state;
  if (review.records.length === 0) return frame(<p className="mt-1 font-semibold text-[#111827]">{NO_STOCK_YET_MESSAGE}</p>);
  const source = review.records.find((r) => r.isSource) ?? null;
  const missing = recordsFor(review, "add");
  return frame(
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div>
          <p className="text-lg font-black tabular-nums text-[#111827]">
            {review.lastUnitCost === null ? (
              <span className="font-semibold text-amber-800">Not recorded</span>
            ) : (
              <>
                {formatUnitCost(review.lastUnitCost)} <span className="text-sm font-semibold text-[#4B5563]">KWD per {review.unit}</span>
              </>
            )}
          </p>
          <p>Last Unit Cost{review.lastUnitCost !== null && <> · Stock value {money(review.stockValue)} KWD</>}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {missing.length > 0 && (
            <button type="button" className={secondary} onClick={() => onOpen({ mode: "add", review })}>
              <Plus className="h-4 w-4" aria-hidden="true" /> Add Missing Cost
            </button>
          )}
          {recordsFor(review, "correct").length > 0 && (
            <button type="button" className={secondary} onClick={() => onOpen({ mode: "correct", review })}>
              <Pencil className="h-4 w-4" aria-hidden="true" /> Correct Unit Cost
            </button>
          )}
        </div>
      </div>
      {source && (
        <p className="mt-1.5 [overflow-wrap:anywhere]">
          From: <strong className="text-[#111827]">{recordLabel(source)}</strong>
        </p>
      )}
      {missing.length > 0 && (
        <p className="mt-1 font-semibold text-amber-800 [overflow-wrap:anywhere]">
          No cost recorded: {recordLabel(missing[0])}
          {missing.length > 1 && ` and ${missing.length - 1} more`}
        </p>
      )}
      {review.history.length > 0 && (
        <details className="mt-1">
          <summary className="focus-ring inline-flex min-h-11 cursor-pointer items-center rounded font-bold text-[#111827]">Cost corrections ({review.history.length})</summary>
          <ul className="space-y-2">
            {review.history.map((h) => (
              <li key={h.id}>
                <span className="font-semibold tabular-nums text-[#111827]">
                  {costText(h.previous)} → {formatUnitCost(h.next)}
                </span>{" "}
                · {movementTypeLabel(h.movementType, null, 1)} {fmtDate(h.date)} · {h.by}, {formatKuwaitDateTime(h.at)}
                <span className="block [overflow-wrap:anywhere]">Reason: {h.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function ChangeRow({ label, before, after }: { label: string; before: string; after: string }) {
  const same = before === after;
  return (
    <tr className="border-t border-[#E5E7EB]">
      <th scope="row" className="py-2 pr-3 text-left font-semibold text-[#374151]">{label}</th>
      <td className="py-2 pl-2 text-right tabular-nums text-[#4B5563]">{before}</td>
      <td className={`py-2 pl-2 text-right tabular-nums ${same ? "text-[#4B5563]" : "font-bold text-[#111827]"}`}>{after}</td>
    </tr>
  );
}

const UNCHANGED_REASON: Record<UnitCostUnchangedJob["reason"], string> = {
  saved_automatically: "price already saved at issue",
  entered: "price entered for this job",
  job_card_price: "Job Card price",
};

function Jobs({ preview }: { preview: UnitCostPreview }) {
  const { changingJobs, unchangedJobs, hiddenChanging, hiddenUnchanged } = preview;
  const changing = (j: UnitCostJob) => (
    <li key={j.id} className="[overflow-wrap:anywhere]">
      <strong className="text-[#111827]">{j.number}</strong> ({j.status})
      {j.after !== null && <span className="tabular-nums">: {j.before === null ? "Price missing" : money(j.before)} → <strong className="text-[#111827]">{money(j.after)} KWD</strong></span>}
    </li>
  );
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <section className="rounded-md border border-[#D1D5DB] p-3">
        <h3 className="text-sm font-bold text-[#111827]">Open Job Cards that will change ({changingJobs.length + hiddenChanging})</h3>
        {changingJobs.length > 0 ? <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto">{changingJobs.map(changing)}</ul> : hiddenChanging === 0 && <p className="mt-1.5">None.</p>}
        {hiddenChanging > 0 && <p className="mt-1">{hiddenChanging} not shown to you.</p>}
      </section>
      <section className="rounded-md border border-[#D1D5DB] p-3">
        <h3 className="text-sm font-bold text-[#111827]">Open Job Cards that keep their saved price ({unchangedJobs.length + hiddenUnchanged})</h3>
        {unchangedJobs.length > 0 ? (
          <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto">
            {unchangedJobs.map((j) => (
              <li key={`${j.id}:${j.reason}`} className="[overflow-wrap:anywhere]">
                <strong className="text-[#111827]">{j.number}</strong> ({j.status}): {UNCHANGED_REASON[j.reason]}
                {j.unitCost !== null && <span className="tabular-nums">, {formatUnitCost(j.unitCost)} KWD</span>}
              </li>
            ))}
          </ul>
        ) : (
          hiddenUnchanged === 0 && <p className="mt-1.5">None.</p>
        )}
        {hiddenUnchanged > 0 && <p className="mt-1">{hiddenUnchanged} not shown to you.</p>}
        {unchangedJobs.some((j) => j.reason === "saved_automatically") && <p className="mt-1.5">If a saved price came from this stock record, the Manager sees both amounts in Closure Review.</p>}
      </section>
    </div>
  );
}

function CorrectionForm({ request, onSaved }: { request: UnitCostRequest; onSaved: () => void }) {
  const { mode, review } = request;
  const modal = useLargeFormModal();
  const router = useRouter();
  const records = recordsFor(review, mode);
  const [recordId, setRecordId] = useState((records.find((r) => r.isSource) ?? records[0]).id);
  const [cost, setCost] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<UnitCostPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submission = useRef<string>("");
  const changesRef = useRef<HTMLHeadingElement>(null);
  const record = records.find((r) => r.id === recordId)!;

  useEffect(() => {
    if (preview) changesRef.current?.focus();
  }, [preview]);

  function edited(update: () => void) {
    update();
    setPreview(null);
    setError(null);
  }

  async function check(keepMessage: string | null = null) {
    const parsed = parseCorrectedUnitCost(cost);
    const why = parseCorrectionReason(reason);
    if (!parsed.ok || !why.ok) {
      setError(!parsed.ok ? parsed.error : !why.ok ? why.error : null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await previewUnitCostCorrectionAction({ key: review.key, recordId, unitCost: cost });
      if (r.ok) {
        submission.current = crypto.randomUUID();
        setPreview(r.data);
        setError(keepMessage);
      } else {
        setPreview(null);
        setError(keepMessage ? `${keepMessage} ${r.error}` : r.error);
      }
    } catch {
      setError("Could not reach the server. Nothing was changed.");
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const r = await confirmUnitCostCorrectionAction({ key: review.key, recordId, unitCost: cost, reason, token: preview.token, submissionId: submission.current });
      if (!r.ok) {
        setError(r.error);
        return;
      }
      if (r.data.status === "changed") {
        await check(r.data.message);
        return;
      }
      dispatchActionToast({ tone: "success", title: mode === "add" ? "Unit cost added" : "Unit cost corrected", description: `${review.name}: ${formatUnitCost(r.data.unitCost)} KWD per ${review.unit}` });
      router.refresh();
      onSaved();
    } catch {
      setError("The connection was lost. Press Confirm again: it will not be saved twice.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="space-y-4 text-sm text-[#4B5563]"
      onSubmit={(e) => {
        e.preventDefault();
        void (preview ? confirm() : check());
      }}
    >
      {!preview ? (
        <>
          {records.length > 1 ? (
            <div>
              <label htmlFor="unit-cost-record" className={labelCls}>Stock record</label>
              <select id="unit-cost-record" value={recordId} onChange={(e) => edited(() => setRecordId(e.target.value))} className={`${inputCls} min-h-11`}>
                {records.map((r) => (
                  <option key={r.id} value={r.id}>
                    {recordLabel(r)}
                    {r.unitCost !== null ? ` · ${formatUnitCost(r.unitCost)} KWD` : ""}
                    {r.isSource ? " (used now)" : ""}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-md border border-[#D1D5DB] bg-[#F9FAFB] px-4 py-3 sm:grid-cols-4">
            {[
              ["Source", movementTypeLabel(record.movementType, record.reference, record.quantity)],
              ["Date", fmtDate(record.date)],
              ["Quantity (will not change)", `${qty(record.quantity)} ${record.unit}`],
              ["Current unit cost", record.unitCost === null ? "Not recorded" : `${formatUnitCost(record.unitCost)} KWD`],
            ].map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd className="font-bold text-[#111827]">{value}</dd>
              </div>
            ))}
            {record.reference && (
              <div className="col-span-2 sm:col-span-4">
                <dt className="inline">Reference: </dt>
                <dd className="inline font-semibold text-[#111827] [overflow-wrap:anywhere]">{record.reference}</dd>
              </div>
            )}
          </dl>
          <div className="grid gap-4 sm:grid-cols-[14rem_minmax(0,1fr)]">
            <div>
              <label htmlFor="unit-cost-new" className={labelCls}>
                {mode === "add" ? "Unit cost" : "Corrected unit cost"} (KWD per {record.unit}) <span className="text-[#ED1C24]">*</span>
              </label>
              <input id="unit-cost-new" autoFocus type="text" inputMode="decimal" autoComplete="off" placeholder="0.000" value={cost} onChange={(e) => edited(() => setCost(e.target.value))} className={`${inputCls} min-h-11 text-right tabular-nums`} />
            </div>
            <div>
              <label htmlFor="unit-cost-reason" className={labelCls}>
                Reason <span className="text-[#ED1C24]">*</span>
              </label>
              <textarea id="unit-cost-reason" rows={2} maxLength={MAX_REASON_LENGTH} placeholder="Example: supplier invoice shows 16.000" value={reason} onChange={(e) => edited(() => setReason(e.target.value))} className={inputCls} />
            </div>
          </div>
        </>
      ) : (
        <>
          <div>
            <h3 ref={changesRef} tabIndex={-1} className="text-base font-bold text-[#111827] outline-none">Check what will change</h3>
            <p className="mt-0.5">{recordLabel(record)}</p>
            <p className="[overflow-wrap:anywhere]">Reason: {reason.trim()}</p>
          </div>
          <table className="w-full">
            <thead>
              <tr className="text-[#374151]">
                <th className="pb-1.5 text-left font-semibold">KWD</th>
                <th className="w-20 pb-1.5 sm:w-32 text-right font-semibold">Now</th>
                <th className="w-20 pb-1.5 sm:w-32 text-right font-semibold">After</th>
              </tr>
            </thead>
            <tbody>
              <ChangeRow label={`Unit cost of this record (per ${record.unit})`} before={costText(preview.unitCost.before)} after={formatUnitCost(preview.unitCost.after)} />
              <ChangeRow label="Total of this record" before={preview.recordTotal.before === null ? "Not recorded" : money(preview.recordTotal.before)} after={money(preview.recordTotal.after)} />
              <ChangeRow label="Last Unit Cost" before={costText(preview.lastUnitCost.before)} after={costText(preview.lastUnitCost.after)} />
              <ChangeRow label={`Current Stock Value (${qty(preview.balance)} ${record.unit})`} before={money(preview.stockValue.before)} after={money(preview.stockValue.after)} />
              {preview.received && <ChangeRow label={`Received Value of this material, ${monthLabel(preview.received.month)}`} before={money(preview.received.before)} after={money(preview.received.after)} />}
            </tbody>
          </table>
          {preview.unitCost.after === 0 && <p className="font-semibold text-amber-800">0.000 means this stock was free of charge.</p>}
          {preview.lastUnitCost.before === preview.lastUnitCost.after && <p>Last Unit Cost stays the same because it comes from another stock record.</p>}
          <section className="rounded-md border border-[#D1D5DB] p-3">
            <h3 className="text-sm font-bold text-[#111827]">Management dashboard (FMP)</h3>
            <p className="mt-1 tabular-nums">
              Received Value, {monthLabel(preview.fmp.month)}: <strong className="text-[#111827]">{preview.fmp.receivedChange === 0 ? "no change" : `${change(preview.fmp.receivedChange)} KWD`}</strong>
              {" · "}Current stock value: <strong className="text-[#111827]">{preview.fmp.stockValueChange === 0 ? "no change" : `${change(preview.fmp.stockValueChange)} KWD`}</strong>
            </p>
            {preview.received === null ? (
              <p className="mt-1">Opening stock is not part of Received Value.</p>
            ) : preview.received.month !== preview.fmp.month ? (
              <p className="mt-1">This stock was received in {monthLabel(preview.received.month)}. MMS sends FMP only the current month, so FMP will not receive the change to {monthLabel(preview.received.month)}.</p>
            ) : null}
          </section>
          <Jobs preview={preview} />
          <p>
            <strong className="text-[#111827]">Will not change:</strong> stock quantities, prices already saved on issues, Issued Value, Job Card prices, Default Job Card Price, closed Job Cards, and the original request or import record.
          </p>
        </>
      )}

      {error && (
        <p role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 font-semibold text-[#B91C1C]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-3 border-t border-[#E5E7EB] pt-4">
        <button type="button" className={secondary} disabled={busy} onClick={() => (preview ? edited(() => {}) : modal?.requestClose())}>
          {preview ? "Back" : "Cancel"}
        </button>
        <button type="submit" className={primary} disabled={busy}>
          {busy && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
          {preview ? (mode === "add" ? "Confirm Cost" : "Confirm Correction") : "Check Changes"}
        </button>
      </div>
    </form>
  );
}

export function UnitCostCorrectionDialog({ request, onClose }: { request: UnitCostRequest; onClose: () => void }) {
  return (
    <LargeFormModal title={request.mode === "add" ? "Add Missing Cost" : "Correct Unit Cost"} subtitle={request.review.name} size="compact" onClose={onClose}>
      <CorrectionForm request={request} onSaved={onClose} />
    </LargeFormModal>
  );
}
