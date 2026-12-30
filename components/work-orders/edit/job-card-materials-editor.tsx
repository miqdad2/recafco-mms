"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { ChevronRight, Lock, Plus, Trash2 } from "lucide-react";

import { getJobCardPriceInfoAction, getMaterialPriceFlagsAction, browseInventoryForJobCardAction, type JobCardPriceInfo } from "@/app/actions/offline-inventory";
import { InventoryPickerModal } from "@/components/store/inventory-picker-modal";
import { InventorySearchField } from "@/components/work-orders/edit/inventory-search-field";
import type { OfflineInventorySearchMatch } from "@/lib/store/offline-inventory-data";
import { stockNeedText } from "@/lib/work-orders/stock-need";
import { ReturnRequestButton } from "@/components/work-orders/return-request-button";
import { shortRequestNumber, type MaterialsLock } from "@/lib/parts-requests/request-correction";
import { NO_DEFAULT_CHOICE, UseAsDefaultPrice, type DefaultChoice } from "@/components/work-orders/use-as-default-price";
import type { MaterialPriceFlags } from "@/lib/permissions/material-prices";
import { priceInputText as priceText, samePrice, type DefaultPriceConflict } from "@/lib/store/default-price";
import { knownCostLabel, type KnownUnitCost } from "@/lib/store/known-cost";
import { formatUnitCost } from "@/lib/store/unit-cost-correction";
import { belowIssuedProblem, ISSUED_STOCK_NEXT_STEP, MAX_INVENTORY_EDIT_ROWS } from "@/lib/work-orders/job-card-edit-materials";
import { MANUAL_DESCRIPTION_MAX, MANUAL_NOTES_MAX, MANUAL_REQUIREMENT_UNITS } from "@/lib/work-orders/manual-requirements";
import { estimatedMaterialCostText, NOT_PRICED_YET, NOT_SHOWN, type LineEstimate } from "@/lib/work-orders/material-cost-display";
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

export type EditOpenRequest = {
  id: string;
  number: string | null;
  /** The exact state, in words. */
  statusLabel: string;
  href: string;
  lock: MaterialsLock;
  lockedLineIds: string[];
  /** Why the locked lines wait. */
  help: string;
  /** The one message shown for the request. */
  nextStep: string;
  /** Set for a Manager who may return it for correction from here. */
  returnRequest: { jobCardNumber: string | null; items: Array<{ description: string; quantity: number; unit: string; stockNote: string | null }> } | null;
};

type InvRow = { kind: "inventory"; uid: string; id: string | null; key: string | null; description: string; partNumber: string | null; quantity: string; unit: string; available: number | null; issued: number; notes: string; price: string; actualIssuePrice: number | null; materialKey: string | null; knownCost: KnownUnitCost | null; defaultChoice: DefaultChoice };
type ManRow = { kind: "manual"; uid: string; id: string | null; description: string; quantity: string; unit: string; notes: string; price: string; confirmedPrice: number | null };
type Row = InvRow | ManRow;

type SearchMatch = OfflineInventorySearchMatch;

