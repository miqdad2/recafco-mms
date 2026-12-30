"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { Lock, Plus, Search, X } from "lucide-react";

import { getJobCardPriceInfoAction, getMaterialPriceFlagsAction, browseInventoryForJobCardAction, type JobCardPriceInfo } from "@/app/actions/offline-inventory";
import { InventoryPickerModal } from "@/components/store/inventory-picker-modal";
import type { OfflineInventorySearchMatch } from "@/lib/store/offline-inventory-data";
import { stockNeedText } from "@/lib/work-orders/stock-need";
import { shortRequestNumber } from "@/lib/parts-requests/request-correction";
import { displayPartsRequestStatus } from "@/lib/display/parts-request-labels-display";
import { NO_DEFAULT_CHOICE, UseAsDefaultPrice, type DefaultChoice } from "@/components/work-orders/use-as-default-price";
import type { MaterialPriceFlags } from "@/lib/permissions/material-prices";
import { priceInputText as priceText, samePrice, type DefaultPriceConflict } from "@/lib/store/default-price";
import { knownCostLabel, type KnownUnitCost } from "@/lib/store/known-cost";
import { formatUnitCost } from "@/lib/store/unit-cost-correction";
import { MAX_INVENTORY_EDIT_ROWS } from "@/lib/work-orders/job-card-edit-materials";
import { MANUAL_DESCRIPTION_MAX, MANUAL_NOTES_MAX, MANUAL_REQUIREMENT_UNITS } from "@/lib/work-orders/manual-requirements";
import { materialLineTotal, parseMaterialUnitCost } from "@/lib/work-orders/material-cost-rules";

// Edit Job Card — Materials tab. One list for Inventory materials, manual
// materials and outside services, posted with Save Changes:
//   * inv_req_*    → lib/backend/work-orders/job-card-material-edits.ts
//   * manual_req_* → parseManualRequirementEdits (lib/work-orders/job-card-form.ts)
// Rules shown here are checked again on the server
// (lib/work-orders/job-card-edit-materials.ts). Nothing here moves stock.

export type EditInventoryLine = {
  id: string;
  description: string;
  partNumber: string | null;
  quantity: number;
  unit: string;
  available: number;
  issued: number;
  notes: string;
  /** Job Card price; undefined when the viewer may not see / enter prices. */
  price?: number | null;
  /** Inventory identity (older lines have none) and its current Default Job Card Price. */
  materialKey: string | null;
  defaultPrice: number | null;
  /** The material's inventory cost or estimate; used while the line has no price of its own. */
  knownCost: KnownUnitCost | null;
  /** A price saved on purpose on an issue (cost viewers only): it is kept and wins over the Job Card price. */
  actualIssuePrice?: number | null;
};

export type EditManualLine = {
  id: string;
  description: string;
  quantity: string;
  unit: string;
  notes: string;
  price?: number | null;
  /** The Manager's confirmed cost (cost viewers only): it wins over the Job Card price. */
  confirmedPrice?: number | null;
};

type InvRow = { kind: "inventory"; uid: string; id: string | null; key: string | null; description: string; partNumber: string | null; quantity: string; unit: string; available: number | null; issued: number; notes: string; price: string; actualIssuePrice: number | null; materialKey: string | null; knownCost: KnownUnitCost | null; defaultChoice: DefaultChoice };
type ManRow = { kind: "manual"; uid: string; id: string | null; description: string; quantity: string; unit: string; notes: string; price: string; confirmedPrice: number | null };
type Row = InvRow | ManRow;

type SearchMatch = OfflineInventorySearchMatch;

const MAX_MANUAL_ROWS = 8; // MAX_MANUAL_EDIT_ROWS in lib/work-orders/job-card-form.ts
const fmtQty = (n: number) => String(Math.round(n * 1000) / 1000);
const kwd = (n: number) => `${n.toFixed(3)} KWD`;
const ctrl = "focus-ring min-h-11 w-full rounded-md border border-[#D1D5DB] bg-white px-3 py-2 text-base text-[#111827] disabled:bg-[#F3F4F6] disabled:text-[#6B7280] sm:text-sm";
const cellLabel = "mb-1 block text-xs font-semibold text-[#4B5563] lg:sr-only";

