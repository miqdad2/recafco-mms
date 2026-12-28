"use client";

import { useEffect, useRef, useState } from "react";
import { unstable_isUnrecognizedActionError as isUnrecognizedActionError, useRouter } from "next/navigation";
import { AlertCircle, Loader2, Pencil, Plus, RefreshCw } from "lucide-react";

import { confirmUnitCostCorrectionAction, getUnitCostReviewAction, previewUnitCostCorrectionAction, saveCostEstimateAction } from "@/app/actions/material-master";
import { fmtDate, inputCls, labelCls, movementTypeLabel } from "@/components/store/offline-inventory-types";
import { LargeFormModal, useLargeFormModal } from "@/components/ui/large-form-modal";
import type { StockCostRecord, UnitCostJob, UnitCostPreview, UnitCostReview, UnitCostUnchangedJob } from "@/lib/backend/store/unit-cost-corrections";
import { dispatchActionToast } from "@/lib/action-messages";
import { formatKuwaitDateTime } from "@/lib/format/kuwait-time";
import { formatUnitCost, parseCorrectedUnitCost } from "@/lib/store/unit-cost-correction";
import { priceUnitLabel, stockQuantityLabel } from "@/lib/store/stock-unit-label";

// Correct Unit Cost / Add Missing Cost (Material Details). Two steps: enter the
// cost, then review what will change and save. The server
// recalculates the same figures inside the save and refuses it if anything
// shown here is out of date.

// "estimate": the material has no stock record yet, so its cost is an estimate.
export type UnitCostRequest = { mode: "correct" | "add" | "estimate"; review: UnitCostReview };

