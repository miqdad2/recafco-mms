"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, ChevronDown, ChevronUp, Loader2, Save } from "lucide-react";

import type { ClosureReviewDetail, ClosureReviewIssue } from "@/app/actions/closure-requests";
import { saveJobCardMaterialPricesAction } from "@/app/actions/closure-requests";
import { StatusBadge } from "@/components/ui/status-badge";
import { timeDismissButton, timeIcon } from "@/components/work-orders/work-time-action-styles";
import {
  isPriceReplacement,
  MAX_PRICE_REASON_LENGTH,
  MISSING_MATERIAL_PRICE_WARNING,
  parseMaterialUnitCost,
  type MaterialPriceEdit,
} from "@/lib/work-orders/material-cost-rules";

// Closure Review materials — one bordered table for every material of the Job
// Card (Inventory materials, manual materials, outside services), cost viewers
// only (the parent keeps the quantity-only list for everyone else).
//
// Unit Cost starts with the price in use (material-cost-rules.ts order: price
// saved on the issue / confirmed, else the Job Card price Data Entry typed,
// else the inventory price). A Manager (detail.canEditMaterialCosts) may change
// it in the table; Total Cost, Total Material Cost and the parent's Final Job
// Card Cost follow at once (onChange). Approve Closure sends the changes and
// saves every shown price in the closing transaction — nothing has to be
// typed again. "Save Prices" is optional. A line issued at different prices
// shows "Different prices" and a Details row with one Unit Cost per issue; the
// prices are never merged or averaged into one saved value.
//
// A price saved automatically at issue whose receipt cost was corrected later
// (Inventory Control > Correct Unit Cost) is pointed out with both amounts. The
// saved price stays unless the Manager chooses the corrected one. Prices typed
// by a person are never pointed out.

export type MaterialPriceDraft = {
  edits: MaterialPriceEdit[];
  reason: string | null;
  invalid: boolean;
  needsReason: boolean;
  materialTotal: number;
  missing: boolean;
};

const fmt = (v: number) => v.toFixed(3);
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const CORRECTED_REASON = "Unit cost corrected in Inventory Control";
const OUTSIDE_SERVICE_UNITS = new Set(["JOB", "SERVICE"]);

// One editable price: a whole line (all its issues share one price), one
// issue of a line with different prices, or a manual line.
type Field = {
  key: string;
  shown: number | null; // the price in use now
  saved: number | null; // the price saved on the record (reason rule)
  edits: (unitCost: number) => MaterialPriceEdit[];
};

function samePrice(a: number | null, b: number | null) {
  return a === null ? b === null : b !== null && !isPriceReplacement(a, b);
}

function statusTone(status: string): "green" | "amber" | "red" | "gray" {
  if (status === "Fully Issued") return "green";
  if (status === "Partially Issued") return "amber";
  if (status === "Not Issued") return "red";
  return "gray";
}

function PriceInput({
  id,
  value,
  onChange,
  disabled,
  invalid,
  label,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
  invalid: boolean;
  label: string;
}) {
  const empty = value.trim() === "";
  return (
    <input
      id={id}
      aria-label={label}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      placeholder="Price Not Entered"
      aria-invalid={invalid || undefined}
      className={`focus-ring h-10 w-full min-w-0 rounded-md border px-2 text-right text-sm tabular-nums placeholder:text-xs placeholder:text-amber-700 ${
        invalid ? "border-red-400 bg-red-50" : empty ? "border-amber-300 bg-amber-50/60" : "border-[#D1D5DB] bg-white"
      } disabled:bg-gray-50`}
    />
  );
}