const MAX_MANUAL_ROWS = 8; // MAX_MANUAL_EDIT_ROWS in lib/work-orders/job-card-form.ts
const fmtQty = (n: number) => String(Math.round(n * 1000) / 1000);
const ctrl = "focus-ring min-h-11 w-full rounded-md border border-[#D1D5DB] bg-white px-3 py-2 text-base text-[#111827] disabled:bg-[#F3F4F6] disabled:text-[#6B7280] sm:text-sm";
const cellLabel = "mb-1 block text-xs font-semibold text-[#4B5563] xl:sr-only";
// One table row from 1280 px (beside the sidebar there is no room for nine
// columns below that); stacked, labelled fields on smaller screens.
const columns = "xl:grid-cols-[1.75rem_minmax(0,2.5fr)_minmax(0,1.15fr)_minmax(6.5rem,0.7fr)_minmax(8rem,0.85fr)_minmax(4.5rem,0.7fr)_minmax(7.75rem,0.9fr)_minmax(6rem,0.8fr)_3.25rem]";
const wide = "col-span-2 xl:col-span-7 xl:col-start-2";
// Does not apply to this row (N/A), as opposed to a value nobody entered yet.
const NotApplicable = () => <span className="text-[#6B7280]" title="Not applicable: this item is not from stock">N/A</span>;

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
  saveProblem: { error: string; pricePermissionChanged?: true; defaultPriceConflicts?: DefaultPriceConflict[] } | null;
  openRequest: EditOpenRequest | null;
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
  const listLocked = openRequest?.lock === "list";
  const lockedLines = useMemo(() => new Set(openRequest?.lockedLineIds ?? []), [openRequest]);
  const requestName = shortRequestNumber(openRequest?.number) || "the open request";
  const [picking, setPicking] = useState(false);
  const [pickNote, setPickNote] = useState<string | null>(null);
  const closePicker = useCallback(() => setPicking(false), []);
  // Rows whose More details (notes) are open. Only what is shown: the note
  // stays in the form, and is submitted, either way.
  const [openDetails, setOpenDetails] = useState<ReadonlySet<string>>(new Set());
  const showDetails = (uid: string, show: boolean) =>
    setOpenDetails((prev) => {
      const next = new Set(prev);
      if (show) next.add(uid);
      else next.delete(uid);
      return next;
    });
  // A row just added: move to its first field, the add controls are above the table.
  const listRef = useRef<HTMLOListElement>(null);
  const [addedUid, setAddedUid] = useState<string | null>(null);
  useEffect(() => {
    if (addedUid) listRef.current?.querySelector<HTMLElement>(`[data-row="${addedUid}"] [data-first-field]`)?.focus();
  }, [addedUid]);
  const [flags, setFlags] = useState(initialPriceFlags);
  const showPrices = flags.canView;
  // Lines whose saved issue / Manager's price this viewer may not see: the server
  // leaves the field out of every line, priced or not, so this never tells which.
  const [restricted] = useState(() => new Set([...inventoryLines.filter((l) => l.actualIssuePrice === undefined), ...manualLines.filter((l) => l.confirmedPrice === undefined)].map((l) => l.id)));
  const priceRestricted = (r: Row) => r.id !== null && restricted.has(r.id) && r.price.trim() === "";
  const canEditPrices = flags.canEditJobCard;

  // A save refused because another user changed a default: ask on that line.
  const [seenProblem, setSeenProblem] = useState(saveProblem);
  if (seenProblem !== saveProblem) {
    setSeenProblem(saveProblem);
    // A refused note: open that row's details so the problem can be seen.
    if (saveProblem && saveProblem.error.includes("Keep the notes for ")) {
      const named = rows.filter((r) => r.notes && r.description.trim() && saveProblem.error.includes(r.description.trim()));
      const refused = named.length > 0 ? named : rows.filter((r) => r.notes);
      setOpenDetails((prev) => new Set([...prev, ...refused.map((r) => r.uid)]));
    }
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
    const uid = nextUid();
    setAddedUid(uid);
    setRows((prev) => [...prev, { kind: "manual", uid, id: null, description: "", quantity: "1", unit, notes: "", price: "", confirmedPrice: null }]);
    onDirty();
  };
  const addInventory = (m: SearchMatch) => {
    const uid = nextUid();
    setAddedUid(uid);
    setRows((prev) => [
      ...prev,
      { kind: "inventory", uid, id: null, key: m.key, description: m.display_name, partNumber: m.part_number, quantity: "1", unit: m.unit, available: m.balance, issued: 0, notes: "", price: "", actualIssuePrice: null,
        materialKey: m.key, knownCost: m.known_cost ?? null, defaultChoice: { ...NO_DEFAULT_CHOICE, seen: m.default_job_card_price ?? null } },
    ]);
    onDirty();
  };

  const inventory = rows.filter((r): r is InvRow => r.kind === "inventory");
  const manual = rows.filter((r): r is ManRow => r.kind === "manual");
  const onCardKeys = new Set(inventory.map((r) => r.key).filter(Boolean));
  const onCardNames = new Set(inventory.map((r) => `${r.description.toLowerCase()}|${r.unit.toLowerCase()}`));
  const isOnCard = (m: SearchMatch) => onCardKeys.has(m.key) || onCardNames.has(`${m.display_name.toLowerCase()}|${m.unit.toLowerCase()}`);
  const pickInventory = (m: SearchMatch) => {
    if (isOnCard(m)) {
      setPickNote(`${m.display_name} (${m.unit}) is already on this Job Card. Change its quantity instead.`);
      return;
    }
    addInventory(m);
    setPickNote(`${m.display_name} was added. Enter the quantity used in ${m.unit}, then Save Changes.`);
  };
  const inventoryFull = inventory.length >= MAX_INVENTORY_EDIT_ROWS;
  const manualFull = manual.length >= MAX_MANUAL_ROWS;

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

  const estimateOf = (r: Row): LineEstimate => {
    const unitPrice = unitPriceOf(r);
    if (unitPrice === null && priceRestricted(r)) return { kind: "not_shown" };
    if (unitPrice === null) return (r.kind === "inventory" ? r.actualIssuePrice : r.confirmedPrice) !== null && r.price.trim() === "" ? { kind: "saved_elsewhere" } : { kind: "missing" };
    const total = materialLineTotal(Number(r.quantity), unitPrice);
    return total === null ? { kind: "bad_quantity" } : { kind: "priced", total };
  };
  // Only for users who may see prices: no amount, and no hint that one is missing, for others.
  const cost = showPrices ? estimatedMaterialCostText(rows.map(estimateOf)) : null;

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
        <div id="open-request-notice" className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md border px-3 py-2 text-sm ${openRequest.lock === "none" ? "border-blue-200 bg-blue-50 text-blue-900" : "border-amber-200 bg-amber-50 text-amber-900"}`}>
          <div className="min-w-0 flex-1 basis-72">
            <p className="font-bold">
              Materials Request <Link href={openRequest.href} className="underline">{shortRequestNumber(openRequest.number) || "open"}</Link> · {openRequest.statusLabel}
            </p>
            <p className="mt-0.5"><span className="font-semibold">Next:</span> {openRequest.nextStep}</p>
          </div>
          {openRequest.returnRequest ? (
            // The dialog is a portal, but React still passes its events to this form.
            <div onSubmit={(e) => e.stopPropagation()} onChange={(e) => e.stopPropagation()}>
              <ReturnRequestButton requestId={openRequest.id} requestNumber={openRequest.number} jobCardNumber={openRequest.returnRequest.jobCardNumber} items={openRequest.returnRequest.items} />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Always shown: a locked list says why instead of hiding the controls.
          The picker is a portal, but React still passes its change events to
          this form: searching must not mark the Job Card as changed. */}
      <div onChange={(e) => e.stopPropagation()}>
        <div className="flex flex-wrap items-end gap-2">
          <InventorySearchField
            disabled={listLocked || inventoryFull}
            describedBy={listLocked ? "open-request-notice" : "add-material-help"}
            isOnCard={isOnCard}
            onPick={pickInventory}
            onBrowse={() => {
              setPickNote(null);
              setPicking(true);
            }}
          />
          {([["PCS", "Add Manual Material"], ["SERVICE", "Add Outside Service"]] as const).map(([unit, label]) => (
            <button
              key={unit}
              type="button"
              onClick={() => addManual(unit)}
              disabled={manualFull}
              aria-describedby="add-material-help"
              className="focus-ring inline-flex h-11 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-[#D1D5DB] bg-white px-3 text-sm font-bold text-[#111827] hover:bg-gray-50 disabled:cursor-not-allowed disabled:bg-[#F3F4F6] disabled:text-[#6B7280] sm:flex-none"
            >
              <Plus className="h-4 w-4" aria-hidden="true" /> {label}
            </button>
          ))}
        </div>
        <p id="add-material-help" className="mt-1.5 text-sm text-[#4B5563]" aria-live="polite">
          {pickNote ?? "Use Add Manual Material only for items that are not in Inventory."}
          {inventoryFull ? ` Up to ${MAX_INVENTORY_EDIT_ROWS} Inventory materials.` : null}
          {manualFull ? ` Up to ${MAX_MANUAL_ROWS} manual materials / outside services.` : null}
        </p>
        {picking
          ? createPortal(
              <InventoryPickerModal
                loadPage={browseInventoryForJobCardAction}
                onClose={closePicker}
                onSelect={(m) => {
                  setPicking(false);
                  pickInventory(m);
                }}
              />,
              document.body
            )
          : null}
      </div>

      <div className="rounded-md border border-[#E5E7EB]">
        <div className={`hidden items-end gap-3 rounded-t-md bg-[#F3F4F6] px-3 py-2.5 text-[14px] font-bold leading-[18px] tracking-tight text-[#1F2937] xl:grid ${columns}`}>
          <span>No.</span>
          <span>Material Name</span>
          <span>Part No. / Code</span>
          <span className="text-right">Quantity</span>
          <span className="pl-2">Unit</span>
          <span className="text-right">In Stock</span>
          <span className="text-right">Unit Price (KWD)</span>
          <span className="text-right">Total (KWD)</span>
          <span className="text-center">Action</span>
        </div>
        {rows.length === 0 ? <p className="px-3 py-6 text-center text-sm text-[#4B5563]">No materials on this Job Card yet. Add them with the controls above.</p> : null}
        <ol ref={listRef} className="divide-y divide-[#E5E7EB]">
          {rows.map((r, i) => {
            const qty = Number(r.quantity);
            const parsedPrice = parseMaterialUnitCost(r.price);
            const unitPrice = unitPriceOf(r);
            const estimate = estimateOf(r);
            const known = r.kind === "inventory" ? r.knownCost : null;
            // A price saved at issue or by the Manager wins at closure. Shown with
            // where it comes from; the estimate itself is calculated as before.
            const savedPrice = r.kind === "inventory" ? r.actualIssuePrice : r.confirmedPrice;
            const savedName = r.kind === "inventory" ? "Issue price" : "Manager's price";
            const priceBlank = r.price.trim() === "";
            const shownForBlank = known?.unitCost ?? savedPrice;
            // A known cost is read-only for Data Entry.
            const mayTypePrice = canEditPrices && (!known || flags.canReplaceKnownCost);
            const offeredDefault = r.kind === "inventory" && mayTypePrice && !known && r.price.trim() === "" ? r.defaultChoice.seen : null;
            const issuedLocked = r.kind === "inventory" && r.issued > 1e-9;
            const requestLocked = r.kind === "inventory" && r.id !== null && lockedLines.has(r.id);
            const removeLocked = issuedLocked || requestLocked;
            // Below what was issued: said on the line before the save is refused.
            const belowIssued = r.kind === "inventory" && issuedLocked && r.quantity.trim() !== "" && Number.isFinite(qty) && qty < r.issued - 1e-9;
            const invIndex = r.kind === "inventory" ? inventory.indexOf(r) : -1;
            const manIndex = r.kind === "manual" ? manual.indexOf(r) : -1;
            // A note that is too long cannot be saved: never hide it.
            const noteTooLong = r.notes.length > MANUAL_NOTES_MAX;
            const detailsOpen = noteTooLong || openDetails.has(r.uid);
            const itemName = r.description || `line ${i + 1}`;
            const moreDetails = (
              <button
                type="button"
                onClick={() => showDetails(r.uid, !detailsOpen)}
                aria-expanded={detailsOpen}
                aria-controls={`material-details-${r.uid}`}
                className="focus-ring -ml-1 inline-flex min-h-11 items-center gap-1 rounded-md px-1 text-xs font-semibold text-[#111827] hover:bg-[#F3F4F6] xl:min-h-7"
              >
                <ChevronRight className={`h-4 w-4 shrink-0 transition-transform motion-reduce:transition-none ${detailsOpen ? "rotate-90" : ""}`} aria-hidden="true" />
                More details{r.notes.trim() ? " · Note added" : ""}
                <span className="sr-only"> for {itemName}</span>
              </button>
            );
            const n = (name: string) => (r.kind === "inventory" ? `inv_req_${name}_${invIndex}` : `manual_req_${name}_${manIndex}`);
            return (
              <li key={r.uid} data-row={r.uid} className={`grid grid-cols-2 gap-x-3 gap-y-2 px-3 py-3 xl:items-start xl:gap-y-1 ${columns}`}>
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
                <span className="col-span-2 text-sm font-bold text-[#6B7280] xl:col-span-1 xl:pt-3">{i + 1}.</span>

                <div className="col-span-2 min-w-0 xl:col-span-1">
                  <span className={cellLabel}>Material Name</span>
                  {r.kind === "inventory" ? (
                    <div className="xl:pt-2">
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
                      {moreDetails}
                    </div>
                  ) : (
                    <>
                      {/* Grows with a long name. One line of text, as saved: no line breaks. */}
                      <textarea
                        name={n("description")}
                        value={r.description}
                        onChange={(e) => update(r.uid, { description: e.target.value.replace(/[\r\n]+/g, " ") })}
                        onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
                        rows={1}
                        data-first-field
                        maxLength={MANUAL_DESCRIPTION_MAX}
                        placeholder="e.g. Starter Motor Repairing"
                        aria-label={`Material or service ${i + 1}`}
                        className={`${ctrl} block scroll-mb-32 resize-none [field-sizing:content]`}
                      />
                      <span className="mt-1 inline-block rounded bg-gray-100 px-1.5 py-0.5 text-xs font-semibold text-[#4B5563]">
                        {r.unit === "JOB" || r.unit === "SERVICE" ? "Outside service" : "Manual material"} · Not from stock
                      </span>
                      <div>{moreDetails}</div>
                    </>
                  )}
                </div>

                <div className="min-w-0">
                  <span className={cellLabel}>Part No. / Code</span>
                  <p className="break-words text-sm text-[#4B5563] xl:pt-3">{r.kind === "manual" ? <NotApplicable /> : r.partNumber ?? <span className="text-[#6B7280]">Not entered</span>}</p>
                </div>

                {requestLocked ? (
                  <div className="min-w-0">
                    <span className={cellLabel}>Quantity</span>
                    <input type="hidden" name={n("qty")} value={r.quantity} />
                    <p data-locked-quantity className="flex items-center gap-1.5 text-sm tabular-nums text-[#111827] xl:justify-end xl:pt-3">
                      <Lock className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" aria-hidden="true" />
                      <span>{r.quantity}</span>
                      <span className="sr-only">, locked by {requestName}</span>
                    </p>
                  </div>
                ) : (
                <label className="min-w-0">
                  <span className={cellLabel}>Quantity</span>
                  <input
                    name={r.kind === "inventory" ? n("qty") : n("quantity")}
                    value={r.quantity}
                    onChange={(e) => update(r.uid, { quantity: e.target.value })}
                    data-first-field={r.kind === "inventory" ? true : undefined}
                    inputMode="decimal"
                    autoComplete="off"
                    aria-label={`Quantity for ${r.description || `line ${i + 1}`}`}
                    aria-invalid={belowIssued || undefined}
                    aria-describedby={issuedLocked ? `issued-${r.uid}` : undefined}
                    className={`${ctrl} scroll-mb-32 px-2 text-right tabular-nums ${belowIssued ? "border-red-400" : ""}`}
                  />
                </label>
                )}

                <label className="min-w-0 xl:pl-2">
                  <span className={cellLabel}>Unit</span>
                  {r.kind === "inventory" ? (
                    <p className="text-sm text-[#4B5563] xl:pt-3" title="Inventory materials use their Stock Unit">{r.unit}</p>
                  ) : (
                    <select name={n("unit")} value={r.unit} onChange={(e) => update(r.uid, { unit: e.target.value })} aria-label={`Unit for ${r.description || `line ${i + 1}`}`} className={`${ctrl} pr-1`}>
                      <option value="">Unit…</option>
                      {MANUAL_REQUIREMENT_UNITS.map((u) => (
                        <option key={u} value={u}>{u}</option>
                      ))}
                    </select>
                  )}
                </label>

                <div className="min-w-0">
                  <span className={cellLabel}>In Stock</span>
                  <p className="text-sm tabular-nums text-[#4B5563] xl:pt-3 xl:text-right">{r.kind === "manual" ? <NotApplicable /> : r.available !== null ? `${fmtQty(r.available)} ${r.unit}` : "Not known"}</p>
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
                      placeholder={shownForBlank !== null ? formatUnitCost(shownForBlank) : "Enter price"}
                      aria-invalid={parsedPrice.ok ? undefined : true}
                      aria-label={`Unit price for ${r.description || `line ${i + 1}`}`}
                      className={`${ctrl} text-right tabular-nums ${shownForBlank !== null ? "placeholder:text-[#111827]" : "placeholder:text-[#6B7280]"} ${parsedPrice.ok ? "" : "border-red-400"}`}
                    />
                  ) : (
                    <>
                      {/* Sent back unchanged: the prices of this list are posted together. */}
                      {canEditPrices ? <input type="hidden" name={n("price")} value={r.price} /> : null}
                      <p data-readonly-price className="text-sm tabular-nums text-[#111827] xl:pt-3 xl:text-right">{!showPrices ? <span className="text-[#6B7280]" title="You do not have access to prices">Not shown</span> : unitPrice !== null || savedPrice !== null ? formatUnitCost((unitPrice ?? savedPrice)!) : <span className="text-[#6B7280]">{priceRestricted(r) ? NOT_SHOWN : "Not entered"}</span>}</p>
                    </>
                  )}
                  {showPrices && known && r.price.trim() === "" ? <span className="mt-1 block text-right text-xs text-[#4B5563]">{knownCostLabel(known)}</span> : null}
                  {offeredDefault !== null && offeredDefault > 0 ? (
                    <button type="button" onClick={() => update(r.uid, { price: priceText(offeredDefault) })} className="focus-ring mt-1 inline-flex min-h-11 items-center rounded text-left text-xs font-semibold text-[#ED1C24] hover:underline xl:min-h-0">
                      Use default {priceText(offeredDefault)}
                    </button>
                  ) : null}
                  {!parsedPrice.ok ? <span className="mt-1 block text-xs text-red-700">{parsedPrice.error.replace(/^Unit cost/, "Unit price")}</span> : null}
                  {savedPrice !== null ? (
                    <span className="mt-1 block text-xs text-[#4B5563] xl:text-right">
                      {priceBlank && !known ? `${savedName}, used at closure` : `${savedName} ${formatUnitCost(savedPrice)} is used at closure`}
                    </span>
                  ) : null}
                </label>

                <div className="min-w-0">
                  <span className={cellLabel}>Total (KWD)</span>
                  <p className="text-sm font-semibold tabular-nums text-[#111827] xl:pt-3 xl:text-right">
                    {!showPrices ? (
                      <span className="font-normal text-[#6B7280]" title="You do not have access to prices">Not shown</span>
                    ) : estimate.kind === "priced" ? (
                      estimate.total.toFixed(3)
                    ) : (
                      <span className="font-normal text-[#6B7280]">
                        {estimate.kind === "bad_quantity" ? "Check quantity" : estimate.kind === "saved_elsewhere" ? "Not in estimate" : estimate.kind === "not_shown" ? NOT_SHOWN : !parsedPrice.ok ? "Check price" : NOT_PRICED_YET}
                      </span>
                    )}
                  </p>
                  {/* Two prices on the row: say which one this amount uses. */}
                  {savedPrice !== null && estimate.kind === "priced" ? (
                    <span className="mt-1 block text-xs text-[#4B5563] xl:text-right">{priceBlank ? "At inventory cost" : "At Job Card price"}</span>
                  ) : null}
                </div>

                <div className="col-span-2 xl:col-span-1">
                  {removeLocked ? (
                    <span className="flex min-h-11 items-center justify-center text-[#9CA3AF]" title={issuedLocked ? "Issued from stock: cannot be removed here" : openRequest?.help}>
                      <Lock className="h-4 w-4" aria-hidden="true" />
                      <span className="ml-1 text-xs xl:sr-only">{issuedLocked ? "Issued, cannot be removed" : `Locked by ${requestName}`}</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => remove(r.uid)}
                      className="focus-ring inline-flex h-11 w-full items-center justify-center gap-1.5 rounded-md border border-[#E5E7EB] text-sm font-semibold text-[#B91C1C] hover:border-red-200 hover:bg-red-50 xl:mx-auto xl:flex xl:w-11"
                      aria-label={`Remove ${itemName}`}
                      title={`Remove ${itemName}`}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                      <span className="xl:sr-only">Remove</span>
                    </button>
                  )}
                </div>
                <div id={`material-details-${r.uid}`} hidden={!detailsOpen} className={`${wide} min-w-0`}>
                  <label className="block">
                    <span className="mb-1 block text-xs font-semibold text-[#4B5563]">Notes (optional)</span>
                    <input
                      name={n("notes")}
                      value={r.notes}
                      onChange={(e) => update(r.uid, { notes: e.target.value })}
                      maxLength={MANUAL_NOTES_MAX}
                      placeholder="Add a note"
                      aria-label={`Notes for ${itemName}`}
                      aria-invalid={noteTooLong || undefined}
                      className={`${ctrl} ${noteTooLong ? "border-red-400" : ""}`}
                    />
                  </label>
                  {noteTooLong ? <p className="mt-1 text-xs text-red-700">Keep the note under {MANUAL_NOTES_MAX} characters.</p> : null}
                </div>
                {r.kind === "inventory" && r.materialKey && mayTypePrice && flags.canEditDefault && parsedPrice.ok && parsedPrice.value !== null && !samePrice(parsedPrice.value, r.defaultChoice.seen) ? (
                  <div className={wide}>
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
                  <p role="status" className={`${wide} text-xs font-semibold text-amber-800`}>
                    {stockNeedText({ available_now: r.available, shortage_qty: qty - r.issued - Math.max(r.available, 0) })}.{openRequest ? null : ` Saving does not order the missing part.${canRequestMaterials ? " To order it, use Request Materials for This Job after saving." : ""}`}
                  </p>
                ) : null}
                {/* On an approved request the message above says it for every line. */}
                {requestLocked && !listLocked ? (
                  <p className={`${wide} text-xs font-semibold text-amber-900`}>Locked. {openRequest?.help}</p>
                ) : null}
                {belowIssued && r.kind === "inventory" ? (
                  <p id={`issued-${r.uid}`} role="alert" className={`${wide} text-xs font-semibold text-red-700`}>{belowIssuedProblem(r, qty)}</p>
                ) : issuedLocked && r.kind === "inventory" ? (
                  <p id={`issued-${r.uid}`} className={`${wide} text-xs text-[#4B5563]`}>
                    {fmtQty(r.issued)} {r.unit} issued{Number.isFinite(qty) && qty > r.issued ? `, ${fmtQty(qty - r.issued)} ${r.unit} remaining` : ""}. The quantity cannot go below {fmtQty(r.issued)} {r.unit}, and the line cannot be removed. {ISSUED_STOCK_NEXT_STEP}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ol>
      </div>

      <div className="flex flex-col gap-2 text-sm sm:flex-row sm:flex-wrap sm:items-baseline sm:justify-between sm:gap-x-6">
        <p className="text-[#4B5563]">
          Save Changes updates the Job Card. To issue or receive stock, use Process Materials.{" "}
          <Link href={`${detailHref}?tab=materials`} className="font-semibold text-[#111827] underline">Open the Job Card</Link>
        </p>
        {cost ? (
          <p className="tabular-nums text-[#111827] sm:ml-auto sm:text-right">
            {cost.label}: <strong>{cost.value}</strong>
            {cost.notes.map((note) => ` · ${note}`).join("")}
          </p>
        ) : null}
      </div>
    </div>
  );
}