const money = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const costText = (v: number | null) => (v === null ? "Not recorded" : formatUnitCost(v));
const monthLabel = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const change = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${money(Math.abs(v))}`;
const recordLabel = (r: StockCostRecord) => `${movementTypeLabel(r.movementType, r.reference, r.quantity)} · ${fmtDate(r.date)} · ${stockQuantityLabel(r.quantity, r.unit)} · ${r.shownReference}`;
const recordsFor = (review: UnitCostReview, mode: UnitCostRequest["mode"]) => review.records.filter((r) => (mode === "add" ? r.unitCost === null : r.unitCost !== null));

/** "Received 31 Oct 2026 · Reference REC/MAT/GEN/0009", or "· No reference · Movement 1a2b3c4d" */
const sourceText = (r: StockCostRecord) => `${movementTypeLabel(r.movementType, r.reference, r.quantity)} ${fmtDate(r.date)} · ${r.reference ? "Reference" : "No reference ·"} ${r.shownReference}`;

// Blue = what stock cost; RECAFCO red stays for the Job Card price.
const primary = "focus-ring inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md bg-[#2563EB] px-5 text-sm font-bold text-white hover:bg-[#1D4ED8] disabled:opacity-50";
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
    <section aria-label="Inventory Unit Cost" data-unit-cost-panel className="row-span-4 grid grid-rows-subgrid gap-y-3 rounded-md border border-[#D1D5DB] bg-white px-4 py-4 text-sm text-[#4B5563]">
      {children}
    </section>
  );
  const heading = <p className="font-bold">Inventory Unit Cost</p>;
  if (state === null) {
    return frame(
      <div>
        {heading}
        <p className="mt-1 flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Loading unit cost…
        </p>
      </div>
    );
  }
  if ("error" in state) return frame(<div>{heading}<p role="alert" className="mt-1 font-semibold text-[#B91C1C]">{state.error}</p></div>);
  const { review } = state;
  if (review.records.length === 0) {
    const estimate = currentEstimate(review);
    return frame(
      <>
        <div>
          {heading}
          <p className="mt-1 text-2xl font-black tabular-nums text-[#111827]">
            {estimate === null ? (
              <span className="text-xl font-bold text-amber-800">Not recorded</span>
            ) : (
              <>
                {formatUnitCost(estimate)} <span className="text-base font-semibold text-[#4B5563]">KWD per {priceUnitLabel(review.unit)}</span>{" "}
                <span className="align-middle text-sm font-bold text-amber-800">Estimated</span>
              </>
            )}
          </p>
        </div>
        <p>No stock received yet. The receipt sets the confirmed cost.</p>
        <div>
          <button type="button" className={`${primary} w-full sm:w-auto`} onClick={() => onOpen({ mode: "estimate", review })}>
            {estimate === null ? <Plus className="h-4 w-4" aria-hidden="true" /> : <Pencil className="h-4 w-4" aria-hidden="true" />}
            {estimate === null ? "Add Cost" : "Correct Estimated Cost"}
          </button>
        </div>
        <EstimateHistory review={review} />
      </>
    );
  }
  const source = review.records.find((r) => r.isSource) ?? null;
  const missing = recordsFor(review, "add");
  return frame(
    <>
      <div>
        {heading}
        <p className="mt-1 text-2xl font-black tabular-nums text-[#111827]">
          {review.lastUnitCost === null ? (
            <span className="text-xl font-bold text-amber-800">Not recorded</span>
          ) : (
            <>
              {formatUnitCost(review.lastUnitCost)} <span className="text-base font-semibold text-[#4B5563]">KWD per {priceUnitLabel(review.unit)}</span>
            </>
          )}
        </p>
      </div>
      <div className="space-y-1 [overflow-wrap:anywhere]">
        {source && <p>{sourceText(source)}</p>}
        {missing.length > 0 && (
          <p className="font-semibold text-amber-800">
            No cost recorded: {sourceText(missing[0])}
            {missing.length > 1 && ` and ${missing.length - 1} more`}
          </p>
        )}
      </div>
      <div className="flex flex-wrap content-start gap-2">
        {missing.length > 0 && (
          <button type="button" className={`${primary} w-full sm:w-auto`} onClick={() => onOpen({ mode: "add", review })}>
            <Plus className="h-4 w-4" aria-hidden="true" /> Add Missing Cost
          </button>
        )}
        {recordsFor(review, "correct").length > 0 && (
          <button type="button" className={`${primary} w-full sm:w-auto`} onClick={() => onOpen({ mode: "correct", review })}>
            <Pencil className="h-4 w-4" aria-hidden="true" /> {review.lastUnitCost === 0 ? "Add Cost" : "Correct Unit Cost"}
          </button>
        )}
      </div>
      {(review.history.length > 0 || review.estimates.length > 0) && (
      <div>
      {review.history.length > 0 && (
        <details>
          <summary className="focus-ring inline-flex min-h-11 cursor-pointer items-center rounded font-bold text-[#111827]">Cost corrections ({review.history.length})</summary>
          <ul className="space-y-2">
            {review.history.map((h) => (
              <li key={h.id}>
                <span className="font-semibold tabular-nums text-[#111827]">
                  {costText(h.previous)} → {formatUnitCost(h.next)}
                </span>{" "}
                · {h.by}, {formatKuwaitDateTime(h.at)}
                <span className="block [overflow-wrap:anywhere]">
                  {movementTypeLabel(h.movementType, h.reference, 1)} {fmtDate(h.date)} · {h.reference ? "Reference" : "No reference ·"} <strong className="text-[#111827]">{h.shownReference}</strong>
                </span>
                {h.reason && <span className="block [overflow-wrap:anywhere]">Reason: {h.reason}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      <EstimateHistory review={review} />
      </div>
      )}
    </>
  );
}

const currentEstimate = (review: UnitCostReview) => review.estimates[0]?.next ?? null;

function EstimateHistory({ review }: { review: UnitCostReview }) {
  if (review.estimates.length === 0) return null;
  return (
    <details>
      <summary className="focus-ring inline-flex min-h-11 cursor-pointer items-center rounded font-bold text-[#111827]">Estimated costs ({review.estimates.length})</summary>
      <ul className="space-y-2">
        {review.estimates.map((h) => (
          <li key={h.id}>
            <span className="font-semibold tabular-nums text-[#111827]">
              {costText(h.previous)} → {formatUnitCost(h.next)}
            </span>{" "}
            · {h.by}, {formatKuwaitDateTime(h.at)}
            {h.purchase && (
              <span className="block">
                From the purchase: {stockQuantityLabel(h.purchase.quantity, h.purchase.unit)}, {money(h.purchase.total)} KWD
              </span>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

function EstimateForm({ review, onSaved }: { review: UnitCostReview; onSaved: () => void }) {
  const modal = useLargeFormModal();
  const router = useRouter();
  const current = currentEstimate(review);
  const unit = priceUnitLabel(review.unit);
  const [cost, setCost] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submission = useRef<string>("");

  async function save() {
    const parsed = parseCorrectedUnitCost(cost);
    if (!parsed.ok) return setError(parsed.error);
    submission.current ||= crypto.randomUUID();
    setBusy(true);
    setError(null);
    try {
      const r = await saveCostEstimateAction({ key: review.key, unitCost: cost, expected: current, submissionId: submission.current });
      if (!r.ok) return setError(r.error);
      dispatchActionToast({ tone: "success", title: "Estimated cost saved", description: `${review.name}: ${formatUnitCost(r.data.unitCost)} KWD per ${unit}` });
      router.refresh();
      onSaved();
    } catch (e) {
      setError(isUnrecognizedActionError(e) ? "This page is out of date. Note the amount, then refresh the page." : "The connection was lost. Press Save again: it will not be saved twice.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="flex min-h-0 flex-1 flex-col text-sm text-[#4B5563]"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) void save();
      }}
    >
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
        <p>
          Current estimate: <strong className="tabular-nums text-[#111827]">{current === null ? "Not recorded" : `${formatUnitCost(current)} KWD per ${unit}`}</strong>
        </p>
        <div>
          <label htmlFor="estimate-cost" className="mb-1.5 block text-base font-bold text-[#111827]">Estimated Unit Cost (KWD per {unit})</label>
          <input
            id="estimate-cost"
            autoFocus
            type="text"
            inputMode="decimal"
            autoComplete="off"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "estimate-cost-error" : undefined}
            value={cost}
            onChange={(e) => {
              setCost(e.target.value);
              setError(null);
              submission.current = "";
            }}
            className="focus-ring h-14 w-full rounded-md border border-[#9CA3AF] bg-white px-4 text-2xl font-bold tabular-nums text-[#111827]"
          />
        </div>
        <p>Used for new Job Cards until priced stock is received. It adds no stock value and changes no saved price.</p>
      </div>
      <div className="shrink-0 space-y-3 border-t border-[#E5E7EB] px-6 py-4">
        {error && (
          <p id="estimate-cost-error" role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 font-semibold text-[#B91C1C]">
            {error}
          </p>
        )}
        <div className="flex gap-3 sm:justify-end">
          <button type="button" className={`${secondary} flex-1 sm:flex-none`} disabled={busy} onClick={() => modal?.requestClose()}>Cancel</button>
          <button type="submit" className={`${primary} flex-1 sm:flex-none`} disabled={busy}>{busy ? "Saving…" : "Save Cost"}</button>
        </div>
      </div>
    </form>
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
    <div className="grid gap-3">
      <section className="rounded-md border border-[#D1D5DB] p-3">
        <h3 className="text-sm font-bold text-[#111827]">Open Job Cards that will change ({changingJobs.length + hiddenChanging})</h3>
        {changingJobs.length > 0 ? <ul className="mt-1.5 space-y-1">{changingJobs.map(changing)}</ul> : hiddenChanging === 0 && <p className="mt-1.5">None.</p>}
        {hiddenChanging > 0 && <p className="mt-1">{hiddenChanging} not shown to you.</p>}
      </section>
      <section className="rounded-md border border-[#D1D5DB] p-3">
        <h3 className="text-sm font-bold text-[#111827]">Open Job Cards that keep their saved price ({unchangedJobs.length + hiddenUnchanged})</h3>
        {unchangedJobs.length > 0 ? (
          <ul className="mt-1.5 space-y-1">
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
  const [preview, setPreview] = useState<UnitCostPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The server runs another build and no longer knows this page's actions: no
  // retry can work, only a refresh. Stays set until then.
  const [outdated, setOutdated] = useState(false);
  const submission = useRef<string>("");
  const changesRef = useRef<HTMLHeadingElement>(null);
  const record = records.find((r) => r.id === recordId)!;
  const unit = priceUnitLabel(record.unit);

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
    if (!parsed.ok) {
      setError(parsed.error);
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
    } catch (e) {
      if (isUnrecognizedActionError(e)) setOutdated(true);
      else setError("Could not reach the server. Nothing was changed.");
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const r = await confirmUnitCostCorrectionAction({ key: review.key, recordId, unitCost: cost, token: preview.token, submissionId: submission.current });
      if (!r.ok) {
        setError(r.error);
        return;
      }
      if (r.data.status === "changed") {
        await check(r.data.message);
        return;
      }
      dispatchActionToast({ tone: "success", title: mode === "add" ? "Unit cost added" : "Unit cost corrected", description: `${review.name}: ${formatUnitCost(r.data.unitCost)} KWD per ${priceUnitLabel(review.unit)}` });
      router.refresh();
      onSaved();
    } catch (e) {
      if (isUnrecognizedActionError(e)) setOutdated(true);
      else setError("The connection was lost. Press Save Cost again: it will not be saved twice.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="flex min-h-0 flex-1 flex-col text-sm text-[#4B5563]"
      onSubmit={(e) => {
        e.preventDefault();
        if (outdated) return;
        void (preview ? confirm() : check());
      }}
    >
      {/* The only scrolling part: the title above and the actions below stay visible. */}
      <div
        data-review-scroll
        className="focus-ring min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-5"
        {...(preview ? { tabIndex: 0, role: "region", "aria-labelledby": "unit-cost-review-heading" } : {})}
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
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-md border border-[#D1D5DB] bg-[#F9FAFB] px-4 py-3">
              {[
                [`${movementTypeLabel(record.movementType, record.reference, record.quantity)} on`, fmtDate(record.date)],
                [record.reference ? "Reference" : "No reference", record.shownReference],
                ["Quantity", stockQuantityLabel(record.quantity, record.unit)],
                ["Current unit cost", record.unitCost === null ? "Not recorded" : `${formatUnitCost(record.unitCost)} KWD per ${unit}`],
              ].map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt>{label}</dt>
                  <dd className="font-bold text-[#111827] [overflow-wrap:anywhere]">{value}</dd>
                </div>
              ))}
            </dl>
            <div>
              <label htmlFor="unit-cost-new" className="mb-1.5 block text-base font-bold text-[#111827]">
                {mode === "add" ? "Unit Cost" : "New Unit Cost"} (KWD per {unit})
              </label>
              <input
                id="unit-cost-new"
                autoFocus
                type="text"
                inputMode="decimal"
                autoComplete="off"
                aria-required="true"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "unit-cost-error" : undefined}
                placeholder="Enter amount"
                value={cost}
                onChange={(e) => edited(() => setCost(e.target.value))}
                className="focus-ring h-14 w-full rounded-md border border-[#9CA3AF] bg-white px-4 text-2xl font-bold tabular-nums text-[#111827] placeholder:text-base placeholder:font-normal placeholder:text-[#6B7280]"
              />
            </div>
          </>
        ) : (
          <>
            <div>
              <h3 id="unit-cost-review-heading" ref={changesRef} tabIndex={-1} className="text-base font-bold text-[#111827] outline-none">Review changes</h3>
              <p className="mt-0.5 [overflow-wrap:anywhere]">{recordLabel(record)}</p>
            </div>
            <dl className="grid grid-cols-2 gap-3 tabular-nums">
              <div className="rounded-md border border-[#D1D5DB] px-4 py-3">
                <dt className="font-semibold">Old unit cost</dt>
                <dd className="mt-0.5 text-xl font-bold text-[#374151]">{costText(preview.unitCost.before)}</dd>
                <dd>{preview.unitCost.before === null ? "\u00a0" : `KWD per ${unit}`}</dd>
              </div>
              <div className="rounded-md border-2 border-[#2563EB] px-4 py-3">
                <dt className="font-semibold">New unit cost</dt>
                <dd className="mt-0.5 text-xl font-black text-[#111827]">{formatUnitCost(preview.unitCost.after)}</dd>
                <dd>KWD per {unit}</dd>
              </div>
            </dl>
            <Jobs preview={preview} />
            <table className="w-full">
              <thead>
                <tr className="text-[#374151]">
                  <th className="pb-1.5 text-left font-semibold">KWD</th>
                  <th className="w-20 pb-1.5 sm:w-32 text-right font-semibold">Now</th>
                  <th className="w-20 pb-1.5 sm:w-32 text-right font-semibold">After</th>
                </tr>
              </thead>
              <tbody>
                <ChangeRow label="Total of this record" before={preview.recordTotal.before === null ? "Not recorded" : money(preview.recordTotal.before)} after={money(preview.recordTotal.after)} />
                <ChangeRow label="Last Unit Cost" before={costText(preview.lastUnitCost.before)} after={costText(preview.lastUnitCost.after)} />
                <ChangeRow label={`Current Stock Value (${stockQuantityLabel(preview.balance, record.unit)})`} before={money(preview.stockValue.before)} after={money(preview.stockValue.after)} />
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
            <p>
              <strong className="text-[#111827]">Will not change:</strong> stock quantities, prices already saved on issues, Issued Value, Job Card prices, Default Job Card Price, closed Job Cards, and the original request or import record.
            </p>
          </>
        )}
      </div>

      <div className="shrink-0 space-y-3 border-t border-[#E5E7EB] px-6 py-4">
        {outdated && (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <p className="font-semibold">Cost corrections are temporarily unavailable. Refresh this page.</p>
              <p className="mt-0.5">
                Note the amount before you refresh: <strong className="tabular-nums">{cost.trim() || "none entered"}</strong>
                {cost.trim() && ` KWD per ${unit}`}
              </p>
            </div>
          </div>
        )}
        {error && !outdated && (
          <p id="unit-cost-error" role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 font-semibold text-[#B91C1C]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}
        <div className="flex gap-3 sm:justify-end">
          <button type="button" className={`${secondary} flex-1 sm:flex-none`} disabled={busy} onClick={() => (preview ? edited(() => {}) : modal?.requestClose())}>
            {preview ? "Back" : "Cancel"}
          </button>
          {outdated ? (
            <button type="button" className={`${primary} flex-1 sm:flex-none`} onClick={() => window.location.reload()}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" /> Refresh Page
            </button>
          ) : (
            <button type="submit" className={`${primary} flex-1 sm:flex-none`} disabled={busy}>
              {busy && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
              {preview ? "Save Cost" : "Review Changes"}
            </button>
          )}
        </div>
      </div>
    </form>
  );
}

export function UnitCostCorrectionDialog({ request, onClose }: { request: UnitCostRequest; onClose: () => void }) {
  if (request.mode === "estimate") {
    return (
      <LargeFormModal title={currentEstimate(request.review) === null ? "Add Cost" : "Correct Estimated Cost"} subtitle={request.review.name} size="compact" onClose={onClose}>
        <EstimateForm review={request.review} onSaved={onClose} />
      </LargeFormModal>
    );
  }
  return (
    <LargeFormModal title={request.mode === "add" ? "Add Missing Cost" : "Correct Unit Cost"} subtitle={request.review.name} size="compact" onClose={onClose}>
      <CorrectionForm request={request} onSaved={onClose} />
    </LargeFormModal>
  );
}
