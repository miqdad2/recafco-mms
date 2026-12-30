"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, unstable_isUnrecognizedActionError as isUnrecognizedActionError } from "next/navigation";
import { AlertTriangle, ArrowRight, GitMerge, Loader2, PackageOpen, Ruler, Undo2 } from "lucide-react";

import { applyInventoryCorrectionAction, previewInventoryCorrectionAction, searchCombineCandidatesAction, type CombineCandidate } from "@/app/actions/inventory-corrections";
import { CUSTOM_UNIT_VALUE, GENERAL_INVENTORY_UNIT_OPTIONS } from "@/components/store/general-inventory-units";
import { StatusBadge } from "@/components/ui/status-badge";
import { dispatchActionToast } from "@/lib/action-messages";
import type { CorrectionPageData, CorrectionRecord } from "@/lib/backend/store/inventory-corrections";
import { balanceCorrectionAdvice, CORRECTION_LABEL, reasonProblem, type CorrectionInput, type CorrectionKind, type CorrectionPreview, type MaterialFigures, type UnitBasis } from "@/lib/store/inventory-correction-rules";
import { newSubmissionId } from "@/lib/work-orders/job-card-create-result";

const qty = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 3 });
const kwd = (n: number | null) => (n === null ? "Not recorded" : `${n.toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 6 })} KWD`);
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { timeZone: "Asia/Kuwait", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

const field = "min-h-[44px] w-full rounded-md border border-[#D1D5DB] bg-white px-3 text-sm text-[#111827] focus:outline-none focus:ring-2 focus:ring-[#ED1C24]";
const card = "rounded-md border border-[#E5E7EB] bg-white";
const heading = "text-base font-bold text-[#111827]";

const OPTIONS: Array<{ kind: CorrectionKind; icon: typeof Undo2; text: string }> = [
  { kind: "undo_receipt", icon: Undo2, text: "A delivery was entered twice, or never arrived." },
  { kind: "correct_unit", icon: Ruler, text: "The stock is counted in the wrong unit." },
  { kind: "opening_stock", icon: PackageOpen, text: "The imported quantity or cost is wrong." },
  { kind: "combine", icon: GitMerge, text: "The same item exists as two records." },
];

export function InventoryCorrectionView({ data }: { data: CorrectionPageData }) {
  const { material } = data;
  const [kind, setKind] = useState<CorrectionKind | null>(null);
  const receipts = data.records.filter((r) => r.type === "RECEIVED");
  const openings = data.records.filter((r) => r.type === "OPENING_STOCK");
  const unavailable: Partial<Record<CorrectionKind, string>> = {
    ...(receipts.length === 0 ? { undo_receipt: "No receipt is recorded." } : {}),
    ...(openings.length === 0 ? { opening_stock: "No opening stock above zero is recorded." } : {}),
    ...(data.isCatalogPart ? { correct_unit: "The parts catalogue keeps this unit.", combine: "The parts catalogue keeps this item." } : {}),
  };

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <section aria-label="Current figures" className={`${card} p-4`}>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-6">
          <Figure label="Opening" value={`${qty(material.opening)} ${material.unit}`} />
          <Figure label="Received" value={`${qty(material.received)} ${material.unit}`} />
          <Figure label="Issued" value={`${qty(material.issued)} ${material.unit}`} />
          <Figure label="In stock" value={`${qty(material.balance)} ${material.unit}`} />
          <Figure label="Last unit cost" value={kwd(material.lastUnitCost)} />
          <Figure label="Stock value" value={kwd(material.stockValue)} />
        </dl>
        {data.sameName.length > 0 && (
          <p className="mt-4 border-t border-[#E5E7EB] pt-3 text-sm text-[#4B5563]">
            <strong className="text-[#111827]">Another record has this name: </strong>
            {data.sameName.map((s, i) => (
              <span key={s.key}>
                {i > 0 && ", "}
                <Link className="font-semibold text-[#ED1C24] hover:underline" href={`/store/offline-inventory/correct?material=${encodeURIComponent(s.key)}`}>
                  {qty(s.balance)} {s.unit}{s.itemCode ? `, ${s.itemCode}` : ", no Item Code"}
                </Link>
              </span>
            ))}
            . Check that it is the same item before combining.
          </p>
        )}
      </section>

      <section aria-labelledby="choose-heading">
        <h2 id="choose-heading" className={heading}>What is wrong?</h2>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {OPTIONS.map(({ kind: k, icon: Icon, text }) => (
            <button
              key={k}
              type="button"
              disabled={unavailable[k] !== undefined}
              aria-pressed={kind === k}
              onClick={() => setKind(k)}
              className={`flex min-h-[44px] items-start gap-3 rounded-md border p-4 text-left disabled:cursor-not-allowed disabled:bg-[#F9FAFB] disabled:text-[#6B7280] ${kind === k ? "border-[#ED1C24] bg-red-50" : "border-[#E5E7EB] bg-white enabled:hover:bg-gray-50"}`}
            >
              <Icon className="mt-0.5 h-5 w-5 shrink-0" aria-hidden />
              <span>
                <span className="block text-sm font-bold">{CORRECTION_LABEL[k]}</span>
                <span className="mt-0.5 block text-sm text-[#4B5563]">{unavailable[k] ?? text}</span>
              </span>
            </button>
          ))}
        </div>
      </section>

      <section aria-labelledby="other-heading" className={`${card} p-4 text-sm text-[#4B5563]`}>
        <h2 id="other-heading" className={heading}>Another mistake?</h2>
        <p className="mt-1"><strong className="text-[#111827]">Wrong or missing unit cost:</strong> open the material in Inventory Control, then use Correct Unit Cost or Add Missing Cost.</p>
        <p className="mt-1"><strong className="text-[#111827]">A physical count that differs, or an issue entered by mistake:</strong> MMS cannot correct these yet. Write down the material, quantity and Job Card, and do not enter a false receipt or issue.</p>
      </section>

      {kind && <CorrectionForm key={kind} kind={kind} data={data} receipts={receipts} openings={openings} />}

      <section aria-labelledby="remove-heading" className={`${card} p-4`}>
        <h2 id="remove-heading" className={heading}>Delete or archive</h2>
        <p className="mt-1 text-sm text-[#4B5563]">
          {material.balance !== 0
            ? balanceCorrectionAdvice(material.balance, material.unit)
            : data.records.length > 0
              ? "The stock is zero. Archive this material from Delete Material in its details. Its history and links stay."
              : "Delete Material in its details removes a record that was never used. A record named on a Job Card or request is archived instead."}
        </p>
      </section>

      {data.records.length > 0 && (
        <section aria-labelledby="records-heading">
          <h2 id="records-heading" className={heading}>Stock records</h2>
          <ul className={`mt-3 divide-y divide-[#E5E7EB] ${card}`}>
            {data.records.map((r) => <li key={r.id} className="p-4"><RecordFacts r={r} /></li>)}
          </ul>
        </section>
      )}

      {data.history.length > 0 && (
        <section aria-labelledby="history-heading">
          <h2 id="history-heading" className={heading}>Corrections</h2>
          <ul className={`mt-3 divide-y divide-[#E5E7EB] ${card}`}>
            {data.history.map((h) => (
              <li key={h.id} className="p-4 text-sm text-[#4B5563]">
                <p className="font-bold text-[#111827]">{h.summary}</p>
                <p className="mt-1">{h.by}, {when(h.at)}. Reason: {h.reason}</p>
                {h.originals.length > 0 && (
                  <details className="mt-1">
                    <summary className="flex min-h-[44px] cursor-pointer items-center font-semibold text-[#111827]">Original records</summary>
                    <ul className="space-y-1 break-words">{h.originals.map((o) => <li key={o}>{o}</li>)}</ul>
                  </details>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs font-semibold text-[#6B7280]">{label}</dt>
      <dd className="mt-0.5 text-base font-bold tabular-nums text-[#111827]">{value}</dd>
    </div>
  );
}

function RecordFacts({ r }: { r: CorrectionRecord }) {
  const type = r.type === "RECEIVED" ? "Received" : r.type === "ISSUED" ? "Issued" : r.type === "OPENING_STOCK" ? "Opening stock" : r.type;
  const facts = [r.request, r.jobCard && `Job Card ${r.jobCard}`, r.reference && `Ref. ${r.reference}`, r.receivedFrom, r.enteredThrough, r.remarks].filter(Boolean);
  return (
    <span className="block text-sm text-[#4B5563]">
      <span className="block font-bold text-[#111827]">
        {type} {qty(r.quantity)} {r.unit}, {r.unitCost === null ? "no cost recorded" : `${kwd(r.unitCost)} each, ${kwd(r.totalCost)} in total`}
      </span>
      <span className="mt-0.5 block">Entered {when(r.enteredAt)} by {r.enteredBy}</span>
      {facts.length > 0 && <span className="mt-0.5 block">{facts.join(" · ")}</span>}
      <span className="mt-0.5 block break-all font-mono text-xs">{r.id}</span>
    </span>
  );
}

function CorrectionForm({ kind, data, receipts, openings }: { kind: CorrectionKind; data: CorrectionPageData; receipts: CorrectionRecord[]; openings: CorrectionRecord[] }) {
  const router = useRouter();
  const { material } = data;
  const [movementId, setMovementId] = useState(kind === "opening_stock" && openings.length === 1 ? openings[0].id : "");
  const [unit, setUnit] = useState("");
  const [customUnit, setCustomUnit] = useState("");
  const [basis, setBasis] = useState<UnitBasis | null>(null);
  const [factor, setFactor] = useState("");
  const [quantity, setQuantity] = useState("");
  const [unitCost, setUnitCost] = useState("");
  const [keep, setKeep] = useState<CombineCandidate | null>(null);
  const [sameItem, setSameItem] = useState(false);
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<CorrectionPreview | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submission = useRef("");
  const resultRef = useRef<HTMLHeadingElement>(null);

  const newUnit = kind === "combine" ? keep?.unit ?? "" : unit === CUSTOM_UNIT_VALUE ? customUnit.trim() : unit;
  const unitChanges = newUnit !== "" && newUnit.toLowerCase() !== material.unit.toLowerCase();

  useEffect(() => {
    if (preview) resultRef.current?.focus();
  }, [preview]);

  // Any change to what is corrected needs a new check. The reason does not.
  function change(update: () => void) {
    update();
    setPreview(null);
    setAcknowledged(false);
    setError(null);
  }

  function input(): CorrectionInput {
    const base = { key: material.key, reason: reason.trim() };
    if (kind === "undo_receipt") return { kind, ...base, movementId };
    if (kind === "correct_unit") return { kind, ...base, newUnit, basis, factor };
    if (kind === "opening_stock") return { kind, ...base, movementId, quantity, unitCost };
    return { kind: "combine", ...base, targetKey: keep?.key ?? "", sameItem, basis: unitChanges ? basis : null, factor: unitChanges ? factor : "" };
  }

  function missing(): string | null {
    if (kind === "undo_receipt" && !movementId) return "Choose the mistaken receipt.";
    if (kind === "opening_stock" && !movementId) return "Choose the opening stock record.";
    if (kind === "opening_stock" && !quantity.trim()) return "Enter the correct opening quantity.";
    if (kind === "combine" && !keep) return "Choose the record to keep.";
    if (kind === "correct_unit" && !newUnit) return "Choose the correct stock unit.";
    if (unitChanges && !basis) return `Say what the saved ${material.unit} quantities mean.`;
    if (kind === "combine" && !sameItem) return "Confirm that both records are the same item.";
    return null;
  }

  async function check() {
    const problem = missing();
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      const r = await previewInventoryCorrectionAction(input());
      if (!r.ok) return setError(r.error);
      submission.current = newSubmissionId();
      setAcknowledged(false);
      setPreview(r.data);
    } catch (e) {
      setError(isUnrecognizedActionError(e) ? "MMS was updated. Refresh this page, then try again. Nothing was changed." : "Could not reach the server. Nothing was changed.");
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!preview) return;
    const problem = reasonProblem(reason) ?? (preview.discrepancies.length > 0 && !acknowledged ? "Confirm the differences before saving." : null);
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      const r = await applyInventoryCorrectionAction(input(), { submissionId: submission.current, token: preview.token, acknowledged });
      if (!r.ok) return setError(r.error);
      if (r.data.status === "changed") {
        submission.current = newSubmissionId();
        setPreview(r.data.preview);
        setAcknowledged(false);
        return setError(r.data.message);
      }
      dispatchActionToast({ tone: "success", title: "Inventory corrected", description: r.data.summary });
      if (r.data.key !== material.key) router.replace(`/store/offline-inventory/correct?material=${encodeURIComponent(r.data.key)}`);
      setPreview(null);
      setMovementId("");
      setReason("");
      router.refresh();
    } catch (e) {
      setError(isUnrecognizedActionError(e) ? "MMS was updated. Refresh this page to see whether the correction was saved." : "The connection was lost. Press Save Correction again: it will not be saved twice.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      aria-labelledby="form-heading"
      className={`${card} space-y-5 p-4 sm:p-5`}
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) void (preview ? save() : check());
      }}
    >
      <h2 id="form-heading" className={heading}>{CORRECTION_LABEL[kind]}</h2>

      {kind === "undo_receipt" && (
        <RecordChoice legend="Which receipt is the mistake?" hint="Check the delivery note or invoice. A missing cost does not show which receipt is wrong." records={receipts} value={movementId} onChange={(id) => change(() => setMovementId(id))} />
      )}

      {kind === "opening_stock" && (
        <>
          <RecordChoice legend="Opening stock record" records={openings} value={movementId} onChange={(id) => change(() => setMovementId(id))} />
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="text-sm font-semibold text-[#111827]">Correct quantity ({material.unit})
              <input className={`${field} mt-1`} inputMode="decimal" value={quantity} onChange={(e) => change(() => setQuantity(e.target.value))} />
            </label>
            <label className="text-sm font-semibold text-[#111827]">Correct unit cost (KWD per {material.unit})
              <input className={`${field} mt-1`} inputMode="decimal" value={unitCost} placeholder="Leave empty to keep the cost" onChange={(e) => change(() => setUnitCost(e.target.value))} />
            </label>
          </div>
          <p className="text-sm text-[#4B5563]">This changes the existing record and never adds a second one. If the unit is wrong, use Correct Unit.</p>
        </>
      )}

      {kind === "correct_unit" && (
        <>
          <p className="text-sm text-[#4B5563]">
            This changes the unit of the existing stock and its linked records. If only the supplier&apos;s unit changes from now on, leave the stock unit and edit Unit Setup in the material details.
            {data.purchaseSetup && ` Current purchase setup: ${data.purchaseSetup}.`}
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="text-sm font-semibold text-[#111827]">Correct stock unit (now {material.unit})
              <select className={`${field} mt-1`} value={unit} onChange={(e) => change(() => setUnit(e.target.value))}>
                <option value="">Choose a unit</option>
                {GENERAL_INVENTORY_UNIT_OPTIONS.filter((u) => u.toLowerCase() !== material.unit.toLowerCase()).map((u) => <option key={u}>{u}</option>)}
                <option value={CUSTOM_UNIT_VALUE}>Other unit</option>
              </select>
            </label>
            {unit === CUSTOM_UNIT_VALUE && (
              <label className="text-sm font-semibold text-[#111827]">Unit name
                <input className={`${field} mt-1`} value={customUnit} maxLength={40} onChange={(e) => change(() => setCustomUnit(e.target.value))} />
              </label>
            )}
          </div>
        </>
      )}

      {kind === "combine" && (
        <CombineChoice material={material} keep={keep} onKeep={(c) => change(() => { setKeep(c); setSameItem(false); setBasis(null); })} sameItem={sameItem} onSameItem={(v) => change(() => setSameItem(v))} />
      )}

      {unitChanges && (
        <fieldset>
          <legend className="text-sm font-semibold text-[#111827]">What do the saved {material.unit} quantities mean?</legend>
          <div className="mt-2 space-y-2">
            <Choice name="basis" checked={basis === "same_quantity"} onChange={() => change(() => setBasis("same_quantity"))}>
              <strong className="text-[#111827]">They were already in {newUnit}.</strong> Only the label is wrong. {qty(material.received || material.opening)} {material.unit} becomes {qty(material.received || material.opening)} {newUnit}.
            </Choice>
            <Choice name="basis" checked={basis === "convert"} onChange={() => change(() => setBasis("convert"))}>
              <strong className="text-[#111827]">They are right in {material.unit} and must be converted.</strong> Quantities and unit costs change. Total costs stay.
            </Choice>
          </div>
          {basis === "convert" && (
            <label className="mt-3 block max-w-xs text-sm font-semibold text-[#111827]">1 {material.unit} = how many {newUnit}?
              <input className={`${field} mt-1`} inputMode="decimal" value={factor} onChange={(e) => change(() => setFactor(e.target.value))} />
            </label>
          )}
        </fieldset>
      )}

      {preview && (
        <>
          <PreviewResult preview={preview} headingRef={resultRef} />
          {preview.discrepancies.length > 0 && (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
              <p className="flex items-center gap-2 font-bold"><AlertTriangle className="h-4 w-4 shrink-0" aria-hidden /> Check these differences</p>
              <ul className="mt-2 list-disc space-y-1 pl-5">{preview.discrepancies.map((d) => <li key={d}>{d}</li>)}</ul>
              <label className="mt-2 flex min-h-[44px] items-center gap-2 font-semibold">
                <input type="checkbox" className="h-5 w-5 shrink-0 accent-[#ED1C24]" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
                I checked these differences and they are correct.
              </label>
            </div>
          )}
          <label className="block text-sm font-semibold text-[#111827]">Reason
            <textarea className={`${field} mt-1 py-2`} rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            <span className="mt-1 block font-normal text-[#4B5563]">Saved with your name, the time and the original records.</span>
          </label>
        </>
      )}

      {error && <p role="alert" className="flex items-start gap-2 text-sm font-semibold text-[#B91C1C]"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />{error}</p>}

      <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
        {preview && (
          <button type="button" disabled={busy} onClick={() => change(() => {})} className="min-h-[44px] rounded-md border border-[#D1D5DB] bg-white px-5 text-sm font-bold text-[#111827] hover:bg-gray-50 disabled:opacity-50">
            Change
          </button>
        )}
        <button type="submit" disabled={busy} className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-md bg-[#ED1C24] px-5 text-sm font-bold text-white hover:bg-[#c8181e] disabled:opacity-50">
          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {preview ? "Save Correction" : "Check Result"}
        </button>
      </div>
    </form>
  );
}

function Choice({ name, checked, onChange, children }: { name: string; checked: boolean; onChange: () => void; children: React.ReactNode }) {
  return (
    <label className={`flex min-h-[44px] cursor-pointer items-start gap-3 rounded-md border p-3 text-sm text-[#4B5563] ${checked ? "border-[#ED1C24] bg-red-50" : "border-[#E5E7EB] hover:bg-gray-50"}`}>
      <input type="radio" name={name} checked={checked} onChange={onChange} className="mt-0.5 h-5 w-5 shrink-0 accent-[#ED1C24]" />
      <span className="min-w-0">{children}</span>
    </label>
  );
}

function RecordChoice({ legend, hint, records, value, onChange }: { legend: string; hint?: string; records: CorrectionRecord[]; value: string; onChange: (id: string) => void }) {
  return (
    <fieldset>
      <legend className="text-sm font-semibold text-[#111827]">{legend}</legend>
      {hint && <p className="mt-1 text-sm text-[#4B5563]">{hint}</p>}
      <div className="mt-2 space-y-2">
        {records.map((r) => <Choice key={r.id} name="record" checked={value === r.id} onChange={() => onChange(r.id)}><RecordFacts r={r} /></Choice>)}
      </div>
    </fieldset>
  );
}

function CombineChoice({ material, keep, onKeep, sameItem, onSameItem }: { material: MaterialFigures; keep: CombineCandidate | null; onKeep: (c: CombineCandidate | null) => void; sameItem: boolean; onSameItem: (v: boolean) => void }) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<CombineCandidate[]>([]);
  useEffect(() => {
    if (query.trim().length < 2) return;
    let alive = true;
    const t = setTimeout(() => {
      searchCombineCandidatesAction(query).then((r) => { if (alive) setFound(r.filter((c) => c.key !== material.key)); }).catch(() => { if (alive) setFound([]); });
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [query, material.key]);
  const results = query.trim().length < 2 ? [] : found;
  const label = (c: CombineCandidate) => `${c.name}: ${qty(c.balance)} ${c.unit}, ${c.itemCode ?? "no Item Code"}`;
  return (
    <>
      <p className="text-sm text-[#4B5563]">
        This record ({material.unit}, {material.itemCode ?? "no Item Code"}) moves into the record you keep. Keep the one with the correct Item Code.
      </p>
      {keep ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#E5E7EB] p-3 text-sm">
          <span><strong className="text-[#111827]">Keep:</strong> {label(keep)}</span>
          <button type="button" onClick={() => onKeep(null)} className="min-h-[44px] px-3 text-sm font-bold text-[#ED1C24] hover:underline">Choose another</button>
        </div>
      ) : (
        <div>
          <label className="text-sm font-semibold text-[#111827]">Record to keep
            <input className={`${field} mt-1`} value={query} placeholder="Search by name or Item Code" onChange={(e) => setQuery(e.target.value)} />
          </label>
          {results.length > 0 && (
            <ul className="mt-2 divide-y divide-[#E5E7EB] rounded-md border border-[#E5E7EB]">
              {results.map((c) => <li key={c.key}><button type="button" onClick={() => onKeep(c)} className="min-h-[44px] w-full px-3 py-2 text-left text-sm text-[#111827] hover:bg-gray-50">{label(c)}</button></li>)}
            </ul>
          )}
        </div>
      )}
      {keep && (
        <label className="flex min-h-[44px] items-center gap-2 text-sm font-semibold text-[#111827]">
          <input type="checkbox" className="h-5 w-5 shrink-0 accent-[#ED1C24]" checked={sameItem} onChange={(e) => onSameItem(e.target.checked)} />
          I checked that both records are the same physical item.
        </label>
      )}
    </>
  );
}

type Row = { label: string; before: string; after: string };

function PreviewResult({ preview, headingRef }: { preview: CorrectionPreview; headingRef: React.RefObject<HTMLHeadingElement | null> }) {
  const { before, after } = preview;
  // The record as it was, against where its figures are afterwards.
  const groups: Array<{ title: string; badge?: string; rows: Row[] }> = [];
  const figures = (m: MaterialFigures | undefined, f: (m: MaterialFigures) => string) => (m ? f(m) : "No longer a separate record");
  const materialRows = (b: MaterialFigures | undefined, a: MaterialFigures | undefined): Row[] => [
    { label: "Opening", before: figures(b, (m) => `${qty(m.opening)} ${m.unit}`), after: figures(a, (m) => `${qty(m.opening)} ${m.unit}`) },
    { label: "Received", before: figures(b, (m) => `${qty(m.received)} ${m.unit}`), after: figures(a, (m) => `${qty(m.received)} ${m.unit}`) },
    { label: "Issued", before: figures(b, (m) => `${qty(m.issued)} ${m.unit}`), after: figures(a, (m) => `${qty(m.issued)} ${m.unit}`) },
    { label: "In stock", before: figures(b, (m) => `${qty(m.balance)} ${m.unit}`), after: figures(a, (m) => `${qty(m.balance)} ${m.unit}`) },
    { label: "Last unit cost", before: figures(b, (m) => kwd(m.lastUnitCost)), after: figures(a, (m) => kwd(m.lastUnitCost)) },
    { label: "Stock value", before: figures(b, (m) => kwd(m.stockValue)), after: figures(a, (m) => kwd(m.stockValue)) },
    { label: "Received value", before: figures(b, (m) => kwd(m.receivedValue)), after: figures(a, (m) => kwd(m.receivedValue)) },
  ];
  if (preview.kind === "combine") {
    const kept = after.materials[0];
    for (const b of before.materials) {
      const a = b.key === kept.key ? kept : undefined;
      groups.push({ title: `${b.name} (${b.unit}${b.itemCode ? `, ${b.itemCode}` : ""})`, badge: a ? "Kept" : "Combined", rows: a ? materialRows(b, a) : [{ label: "In stock", before: `${qty(b.balance)} ${b.unit}`, after: "Moved to the kept record" }] });
    }
  } else groups.push({ title: "Inventory", rows: materialRows(before.materials[0], after.materials[0]) });

  for (const a of after.jobCards) {
    const b = before.jobCards.find((j) => j.id === a.id)!;
    const cost = (j: typeof a) => (j.missingPrice ? `${kwd(j.materialCost)}, price missing` : kwd(j.materialCost));
    groups.push({
      title: `Job Card ${a.number}`,
      badge: a.status,
      rows: [
        ...a.lines.map((l) => {
          const p = b.lines.find((x) => x.id === l.id)!;
          return { label: "Issued of required", before: `${qty(p.issued)} of ${qty(p.required)} ${p.unit}`, after: `${qty(l.issued)} of ${qty(l.required)} ${l.unit}` };
        }),
        { label: "Inventory material cost", before: cost(b), after: cost(a) },
      ],
    });
  }
  for (const a of after.requests) {
    const b = before.requests.find((r) => r.id === a.id)!;
    groups.push({
      title: `Request ${a.number}`,
      badge: a.status === b.status ? a.status : `${b.status} to ${a.status}`,
      rows: [
        ...a.lines.map((l) => {
          const p = b.lines.find((x) => x.id === l.id)!;
          return { label: "Received of requested", before: `${qty(p.received)} of ${qty(p.requested)} ${p.unit ?? ""}`, after: `${qty(l.received)} of ${qty(l.requested)} ${l.unit ?? ""}` };
        }),
        ...(a.receivedInStock !== null ? [{ label: "Receipts in Inventory", before: qty(b.receivedInStock ?? 0), after: qty(a.receivedInStock) }] : []),
      ],
    });
  }
  groups.push({ title: "Reports", rows: [{ label: "Received value this month", before: kwd(preview.receivedThisMonth.before), after: kwd(preview.receivedThisMonth.after) }] });

  return (
    <section aria-labelledby="result-heading" className="border-t border-[#E5E7EB] pt-5">
      <h3 id="result-heading" ref={headingRef} tabIndex={-1} className={`${heading} focus:outline-none`}>Before and after</h3>
      <p className="mt-1 text-sm text-[#4B5563]">Nothing is saved yet. The history will say: {preview.summary}.</p>
      <div className="mt-3 divide-y divide-[#E5E7EB] rounded-md border border-[#E5E7EB]">
        {groups.map((g) => (
          <div key={g.title} className="p-3 sm:p-4">
            <p className="flex flex-wrap items-center gap-2 text-sm font-bold text-[#111827]">{g.title}{g.badge && <StatusBadge label={g.badge} />}</p>
            <dl className="mt-2 space-y-1.5 text-sm">
              {g.rows.map((r, i) => (
                <div key={i} className="grid gap-x-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                  <dt className="text-[#4B5563]">{r.label}</dt>
                  <dd className="tabular-nums text-[#111827]">
                    {r.before === r.after ? <span>{r.after}<span className="text-[#6B7280]"> (no change)</span></span> : (
                      <span className="inline-flex flex-wrap items-center gap-1.5">{r.before}<ArrowRight className="h-4 w-4 shrink-0 text-[#6B7280]" role="img" aria-label="becomes" /><strong>{r.after}</strong></span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
      {preview.notes.length > 0 && <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-[#4B5563]">{preview.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
    </section>
  );
}