export function JobCardMaterialsEditor({
  inventoryLines,
  manualLines,
  initialPriceFlags,
  saveProblem,
  openRequest,
  detailHref,
  canRequestMaterials,
  onDirty,
}: {
  inventoryLines: EditInventoryLine[];
  manualLines: EditManualLine[];
  initialPriceFlags: MaterialPriceFlags;
  /** The last refused save (a new object each time). */
  saveProblem: { pricePermissionChanged?: true; defaultPriceConflicts?: DefaultPriceConflict[] } | null;
  /** returned: the Manager sent it back, so the list is open again. help: the exact next step while it is locked. */
  openRequest: { number: string | null; status: string; href: string; returned: boolean; help: string } | null;
  detailHref: string;
  canRequestMaterials: boolean;
  onDirty: () => void;
}) {
  const uidRef = useRef(0);
  const nextUid = () => `new-${++uidRef.current}`;
  const [rows, setRows] = useState<Row[]>(() => [
    ...inventoryLines.map<InvRow>((l) => ({
      kind: "inventory", uid: l.id, id: l.id, key: null, description: l.description, partNumber: l.partNumber,
      quantity: fmtQty(l.quantity), unit: l.unit, available: l.available, issued: l.issued, notes: l.notes,
      price: priceText(l.price), actualIssuePrice: l.actualIssuePrice ?? null,
      materialKey: l.materialKey, knownCost: l.knownCost, defaultChoice: { ...NO_DEFAULT_CHOICE, seen: l.defaultPrice },
    })),
    ...manualLines.map<ManRow>((l) => ({
      kind: "manual", uid: l.id, id: l.id, description: l.description, quantity: l.quantity, unit: l.unit, notes: l.notes,
      price: priceText(l.price), confirmedPrice: l.confirmedPrice ?? null,
    })),
  ]);
  const listLocked = openRequest !== null && !openRequest.returned;
  const [picking, setPicking] = useState(false);
  const [pickNote, setPickNote] = useState<string | null>(null);
  const closePicker = useCallback(() => setPicking(false), []);
  const [flags, setFlags] = useState(initialPriceFlags);
  const showPrices = flags.canView;
  const canEditPrices = flags.canEditJobCard;

  // A save refused because another user changed a default: ask on that line.
  const [seenProblem, setSeenProblem] = useState(saveProblem);
  if (seenProblem !== saveProblem) {
    setSeenProblem(saveProblem);
    const conflicts = new Map((saveProblem?.defaultPriceConflicts ?? []).map((c) => [c.key, c.latest]));
    if (conflicts.size > 0) {
      setRows((prev) =>
        prev.map((r) =>
          r.kind === "inventory" && r.materialKey && r.defaultChoice.use && conflicts.has(r.materialKey)
            ? { ...r, defaultChoice: { seen: conflicts.get(r.materialKey) ?? null, use: false, conflict: true } }
            : r
        )
      );
    }
  }

  const rowsRef = useRef(rows);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  // A save refused because a price right was switched off: read the rights
  // again and, where the user may not type a price, put back the saved one (none
  // on a new line). Every other entry stays as typed.
  const savedPriceById = useRef(new Map([...inventoryLines, ...manualLines].map((l) => [l.id, priceText(l.price)])));
  useEffect(() => {
    if (!saveProblem?.pricePermissionChanged) return;
    let alive = true;
    const keys = rowsRef.current.flatMap((r) => (r.kind === "inventory" && r.materialKey ? [r.materialKey] : []));
    Promise.all([getMaterialPriceFlagsAction(), keys.length ? getJobCardPriceInfoAction(keys) : Promise.resolve({} as Record<string, JobCardPriceInfo>)])
      .then(([next, info]) => {
        if (!alive) return;
        setFlags(next);
        setRows((prev) =>
          prev.map((r) => {
            const savedPrice = r.id ? savedPriceById.current.get(r.id) ?? "" : "";
            if (r.kind === "manual") return next.canEditJobCard ? r : { ...r, price: savedPrice };
            const knownCost = r.materialKey ? info[r.materialKey]?.known ?? null : null;
            return { ...r, knownCost, price: next.canEditJobCard && (!knownCost || next.canReplaceKnownCost) ? r.price : savedPrice };
          })
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [saveProblem]);

  const update = (uid: string, patch: Partial<InvRow> & Partial<ManRow>) => {
    setRows((prev) => prev.map((r) => (r.uid === uid ? ({ ...r, ...patch } as Row) : r)));
    onDirty();
  };
  const remove = (uid: string) => {
    setRows((prev) => prev.filter((r) => r.uid !== uid));
    onDirty();
  };
  const addManual = (unit: string) => {
    setRows((prev) => [...prev, { kind: "manual", uid: nextUid(), id: null, description: "", quantity: "1", unit, notes: "", price: "", confirmedPrice: null }]);
    onDirty();
  };
  const addInventory = (m: SearchMatch) => {
    setRows((prev) => [
      ...prev,
      { kind: "inventory", uid: nextUid(), id: null, key: m.key, description: m.display_name, partNumber: m.part_number, quantity: "1", unit: m.unit, available: m.balance, issued: 0, notes: "", price: "", actualIssuePrice: null,
        materialKey: m.key, knownCost: m.known_cost ?? null, defaultChoice: { ...NO_DEFAULT_CHOICE, seen: m.default_job_card_price ?? null } },
    ]);
    onDirty();
  };

  const inventory = rows.filter((r): r is InvRow => r.kind === "inventory");
  const manual = rows.filter((r): r is ManRow => r.kind === "manual");
  const onCardKeys = new Set(inventory.map((r) => r.key).filter(Boolean));
  const onCardNames = new Set(inventory.map((r) => `${r.description.toLowerCase()}|${r.unit.toLowerCase()}`));

  // The exact price in use: the saved one keeps its decimals while its text is unchanged.
  const savedExact = useMemo(() => new Map([...inventoryLines, ...manualLines].map((l) => [l.id, l.price ?? null])), [inventoryLines, manualLines]);
  const unitPriceOf = useCallback(
    (r: Row): number | null => {
      if (r.price.trim() === "") return r.kind === "inventory" ? r.knownCost?.unitCost ?? null : null;
      const parsed = parseMaterialUnitCost(r.price);
      if (!parsed.ok) return null;
      const saved = r.id ? savedExact.get(r.id) ?? null : null;
      return saved !== null && samePrice(saved, parsed.value) ? saved : parsed.value;
    },
    [savedExact]
  );

  const totals = useMemo(() => {
    let sum = 0;
    let missing = 0;
    for (const r of rows) {
      const qty = Number(r.quantity);
      const total = materialLineTotal(qty, unitPriceOf(r));
      if (total === null) missing += 1;
      else sum += total;
    }
    return { sum: Math.round(sum * 1000) / 1000, missing };
  }, [rows, unitPriceOf]);

  return (
    <div className="space-y-4">
      {/* Posting markers: an absent section is kept as it is on the server. */}
      <input type="hidden" name="inv_req_present" value="1" />
      <input type="hidden" name="manual_req_present" value="1" />
      {canEditPrices ? (
        <>
          <input type="hidden" name="inv_req_price_present" value="1" />
          <input type="hidden" name="manual_req_price_present" value="1" />
        </>
      ) : null}

      {openRequest ? (
        <p className="text-sm text-[#111827]">
          Materials Request <Link href={openRequest.href} className="font-bold underline">{shortRequestNumber(openRequest.number) || "open"}</Link> · {displayPartsRequestStatus(openRequest.status)}
        </p>
      ) : null}
      {listLocked ? (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          <strong>{openRequest.help}</strong> Until then, Inventory materials cannot be added, removed or changed in quantity here. Prices, notes, manual materials and outside services can still be changed.{" "}
          <Link href={openRequest.href} className="font-bold underline">View the request</Link>
        </p>
      ) : openRequest ? (
        <p className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900">
          Request <strong>{openRequest.number}</strong> was returned for correction. Add the correct Inventory material below and Save Changes. The same request is corrected with it and goes to the Manager for approval — do not make a new request.
        </p>
      ) : null}

      <div className="rounded-md border border-[#E5E7EB]">
        <div className="hidden gap-2 bg-[#F9FAFB] px-3 py-2 text-xs font-bold uppercase tracking-wide text-[#6B7280] lg:grid lg:grid-cols-[2rem_minmax(0,2.6fr)_minmax(0,1fr)_5.5rem_7.5rem_6rem_7.5rem_6.5rem_2.75rem]">
          <span>No.</span>
          <span>Material Name</span>
          <span>Part No. / Code</span>
          <span className="text-right">Quantity</span>
          <span>Unit</span>
          <span className="text-right">In Stock</span>
          <span className="text-right">Unit Price (KWD)</span>
          <span className="text-right">Total (KWD)</span>
          <span className="sr-only">Remove</span>
        </div>
        {rows.length === 0 ? <p className="px-3 py-4 text-sm text-[#6B7280]">No materials on this Job Card yet. Add them with the buttons below.</p> : null}
        <ol className="divide-y divide-[#F3F4F6]">
          {rows.map((r, i) => {
            const qty = Number(r.quantity);
            const parsedPrice = parseMaterialUnitCost(r.price);
            const unitPrice = unitPriceOf(r);
            const lineTotal = materialLineTotal(qty, unitPrice);
            const known = r.kind === "inventory" ? r.knownCost : null;
            // A known cost is read-only for Data Entry.
            const mayTypePrice = canEditPrices && (!known || flags.canReplaceKnownCost);
            const offeredDefault = r.kind === "inventory" && mayTypePrice && !known && r.price.trim() === "" ? r.defaultChoice.seen : null;
            const issuedLocked = r.kind === "inventory" && r.issued > 1e-9;
            const qtyLocked = r.kind === "inventory" && (listLocked && r.id !== null);
            const removeLocked = r.kind === "inventory" && r.id !== null && (issuedLocked || listLocked);
            const invIndex = r.kind === "inventory" ? inventory.indexOf(r) : -1;
            const manIndex = r.kind === "manual" ? manual.indexOf(r) : -1;
            const n = (name: string) => (r.kind === "inventory" ? `inv_req_${name}_${invIndex}` : `manual_req_${name}_${manIndex}`);
            return (
              <li key={r.uid} className="grid grid-cols-2 gap-x-3 gap-y-2 px-3 py-3 lg:grid-cols-[2rem_minmax(0,2.6fr)_minmax(0,1fr)_5.5rem_7.5rem_6rem_7.5rem_6.5rem_2.75rem] lg:items-start lg:gap-2">
                {r.kind === "inventory" ? (
                  <>
                    <input type="hidden" name={n("id")} value={r.id ?? ""} />
                    <input type="hidden" name={n("key")} value={r.key ?? ""} />
                    <input type="hidden" name={n("description")} value={r.description} />
                    <input type="hidden" name={n("unit")} value={r.unit} />
                  </>
                ) : (
                  <input type="hidden" name={n("id")} value={r.id ?? ""} />
                )}
                <span className="col-span-2 text-sm font-bold text-[#6B7280] lg:col-span-1 lg:pt-3">{i + 1}.</span>

                <div className="col-span-2 min-w-0 lg:col-span-1">
                  <span className={cellLabel}>Material Name</span>
                  {r.kind === "inventory" ? (
                    <div className="lg:pt-2">
                      <p className="break-words text-sm font-semibold text-[#111827]">{r.description}</p>
                      <p className="mt-0.5 flex flex-wrap gap-1.5 text-xs">
                        <span className="rounded bg-blue-50 px-1.5 py-0.5 font-semibold text-blue-700">Inventory</span>
                        {issuedLocked ? (
                          <span className="inline-flex items-center gap-1 rounded bg-amber-50 px-1.5 py-0.5 font-semibold text-amber-800">
                            <Lock className="h-3 w-3" aria-hidden="true" /> Issued {fmtQty(r.issued)} {r.unit}
                          </span>
                        ) : null}
                        {r.id === null ? <span className="rounded bg-green-50 px-1.5 py-0.5 font-semibold text-green-700">New</span> : null}
                      </p>
                    </div>
                  ) : (
                    <>
                      <input
                        name={n("description")}
                        value={r.description}
                        onChange={(e) => update(r.uid, { description: e.target.value })}
                        maxLength={MANUAL_DESCRIPTION_MAX}
                        placeholder="e.g. Starter Motor Repairing"
                        aria-label={`Material or service ${i + 1}`}
                        className={ctrl}
                      />
                      <span className="mt-1 inline-block rounded bg-gray-100 px-1.5 py-0.5 text-xs font-semibold text-[#4B5563]">
                        {r.unit === "JOB" || r.unit === "SERVICE" ? "Outside service" : "Manual material"} · not from stock
                      </span>
                    </>
                  )}
                </div>

                <div className="min-w-0">
                  <span className={cellLabel}>Part No. / Code</span>
                  <p className="break-words text-sm text-[#4B5563] lg:pt-3">{r.kind === "inventory" ? r.partNumber ?? "—" : "—"}</p>
                </div>

                <label className="min-w-0">
                  <span className={cellLabel}>Quantity</span>
                  <input
                    name={r.kind === "inventory" ? n("qty") : n("quantity")}
                    value={r.quantity}
                    onChange={(e) => update(r.uid, { quantity: e.target.value })}
                    inputMode="decimal"
                    autoComplete="off"
                    readOnly={qtyLocked}
                    aria-label={`Quantity for ${r.description || `line ${i + 1}`}`}
                    className={`${ctrl} text-right ${qtyLocked ? "bg-[#F3F4F6] text-[#6B7280]" : ""}`}
                  />
                </label>

                <label className="min-w-0">
                  <span className={cellLabel}>Unit</span>
                  {r.kind === "inventory" ? (
                    <p className="text-sm text-[#4B5563] lg:pt-3" title="Inventory materials use their Stock Unit">{r.unit}</p>
                  ) : (
                    <select name={n("unit")} value={r.unit} onChange={(e) => update(r.uid, { unit: e.target.value })} aria-label={`Unit for ${r.description || `line ${i + 1}`}`} className={ctrl}>
                      <option value="">Unit…</option>
                      {MANUAL_REQUIREMENT_UNITS.map((u) => (
                        <option key={u} value={u}>{u}</option>
                      ))}
                    </select>
                  )}
                </label>

                <div className="min-w-0">
                  <span className={cellLabel}>In Stock</span>
                  <p className="text-right text-sm text-[#4B5563] lg:pt-3">{r.kind === "inventory" && r.available !== null ? `${fmtQty(r.available)} ${r.unit}` : "—"}</p>
                </div>

                <label className="min-w-0">
                  <span className={cellLabel}>Unit Price (KWD)</span>
                  {mayTypePrice ? (
                    <input
                      name={n("price")}
                      value={r.price}
                      onChange={(e) => update(r.uid, { price: e.target.value })}
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder={known ? formatUnitCost(known.unitCost) : "—"}
                      aria-invalid={parsedPrice.ok ? undefined : true}
                      aria-label={`Unit price for ${r.description || `line ${i + 1}`}`}
                      className={`${ctrl} text-right ${known ? "placeholder:text-[#111827]" : ""} ${parsedPrice.ok ? "" : "border-red-400"}`}
                    />
                  ) : (
                    <>
                      {/* Sent back unchanged: the prices of this list are posted together. */}
                      {canEditPrices ? <input type="hidden" name={n("price")} value={r.price} /> : null}
                      <p data-readonly-price className="text-right text-sm tabular-nums text-[#111827] lg:pt-3">{showPrices && unitPrice !== null ? formatUnitCost(unitPrice) : <span className="text-[#6B7280]">—</span>}</p>
                    </>
                  )}
                  {showPrices && known && r.price.trim() === "" ? <span className="mt-1 block text-right text-xs text-[#4B5563]">{knownCostLabel(known)}</span> : null}
                  {offeredDefault !== null && offeredDefault > 0 ? (
                    <button type="button" onClick={() => update(r.uid, { price: priceText(offeredDefault) })} className="focus-ring mt-1 inline-flex min-h-11 items-center rounded text-left text-xs font-semibold text-[#ED1C24] hover:underline lg:min-h-0">
                      Use default {priceText(offeredDefault)}
                    </button>
                  ) : null}
                  {!parsedPrice.ok ? <span className="mt-1 block text-xs text-red-700">{parsedPrice.error.replace(/^Unit cost/, "Unit price")}</span> : null}
                  {r.kind === "inventory" && r.actualIssuePrice !== null ? (
                    <span className="mt-1 block text-xs text-[#6B7280]">Issue price {r.actualIssuePrice.toFixed(3)} is kept</span>
                  ) : null}
                  {r.kind === "manual" && r.confirmedPrice !== null ? (
                    <span className="mt-1 block text-xs text-[#6B7280]">Manager&apos;s price {r.confirmedPrice.toFixed(3)} is kept</span>
                  ) : null}
                </label>

                <div className="min-w-0">
                  <span className={cellLabel}>Total (KWD)</span>
                  <p className="text-right text-sm font-semibold text-[#111827] lg:pt-3">{showPrices ? (lineTotal !== null ? lineTotal.toFixed(3) : "—") : "—"}</p>
                </div>


                <div className="col-span-2 lg:col-span-1">
                  {removeLocked ? (
                    <span className="flex min-h-11 items-center justify-center text-[#9CA3AF]" title={issuedLocked ? "Issued from stock — cannot be removed here" : openRequest?.help}>
                      <Lock className="h-4 w-4" aria-hidden="true" />
                      <span className="ml-1 text-xs lg:sr-only">{issuedLocked ? "Issued — cannot be removed" : "Locked by the open request"}</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => remove(r.uid)}
                      className="focus-ring inline-flex h-11 w-full items-center justify-center gap-1 rounded-md text-sm font-semibold text-[#6B7280] hover:bg-red-50 hover:text-[#DC2626] lg:w-11"
                      aria-label={`Remove ${r.description || `line ${i + 1}`}`}
                      title="Remove this line"
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                      <span className="lg:sr-only">Remove</span>
                    </button>
                  )}
                </div>
                <label className="col-span-2 flex min-w-0 items-center gap-2 lg:col-span-7 lg:col-start-2">
                  <span className="shrink-0 text-xs font-semibold text-[#4B5563]">Notes</span>
                  <input
                    name={n("notes")}
                    value={r.notes}
                    onChange={(e) => update(r.uid, { notes: e.target.value })}
                    maxLength={MANUAL_NOTES_MAX}
                    placeholder="Optional"
                    aria-label={`Notes for ${r.description || `line ${i + 1}`}`}
                    className={ctrl}
                  />
                </label>
                {r.kind === "inventory" && r.materialKey && mayTypePrice && flags.canEditDefault && parsedPrice.ok && parsedPrice.value !== null && !samePrice(parsedPrice.value, r.defaultChoice.seen) ? (
                  <div className="col-span-2 lg:col-span-7 lg:col-start-2">
                    <UseAsDefaultPrice
                      names={{ use: n("use_default"), seen: n("default_seen") }}
                      choice={r.defaultChoice}
                      price={parsedPrice.value}
                      unit={r.unit}
                      material={r.description}
                      onChange={(defaultChoice) => update(r.uid, { defaultChoice })}
                    />
                  </div>
                ) : null}
                {r.kind === "inventory" && r.available !== null && qty - r.issued > r.available + 1e-9 ? (
                  <p role="status" className="col-span-2 text-xs font-semibold text-amber-800 lg:col-span-7 lg:col-start-2">
                    {stockNeedText({ available_now: r.available, shortage_qty: qty - r.issued - Math.max(r.available, 0) })}. Save the full quantity; saving does not order the missing part.
                  </p>
                ) : null}
                {issuedLocked ? (
                  <p className="col-span-2 text-xs text-[#6B7280] lg:col-span-7 lg:col-start-2">
                    Already issued from stock: the quantity can be raised but not lowered below {fmtQty(r.issued)} {r.unit}, and the line cannot be removed. To return or replace issued material, use Inventory Control.
                  </p>
                ) : null}
              </li>
            );
          })}
        </ol>
      </div>

      {showPrices ? (
        <p className="text-sm text-[#111827]">
          Estimated Material Cost: <strong>{kwd(totals.sum)}</strong>
          {totals.missing > 0 ? <span className="text-[#6B7280]"> — {totals.missing} line{totals.missing === 1 ? " has" : "s have"} no price yet (blank means not known).</span> : null}
        </p>
      ) : null}

      {/* Always shown: a locked list says why instead of hiding the button. */}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start">
        <button
          type="button"
          onClick={() => {
            setPickNote(null);
            setPicking(true);
          }}
          disabled={listLocked || inventory.length >= MAX_INVENTORY_EDIT_ROWS}
          aria-describedby="add-inventory-help"
          className="focus-ring inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md bg-[#ED1C24] px-4 text-sm font-bold text-white hover:bg-[#c8181e] disabled:cursor-not-allowed disabled:bg-[#D1D5DB] disabled:text-[#4B5563]"
        >
          <Search className="h-4 w-4" aria-hidden="true" /> Add from Inventory
        </button>
        {manual.length < MAX_MANUAL_ROWS ? (
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => addManual("PCS")} className="focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-md border border-[#D1D5DB] bg-white px-3 text-sm font-bold text-[#111827] hover:bg-gray-50">
              <Plus className="h-4 w-4" aria-hidden="true" /> Add Manual Material
            </button>
            <button type="button" onClick={() => addManual("SERVICE")} className="focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-md border border-[#D1D5DB] bg-white px-3 text-sm font-bold text-[#111827] hover:bg-gray-50">
              <Plus className="h-4 w-4" aria-hidden="true" /> Add Outside Service
            </button>
          </div>
        ) : (
          <p className="text-sm text-[#6B7280]">Up to {MAX_MANUAL_ROWS} manual materials / outside services.</p>
        )}
      </div>
      <p id="add-inventory-help" className="text-sm text-[#4B5563]" aria-live="polite">
        {pickNote
          ?? (listLocked
            ? openRequest.help
            : inventory.length >= MAX_INVENTORY_EDIT_ROWS
              ? `Up to ${MAX_INVENTORY_EDIT_ROWS} Inventory materials.`
              : "Material kept in the store: use Add from Inventory. Manual Material is only for items that are not in Inventory.")}
      </p>
      {picking
        ? createPortal(
            <InventoryPickerModal
              loadPage={browseInventoryForJobCardAction}
              onClose={closePicker}
              onSelect={(m) => {
                setPicking(false);
                if (onCardKeys.has(m.key) || onCardNames.has(`${m.display_name.toLowerCase()}|${m.unit.toLowerCase()}`)) {
                  setPickNote(`${m.display_name} (${m.unit}) is already on this Job Card. Change its quantity instead.`);
                  return;
                }
                addInventory(m);
                setPickNote(`${m.display_name} was added. Enter the quantity used in ${m.unit}, then Save Changes.`);
              }}
            />,
            document.body
          )
        : null}
      <div className="rounded-md bg-[#F9FAFB] px-3 py-2 text-sm text-[#4B5563]">
        <p className="font-semibold text-[#111827]">What happens after Save Changes</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5">
          <li>The materials are added to this Job Card only. No stock moves and the Job Card is not sent for closure.</li>
          <li>
            {openRequest?.returned
              ? "The returned request is corrected with these materials and goes to the Manager for approval."
              : "No new Materials Request is made."}
          </li>
          <li>
            Material in stock: issue it with Process Materials on Daily Activity or{" "}
            <Link href={`${detailHref}?tab=materials`} className="font-semibold underline">the Job Card</Link>.
          </li>
          {!openRequest && canRequestMaterials ? <li>Not enough in stock: after saving, use Request Materials for This Job for the missing quantity. The Manager approves it.</li> : null}
        </ul>
      </div>
    </div>
  );
}