export function ClosureMaterialCosts({
  detail,
  notice,
  onSaved,
  onChange,
}: {
  detail: ClosureReviewDetail;
  // Result of the last save, kept by the parent (this component is mounted
  // again on every reload, starting from the saved prices).
  notice: { tone: "ok" | "error"; text: string } | null;
  onSaved: (notice: { tone: "ok" | "error"; text: string }) => void;
  onChange: (draft: MaterialPriceDraft) => void;
}) {
  const editable = detail.canEditMaterialCosts;

  // Lines whose issues were made at different prices (shown issue by issue).
  const mixed = useMemo(() => {
    const set = new Set<string>();
    for (const m of detail.materials) {
      const prices = m.issues.map((i) => i.unitCost);
      const corrected = m.issues[0]?.correctedUnitCost ?? null;
      if (prices.some((p) => !samePrice(p, prices[0])) || m.issues.some((i) => !samePrice(i.correctedUnitCost, corrected))) set.add(m.id);
    }
    return set;
  }, [detail]);

  const fields = useMemo(() => {
    const list: Field[] = [];
    for (const m of detail.materials) {
      if (m.issues.length === 0) continue; // nothing issued: no cost to set
      if (mixed.has(m.id)) {
        for (const issue of m.issues) {
          list.push({
            key: `issue:${issue.movementId}`,
            shown: issue.unitCost,
            saved: issue.storedUnitCost,
            edits: (unitCost) => [{ kind: "issue", movementId: issue.movementId, unitCost }],
          });
        }
      } else {
        list.push({
          key: `line:${m.id}`,
          shown: m.issues[0].unitCost,
          saved: m.issues.find((i) => i.storedUnitCost !== null)?.storedUnitCost ?? null,
          edits: (unitCost) => m.issues.map((issue) => ({ kind: "issue" as const, movementId: issue.movementId, unitCost })),
        });
      }
    }
    for (const m of detail.manualMaterials) {
      list.push({
        key: `manual:${m.id}`,
        shown: m.unitCost,
        saved: m.confirmedUnitCost,
        edits: (unitCost) => [{ kind: "manual", requiredPartId: m.id, unitCost }],
      });
    }
    return list;
  }, [detail, mixed]);

  const [values, setValues] = useState<Record<string, string>>(() => {
    const v: Record<string, string> = {};
    for (const f of fields) v[f.key] = f.shown !== null ? fmt(f.shown) : "";
    return v;
  });
  // A line with an issue to check opens by itself.
  const [openDetails, setOpenDetails] = useState<Set<string>>(() => new Set(detail.materials.filter((m) => m.issues.some((i) => i.correctedUnitCost !== null)).map((m) => m.id)));
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The price a field stands for now: typed, else (blank) unknown.
  const priceOf = (key: string): { value: number | null; invalid: boolean } => {
    const parsed = parseMaterialUnitCost(values[key] ?? "");
    return parsed.ok ? { value: parsed.value, invalid: false } : { value: null, invalid: true };
  };

  // Totals and changes, from what is on screen.
  const computed = useMemo(() => {
    const parse = (key: string) => {
      const p = parseMaterialUnitCost(values[key] ?? "");
      return p.ok ? p.value : null;
    };
    const lineTotal = new Map<string, number | null>();
    let materialTotal = 0;
    let missing = false;
    for (const m of detail.materials) {
      if (m.issues.length === 0) {
        lineTotal.set(m.id, m.unitCost !== null ? 0 : null);
        continue;
      }
      let sum = 0;
      let lineMissing = false;
      for (const issue of m.issues) {
        const price = parse(mixed.has(m.id) ? `issue:${issue.movementId}` : `line:${m.id}`);
        if (price === null) lineMissing = true;
        else sum += issue.quantity * price;
      }
      const total = lineMissing && sum === 0 ? null : round3(sum);
      lineTotal.set(m.id, total);
      if (total !== null) materialTotal += total;
      if (lineMissing) missing = true;
    }
    for (const m of detail.manualMaterials) {
      const price = parse(`manual:${m.id}`);
      const total = price !== null ? round3(m.quantity * price) : null;
      lineTotal.set(m.id, total);
      if (total !== null) materialTotal += total;
      else missing = true;
    }
    const edits: MaterialPriceEdit[] = [];
    let invalid = false;
    let needsReason = false;
    for (const f of fields) {
      const raw = values[f.key] ?? "";
      if (raw.trim() === "") continue; // blank = unknown; a price is never cleared here
      const p = parseMaterialUnitCost(raw);
      if (!p.ok || p.value === null) {
        invalid = true;
        continue;
      }
      if (samePrice(f.shown, p.value)) continue; // unchanged: approval saves it as shown
      edits.push(...f.edits(p.value));
      if (f.saved !== null && isPriceReplacement(f.saved, p.value)) needsReason = true;
    }
    return { lineTotal, materialTotal: round3(materialTotal), missing, edits, invalid, needsReason };
  }, [values, detail, fields, mixed]);

  useEffect(() => {
    onChange({
      edits: computed.edits,
      reason: reason.trim() || null,
      invalid: computed.invalid,
      needsReason: computed.needsReason,
      materialTotal: computed.materialTotal,
      missing: computed.missing,
    });
  }, [computed, reason, onChange]);

  async function save() {
    setError(null);
    if (computed.invalid) {
      setError("Check the highlighted unit costs: use numbers like 2.500 (up to 3 decimals).");
      return;
    }
    if (computed.needsReason && reason.trim().length < 3) {
      setError("Please write why a saved price is being changed.");
      return;
    }
    setSaving(true);
    try {
      const result = await saveJobCardMaterialPricesAction(detail.id, computed.edits, reason.trim() || null, detail.timeFingerprint);
      if (!result.ok) {
        if (result.conflict) onSaved({ tone: "error", text: result.error });
        else setError(result.error);
        return;
      }
      onSaved({ tone: "ok", text: result.changed > 0 ? "Prices saved." : "No price was changed." });
    } finally {
      setSaving(false);
    }
  }

  // Both amounts, and the Manager's choice. Keeping the saved price is the default.
  const correctedNote = (key: string, issue: ClosureReviewIssue, unit: string) => {
    const { correctedUnitCost: corrected, unitCost: kept } = issue;
    if (corrected === null || kept === null) return null;
    const value = priceOf(key).value;
    const choose = (price: number, because: string) => {
      setValues((cur) => ({ ...cur, [key]: fmt(price) }));
      setReason((cur) => (cur.trim() === "" || cur === CORRECTED_REASON ? because : cur));
    };
    const choice = (on: boolean) =>
      `focus-ring inline-flex min-h-11 items-center rounded-md border px-3 text-sm font-bold disabled:opacity-60 ${on ? "border-[#111827] bg-[#111827] text-white" : "border-[#D1D5DB] bg-white text-[#111827] hover:bg-gray-50"}`;
    return (
      <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2" data-corrected-price>
        <p className="flex items-start gap-1.5 text-sm font-semibold text-amber-900">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            The unit cost was corrected after this material was issued. Saved on this job: {fmt(kept)}. Corrected: {fmt(corrected)} KWD per {unit}.
          </span>
        </p>
        {editable ? (
          <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Choose the price for this job">
            <button type="button" disabled={saving} aria-pressed={samePrice(value, kept)} onClick={() => choose(kept, "")} className={choice(samePrice(value, kept))}>
              Keep {fmt(kept)}
            </button>
            <button type="button" disabled={saving} aria-pressed={samePrice(value, corrected)} onClick={() => choose(corrected, CORRECTED_REASON)} className={choice(samePrice(value, corrected))}>
              Use {fmt(corrected)}
            </button>
          </div>
        ) : null}
      </div>
    );
  };

  const th = "border border-[#D1D5DB] bg-[#F3F4F6] px-2.5 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-[#4B5563]";
  const td = "border border-[#D1D5DB] px-2.5 py-2 align-top text-sm";
  const num = `${td} text-right tabular-nums`;
  const totalCell = (v: number | null | undefined) =>
    v === null || v === undefined ? <span className="text-amber-700">Price Not Entered</span> : <span className="font-semibold text-[#111827]">{fmt(v)}</span>;
  const priceCell = (key: string, label: string) =>
    editable ? (
      <PriceInput
        id={`cost-${key}`}
        label={label}
        value={values[key] ?? ""}
        onChange={(v) => setValues((cur) => ({ ...cur, [key]: v }))}
        disabled={saving}
        invalid={priceOf(key).invalid}
      />
    ) : (
      totalCell(priceOf(key).value)
    );

  return (
    <div className="mt-1.5">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] table-fixed border-collapse">
          <colgroup>
            <col className="w-[30%]" />
            <col className="w-[9%]" />
            <col className="w-[9%]" />
            <col className="w-[10%]" />
            <col className="w-[7%]" />
            <col className="w-[12%]" />
            <col className="w-[11%]" />
            <col className="w-[12%]" />
          </colgroup>
          <thead>
            <tr>
              <th className={th}>Material</th>
              <th className={`${th} text-right`}>Required</th>
              <th className={`${th} text-right`}>Issued</th>
              <th className={`${th} text-right`}>Remaining</th>
              <th className={th}>Unit</th>
              <th className={`${th} text-right`}>Unit Cost</th>
              <th className={`${th} text-right`}>Total Cost</th>
              <th className={th}>Status</th>
            </tr>
          </thead>
          <tbody>
            {detail.materials.map((m) => {
              const isMixed = mixed.has(m.id);
              const open = openDetails.has(m.id);
              return (
                <Fragment key={m.id}>
                  <tr className="bg-white">
                    <td className={`${td} font-semibold text-[#111827] [overflow-wrap:anywhere]`}>{m.description}</td>
                    <td className={num}>{m.requiredQty}</td>
                    <td className={num}>{m.issuedQty}</td>
                    <td className={num}>{m.remainingQty}</td>
                    <td className={td}>{m.unit}</td>
                    <td className={num}>
                      {m.issues.length === 0 ? (
                        <span className="text-[#6B7280]">{m.unitCost !== null ? fmt(m.unitCost) : "—"}</span>
                      ) : isMixed ? (
                        <button
                          type="button"
                          onClick={() =>
                            setOpenDetails((cur) => {
                              const next = new Set(cur);
                              if (next.has(m.id)) next.delete(m.id);
                              else next.add(m.id);
                              return next;
                            })
                          }
                          aria-expanded={open}
                          className="focus-ring inline-flex min-h-10 items-center gap-1 rounded-md text-xs font-semibold text-[#ED1C24] hover:underline"
                        >
                          {m.issues.every((i) => samePrice(i.unitCost, m.issues[0].unitCost)) ? "Price per issue" : "Different prices"}
                          {open ? <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
                        </button>
                      ) : (
                        priceCell(`line:${m.id}`, `Unit cost for ${m.description}`)
                      )}
                    </td>
                    <td className={num}>
                      {m.issues.length === 0 && computed.lineTotal.get(m.id) === null ? <span className="text-[#6B7280]">—</span> : totalCell(computed.lineTotal.get(m.id))}
                    </td>
                    <td className={td}>
                      <StatusBadge label={m.status} tone={statusTone(m.status)} />
                    </td>
                  </tr>
                  {!isMixed && m.issues[0] && m.issues[0].correctedUnitCost !== null ? (
                    <tr>
                      <td colSpan={8} className="border border-[#D1D5DB] bg-white px-2.5 py-2">{correctedNote(`line:${m.id}`, m.issues[0], m.unit)}</td>
                    </tr>
                  ) : null}
                  {isMixed && open ? (
                    <tr>
                      <td colSpan={8} className="border border-[#D1D5DB] bg-[#F9FAFB] px-2.5 py-2">
                        <p className="mb-1.5 text-xs text-[#4B5563]">This material was issued {m.issues.length} times. Each issue keeps its own price.</p>
                        <ul className="space-y-1.5">
                          {m.issues.map((issue, idx) => {
                            const key = `issue:${issue.movementId}`;
                            const p = priceOf(key).value;
                            return (
                              <li key={issue.movementId} className="grid grid-cols-[1fr_9rem_7rem] items-center gap-2 text-sm">
                                <span className="text-[#4B5563]">
                                  Issue {idx + 1} · {issue.issuedOn} · <strong className="text-[#111827]">{issue.quantity} {m.unit}</strong>
                                </span>
                                <span>{priceCell(key, `Unit cost for ${m.description}, issue ${idx + 1}`)}</span>
                                <span className="text-right tabular-nums">{totalCell(p !== null ? round3(issue.quantity * p) : null)}</span>
                                {issue.correctedUnitCost !== null ? <div className="col-span-3">{correctedNote(key, issue, m.unit)}</div> : null}
                              </li>
                            );
                          })}
                        </ul>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
            {detail.manualMaterials.map((m) => (
              <tr key={m.id} className="bg-white">
                <td className={`${td} [overflow-wrap:anywhere]`}>
                  <span className="font-semibold text-[#111827]">{m.description}</span>
                  <span className="block text-xs text-[#6B7280]">{OUTSIDE_SERVICE_UNITS.has(m.unit.toUpperCase()) ? "Outside service" : "Manual entry"}</span>
                </td>
                <td className={num}>{m.quantity}</td>
                <td className={`${td} text-right text-[#6B7280]`}>—</td>
                <td className={`${td} text-right text-[#6B7280]`}>—</td>
                <td className={td}>{m.unit}</td>
                <td className={num}>{priceCell(`manual:${m.id}`, `Unit cost for ${m.description}`)}</td>
                <td className={num}>{totalCell(computed.lineTotal.get(m.id))}</td>
                <td className={td}>
                  <StatusBadge label={OUTSIDE_SERVICE_UNITS.has(m.unit.toUpperCase()) ? "Outside Service" : "Manual Entry"} tone="gray" />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="bg-[#F3F4F6] font-bold">
              <td colSpan={6} className="border border-[#D1D5DB] px-2.5 py-2 text-right text-sm text-[#111827]">
                Total Material Cost
              </td>
              <td className="border border-[#D1D5DB] px-2.5 py-2 text-right text-sm tabular-nums text-[#111827]">{fmt(computed.materialTotal)} KWD</td>
              <td className="border border-[#D1D5DB]" />
            </tr>
          </tfoot>
        </table>
      </div>

      {computed.missing ? (
        <p className="mt-1.5 flex items-start gap-1.5 text-xs font-semibold text-amber-800">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {MISSING_MATERIAL_PRICE_WARNING}
        </p>
      ) : null}

      {editable && (computed.needsReason || computed.edits.length > 0 || notice?.tone === "ok") ? (
        <div className="mt-2 space-y-2">
          {computed.needsReason ? (
            <label className="block">
              <span className="text-xs font-bold text-[#4B5563]">
                Why is a saved price being changed? <span className="text-[#ED1C24]">*</span>
              </span>
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                maxLength={MAX_PRICE_REASON_LENGTH}
                disabled={saving}
                placeholder="Example: supplier invoice price is 2.750 KWD"
                className="mt-1 w-full resize-none rounded-md border border-[#E5E7EB] px-2.5 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-[#16A34A] disabled:bg-gray-50"
              />
            </label>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            {computed.edits.length > 0 ? (
              <>
                <button type="button" onClick={save} disabled={saving || computed.invalid} className={timeDismissButton}>
                  {saving ? <Loader2 className={`${timeIcon} animate-spin motion-reduce:animate-none`} aria-hidden="true" /> : <Save className={timeIcon} aria-hidden="true" />}
                  {saving ? "Saving…" : "Save Prices"}
                </button>
                <span className="text-xs text-[#6B7280]">Optional — Approve Closure also saves the prices shown.</span>
              </>
            ) : notice?.tone === "ok" ? (
              <span role="status" className="flex items-center gap-1 text-xs font-semibold text-green-700">
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                {notice.text}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
      {(error ?? (notice?.tone === "error" ? notice.text : null)) ? (
        <p role="alert" className="mt-2 flex items-start gap-1.5 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {error ?? notice?.text}
        </p>
      ) : null}
    </div>
  );
}
