"use client";

import { Fragment, useEffect, useRef, useState, useTransition } from "react";
import { unstable_rethrow, useRouter } from "next/navigation";
import { ChevronRight, Loader2, Plus, X } from "lucide-react";

import {
  createGeneralInventoryRequestAction,
  searchInventoryMaterialsForRequestAction
} from "@/app/actions/general-inventory-requests";
import type { MaterialsRequestInventoryMatch } from "@/lib/backend/general-inventory-requests/service";
import { useLargeFormModal } from "@/components/ui/large-form-modal";
import { StatusBadge } from "@/components/ui/status-badge";
import { GENERAL_INVENTORY_UNIT_OPTIONS, CUSTOM_UNIT_VALUE, DEFAULT_UNIT } from "@/components/store/general-inventory-units";
import { stockStatusLabel, stockStatusTone } from "@/components/store/offline-inventory-types";
import { cn } from "@/lib/utils";
import { resolvePurchaseCost, type AmountChoice } from "@/lib/materials/purchase-cost";
import { newSubmissionId } from "@/lib/work-orders/job-card-create-result";
import {
  basisUnit,
  computeRequestLine,
  formatKwd,
  isLargeEstimatedTotal,
  largeTotalAckKey,
  type PriceBasis
} from "@/lib/materials/request-pricing";
import { PriceBasisField, PriceBasisWarnings } from "@/components/store/price-basis-field";

// Materials Request Type Selection Flow Unit 10G.58, General Inventory
// Request Unit, Price, and Conversion Polish Unit 10G.58A — the "General
// Inventory / Stock Request" form. A single plain form (no Job Card step,
// no multi-step wizard needed), submitted the same plain-FormData-POST-and-
// redirect way createPartsRequestAction already works, so both flows
// behave consistently. Never touches parts_requests, work_orders, or any
// Job Card table.
//
// General Materials Request Table Layout and Inventory Search Fix — material
// items are entered in one compact table again (one row per item, one
// blank row by default), not a card per item. Each row is explicitly one of
// two things: Existing Inventory (picked from the autocomplete) or not found.
// Inventory-First Material Request Workflow: units are never set up here —
// an Inventory material brings its Purchase Unit, Stock Unit and conversion
// (read-only, from Inventory Control), and a name not found in Inventory
// gets a "Material not found" panel with Add New Material (Manager / Super
// Admin may still request it unlinked, one unit, no conversion). The
// quantity is Requested Purchase Qty in the Purchase Unit (shown beside it);
// the strip under each item always shows its stock, units, conversion,
// Quantity to receive and price breakdown, then the price warnings and More
// details (Description, Supplier, Remarks — hidden when closed, always
// submitted). The Estimated Unit Price carries a Price Basis (per purchase unit or per stock unit).
// Submitting only saves the request — it never
// creates stock, a movement, or a new inventory material. The Estimated
// Unit Price / Estimated Total columns exist only when the server says the
// viewer may price standalone requests (canEnterPrices prop — switched per
// role in Admin Settings); the server refuses a posted price otherwise.

const MAX_ITEM_ROWS = 8;
const SEARCH_DEBOUNCE_MS = 300;

const inp = "focus-ring mt-1 w-full rounded-md border border-[#E5E7EB] bg-white px-3 py-2 text-sm";
const cell = "border border-[#E5E7EB] p-0.5 align-top";
const cellInput = "w-full rounded bg-white px-2.5 py-1.5 text-sm outline-none ring-1 ring-inset ring-[#D1D5DB] focus:bg-red-50 focus:ring-[#ED1C24]";
const cellSelect = "w-full rounded bg-white px-1.5 py-1.5 text-sm outline-none ring-1 ring-inset ring-[#D1D5DB] focus:bg-red-50 focus:ring-[#ED1C24]";
const subInput = "mt-1 w-full rounded border border-[#E5E7EB] bg-white px-2 py-1 text-xs outline-none focus:bg-red-50";
const miniLabel = "block text-[10px] font-black uppercase tracking-wide text-[#4B5563]";

function unitOptionList() {
  return [...GENERAL_INVENTORY_UNIT_OPTIONS, CUSTOM_UNIT_VALUE];
}

function unitLabel(value: string) {
  return value === CUSTOM_UNIT_VALUE ? "OTHER / CUSTOM" : value;
}

// Per-row local UI state. The values submitted are still read from the
// form's own inputs (name={..._${position}}) at submit time, same as every
// other indexed-row form in this app; this mirror drives what's visible.
//
// Inventory-First Material Request Workflow: a row's units are never set
// up here. A material picked from Inventory brings its own Purchase Unit,
// Stock Unit and conversion (saved in Inventory Control → Add New Material
// or its Unit Setup), shown read-only. A name not found in Inventory gets a
// "Material not found" panel pointing to Add New Material; only a Manager /
// Super Admin may request it anyway (unlinkedOverride), with one plain unit
// and no conversion. All maths lives in lib/materials/request-pricing.ts.
type RowUi = {
  materialName: string;
  // Set only while the row is linked to a selected inventory material;
  // typing in the name again clears it.
  existing: MaterialsRequestInventoryMatch | null;
  suggestions: MaterialsRequestInventoryMatch[];
  showSuggestions: boolean;
  loading: boolean;
  searched: boolean;
  purchaseQty: string;
  // Manager / Super Admin only: request a material not in Inventory.
  unlinkedOverride: boolean;
  unlinkedUnit: string;
  customUnlinkedUnit: string;
  unitPrice: string;
  // null until the user picks it — required when the purchase and stock
  // units differ (no silent default); automatic when they are the same.
  priceBasis: PriceBasis | null;
  // "I confirm the price basis is correct" for a large total, keyed to the
  // exact price/basis/total it was given for (largeTotalAckKey).
  largeTotalAckKey: string | null;
  // Total for this item on the PO, as typed (optional), and which amount is
  // right when it differs — valid only for the exact figures it was chosen for.
  poTotal: string;
  totalChoice: { for: string; value: AmountChoice } | null;
};

function emptyRow(): RowUi {
  return {
    materialName: "",
    existing: null,
    suggestions: [],
    showSuggestions: false,
    loading: false,
    searched: false,
    purchaseQty: "",
    unlinkedOverride: false,
    unlinkedUnit: DEFAULT_UNIT,
    customUnlinkedUnit: "",
    unitPrice: "",
    priceBasis: null,
    largeTotalAckKey: null,
    poTotal: "",
    totalChoice: null
  };
}

// "More details" of one row: open or closed, and how many of its three
// fields hold a value (the fields themselves are plain form inputs).
const CLOSED_DETAILS = { open: false, filled: 0 };

function materialCodes(m: MaterialsRequestInventoryMatch): string {
  return [m.part_number ? `Part No. ${m.part_number}` : null, m.ss_rec_code ? `SS Rec. Code ${m.ss_rec_code}` : null]
    .filter(Boolean)
    .join(" · ");
}

// "2.000 KWD per piece", "1.154 KWD/L", "240.000 KWD per DRUM".
function priceForUnit(price: number, unit: string): string {
  const u = unit.trim().toLowerCase();
  return `${formatKwd(price)} KWD${u === "pcs" ? " per piece" : u === "liter" || u === "litre" ? "/L" : ` per ${unit}`}`;
}

// A one-line input cannot show a very long name, so the full name appears
// under it, only while it does not fit.
function FullNameWhenCut({ inputId, name }: { inputId: string; name: string }) {
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const input = document.getElementById(inputId);
    if (!input) return;
    const observer = new ResizeObserver(() => setCut(input.scrollWidth > input.clientWidth));
    observer.observe(input);
    return () => observer.disconnect();
  }, [inputId, name]);
  return cut ? <p data-full-name className="break-words font-semibold text-[#111827]">{name}</p> : null;
}

// Quantities: up to 3 decimals, no trailing zeros (0.25, 2, 90).
function fmtQty(n: number): string {
  return Number.isFinite(n) ? String(Number(n.toFixed(3))) : "0";
}

// The row's units: from Inventory for a linked material; one plain unit
// for a Manager override row; none otherwise.
function rowUnits(row: RowUi): { purchaseUnit: string; stockUnit: string; conversion: number | null } {
  if (row.existing) {
    return {
      purchaseUnit: row.existing.purchase_unit ?? row.existing.unit,
      stockUnit: row.existing.unit,
      conversion: row.existing.purchase_unit ? row.existing.conversion_quantity : null
    };
  }
  if (row.unlinkedOverride) {
    const unit = row.unlinkedUnit === CUSTOM_UNIT_VALUE ? row.customUnlinkedUnit.trim() : row.unlinkedUnit;
    return { purchaseUnit: unit, stockUnit: unit, conversion: null };
  }
  return { purchaseUnit: "", stockUnit: "", conversion: null };
}

export function GeneralInventoryRequestForm({
  requesterName,
  requestedDateLabel,
  canEnterPrices: mayEnterPrices,
  canRequestUnlinked = false,
  modalMode = false,
  errorMessage,
  presetMaterial = null,
  canReceive = false
}: {
  requesterName: string | null;
  requestedDateLabel: string;
  canEnterPrices: boolean;
  // Manager / Super Admin: may request a material not in Inventory
  // (emergency override). Everyone else must add it in Inventory first.
  canRequestUnlinked?: boolean;
  modalMode?: boolean;
  errorMessage?: string | null;
  // Row 1 starts linked to this material, with its Inventory units.
  presetMaterial?: MaterialsRequestInventoryMatch | null;
  canReceive?: boolean;
}) {
  const modal = useLargeFormModal();
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  // Task 1: only one default row (slot 0); Add another material appends the next unused
  // slot, Remove drops one — real removal (not just hiding a fixed count of
  // trailing rows), since a row can now be removed from the middle.
  const [rowSlots, setRowSlots] = useState<number[]>([0]);
  const [rows, setRows] = useState<Record<number, RowUi>>({
    0: presetMaterial ? { ...emptyRow(), materialName: presetMaterial.display_name, existing: presetMaterial } : emptyRow()
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, startSubmit] = useTransition();
  // Set when the price right was switched off while the form was open: the
  // price columns go, every other entry stays.
  const [priceRefused, setPriceRefused] = useState<string | null>(null);
  const canEnterPrices = mayEnterPrices && priceRefused === null;
  const [saveProblem, setSaveProblem] = useState<string | null>(null);
  // One id per form: the same save sent again returns the saved request.
  const submissionId = useRef<string | null>(null);
  const sending = useRef(false);
  // No answer came back: exactly this is sent again, so the form is locked.
  const [unconfirmed, setUnconfirmed] = useState<FormData | null>(null);
  // Saved: the form stays locked until the saved request opens.
  const [savedHref, setSavedHref] = useState<string | null>(null);
  const [stuck, setStuck] = useState(false);
  const locked = unconfirmed !== null || savedHref !== null;
  const searchTimers = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
  const searchSeq = useRef<Record<number, number>>({});
  const blurTimers = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
  const [details, setDetails] = useState<Record<number, { open: boolean; filled: number }>>({});
  // Material, Purchase Qty, Action (+ price, price basis and total for a
  // price-permitted viewer).
  const colCount = canEnterPrices ? 6 : 3;

  function addRow() {
    if (rowSlots.length >= MAX_ITEM_ROWS) return;
    const nextSlot = (rowSlots.length ? Math.max(...rowSlots) : -1) + 1;
    setRowSlots((prev) => [...prev, nextSlot]);
    setRows((prev) => ({ ...prev, [nextSlot]: emptyRow() }));
    setDetails((prev) => ({ ...prev, [nextSlot]: CLOSED_DETAILS }));
  }

  function removeRow(slot: number) {
    // Task 1: never remove the last remaining row.
    if (rowSlots.length <= 1) return;
    setRowSlots((prev) => prev.filter((s) => s !== slot));
  }

  function updateRow(slot: number, patch: Partial<RowUi>) {
    setRows((prev) => ({ ...prev, [slot]: { ...(prev[slot] ?? emptyRow()), ...patch } }));
    // A row error is stale as soon as a row is edited; re-checked on submit.
    setErrors((prev) => (prev.items ? { ...prev, items: "" } : prev));
  }

  // Same debounce + stale-response guard as the New Job Card wizard's
  // Required Materials search.
  function handleMaterialNameChange(slot: number, value: string) {
    // Editing the name always unlinks the row: it is a New Material Request
    // again until a suggestion is selected.
    updateRow(slot, { materialName: value, existing: null, showSuggestions: true });

    if (searchTimers.current[slot]) clearTimeout(searchTimers.current[slot]);
    const seq = (searchSeq.current[slot] ?? 0) + 1;
    searchSeq.current[slot] = seq;

    const trimmed = value.trim();
    if (trimmed.length < 2) {
      updateRow(slot, { suggestions: [], loading: false, searched: false });
      return;
    }

    updateRow(slot, { loading: true });
    searchTimers.current[slot] = setTimeout(async () => {
      try {
        const results = await searchInventoryMaterialsForRequestAction(trimmed);
        if (searchSeq.current[slot] !== seq) return;
        updateRow(slot, { suggestions: results, loading: false, searched: true });
      } catch {
        if (searchSeq.current[slot] !== seq) return;
        updateRow(slot, { suggestions: [], loading: false, searched: true });
      }
    }, SEARCH_DEBOUNCE_MS);
  }

  function handleSelectSuggestion(slot: number, match: MaterialsRequestInventoryMatch) {
    if (searchTimers.current[slot]) clearTimeout(searchTimers.current[slot]);
    searchSeq.current[slot] = (searchSeq.current[slot] ?? 0) + 1;
    // Units come from the material's Inventory setup (rowUnits).
    updateRow(slot, {
      materialName: match.display_name,
      existing: match,
      unlinkedOverride: false,
      suggestions: [],
      showSuggestions: false,
      loading: false,
      searched: false
    });
  }

  // Opening or closing the list is not an edit, so it keeps a row error that
  // Submit has just shown (the list closes a moment after Submit is pressed).
  function setSuggestionsShown(slot: number, show: boolean) {
    setRows((prev) => ({ ...prev, [slot]: { ...(prev[slot] ?? emptyRow()), showSuggestions: show } }));
  }

  function handleNameBlur(slot: number) {
    // Delayed so a click on a suggestion registers before the list closes.
    blurTimers.current[slot] = setTimeout(() => setSuggestionsShown(slot, false), 150);
  }

  function handleNameFocus(slot: number) {
    if (blurTimers.current[slot]) clearTimeout(blurTimers.current[slot]);
    setSuggestionsShown(slot, true);
  }

  // Live preview only — the saved figures are derived again server-side
  // with the same computeRequestLine(), from the Inventory unit setup.
  function computePreview(row: RowUi) {
    const { purchaseUnit, stockUnit, conversion } = rowUnits(row);
    const price = row.unitPrice.trim() ? Number(row.unitPrice) : null;
    const figures = computeRequestLine({
      purchaseQty: Number(row.purchaseQty) || 0,
      purchaseUnit,
      stockUnit,
      conversion,
      price,
      basis: row.priceBasis
    });
    // With one unit there is only one basis; "per purchase unit" and "per
    // stock unit" mean the same thing, so it is purchase_unit automatically.
    // With two units it stays null (no total) until the user picks one.
    const basis: PriceBasis | null = figures.unitsDiffer ? row.priceBasis : "purchase_unit";
    const total = basis === null ? null : figures.total;
    const largeTotal = basis !== null && isLargeEstimatedTotal(total, price);
    const largeTotalAcked = largeTotal && row.largeTotalAckKey === largeTotalAckKey(price!, basis!, total!);
    const figures3 = `${row.purchaseQty}|${row.unitPrice}|${basis}|${row.poTotal}|${purchaseUnit}`;
    const chosen = row.totalChoice?.for === figures3 ? row.totalChoice.value : null;
    // null while no PO total is typed or the price basis is still open.
    const po =
      row.poTotal.trim() === "" || (price !== null && basis === null)
        ? null
        : resolvePurchaseCost({
            quantity: row.purchaseQty,
            unitPrice: row.unitPrice,
            printedTotal: row.poTotal,
            choice: chosen,
            conversion: figures.unitsDiffer ? String(figures.conversion ?? "") : "",
            priceBasis: basis ?? undefined
          });
    // Both amounts, while they differ.
    const poAmounts = !po
      ? null
      : !po.ok
        ? po.amounts ?? null
        : po.cost.calculatedTotal !== null && po.cost.calculatedTotal !== po.cost.printedTotal
          ? { calculated: po.cost.calculatedTotal, printed: po.cost.printedTotal! }
          : null;
    const usable = Boolean(row.existing) || (row.unlinkedOverride && purchaseUnit !== "");
    return {
      ...figures,
      total,
      qty: Number(row.purchaseQty) || 0,
      purchaseUnit,
      stockUnit,
      price,
      basis,
      largeTotal,
      largeTotalAcked,
      po,
      poAmounts,
      poKey: figures3,
      poChosen: chosen,
      usable
    };
  }

  function validate(): boolean {
    const errs: Record<string, string> = {};

    const form = formRef.current;
    if (form && !String(new FormData(form).get("purpose") ?? "").trim()) {
      errs.purpose = "Purpose / reason is required.";
    }

    let hasItem = false;
    for (const slot of rowSlots) {
      const row = rows[slot] ?? emptyRow();
      if (!row.materialName.trim()) continue;
      hasItem = true;
      const preview = computePreview(row);
      if (!row.existing && !row.unlinkedOverride) {
        errs.items = `"${row.materialName.trim()}" is not in Inventory. Add this material in Inventory first, then create the request.`;
      } else if (!(Number(row.purchaseQty) > 0)) {
        errs.items = "Enter requested purchase quantity.";
      } else if (!preview.usable) {
        errs.items = "Select purchase unit.";
      } else if (canEnterPrices && preview.price !== null && !(preview.price >= 0)) {
        errs.items = "Estimated price must be 0 or greater.";
      } else if (canEnterPrices && preview.price !== null && preview.basis === null) {
        errs.items = `Select whether the price is for 1 ${preview.purchaseUnit} or 1 ${preview.stockUnit}.`;
      } else if (canEnterPrices && preview.poAmounts && preview.poChosen === null) {
        errs.items = `Choose which total is correct for "${row.materialName.trim()}": the PO total or the calculated total.`;
      } else if (canEnterPrices && preview.po && !preview.po.ok) {
        errs.items = `${row.materialName.trim()}: ${preview.po.error}`;
      } else if (canEnterPrices && preview.largeTotal && !preview.largeTotalAcked) {
        errs.items = `Estimated total is ${formatKwd(preview.total!)} KWD. Please confirm the price basis is correct.`;
      }
      if (errs.items) break;
    }
    if (!hasItem) errs.items = "At least one item is required.";

    setErrors(errs);
    return Object.keys(errs).length === 0;
  }

  // Brings the first problem into view: the action bar is always visible, so
  // Submit can be pressed with the message scrolled out of sight.
  function showFirstProblem() {
    setTimeout(() => formRef.current?.querySelector("[data-form-problem]")?.scrollIntoView({ block: "center" }), 0);
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    // Sent by hand so a refused save does not reset the other fields.
    e.preventDefault();
    if (sending.current || savedHref) return;
    if (unconfirmed) return send(unconfirmed);
    if (!validate()) {
      showFirstProblem();
      return;
    }
    const formData = new FormData(e.currentTarget);
    submissionId.current ??= newSubmissionId();
    formData.set("submission_id", submissionId.current);
    send(formData);
  }

  function send(formData: FormData) {
    sending.current = true;
    setSaveProblem(null);
    startSubmit(async () => {
      try {
        const result = await createGeneralInventoryRequestAction(formData);
        setUnconfirmed(null);
        if (result.ok) {
          setSavedHref(result.href);
          setTimeout(() => setStuck(true), 5000);
          router.push(result.href);
          return;
        }
        if (result.pricesRefused) setPriceRefused(result.error);
        else setSaveProblem(result.error);
      } catch (error) {
        unstable_rethrow(error);
        setUnconfirmed(formData);
      } finally {
        sending.current = false;
      }
      showFirstProblem();
    });
  }

  return (
    <div className={modalMode ? "flex min-h-0 flex-1 flex-col" : ""}>
      <form ref={formRef} onSubmit={handleSubmit} className={modalMode ? "flex min-h-0 flex-1 flex-col" : ""}>
        {/* In the popup only this part scrolls; the action bar stays below it. */}
        <div inert={locked} className={modalMode ? "min-h-0 flex-1 overflow-y-auto px-6 py-4" : "pb-28 sm:pb-20 [&_a]:scroll-mb-28 [&_button]:scroll-mb-28 [&_input]:scroll-mb-28 [&_select]:scroll-mb-28"}>
          {errorMessage && (
            <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {errorMessage}
            </div>
          )}
          {presetMaterial && (
            <>
              <input type="hidden" name="preset_material_key" value={presetMaterial.key} />
              <div role="note" className="mb-4 rounded-md border border-[#BFDBFE] bg-[#EFF6FF] px-4 py-3 text-sm text-[#1E3A8A]">
                <p className="font-bold">Requesting {presetMaterial.display_name}</p>
                <p className="mt-0.5">
                  Enter the quantity{canEnterPrices ? " and price" : ""}, then submit.
                  {canReceive ? " If it has arrived, you can record the delivery next." : ""}
                </p>
              </div>
            </>
          )}

          <div className="rounded-lg border border-[#E5E7EB] bg-white p-4 shadow-sm">
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
              <h2 className="text-base font-bold text-[#111827]">Request details</h2>
              <p className="text-sm text-[#4B5563]">
                Requested by <span className="font-semibold text-[#111827]">{requesterName ?? "Current user"}</span>
                <span className="mx-2 text-[#9CA3AF]" aria-hidden="true">·</span>
                Request date <span className="font-semibold text-[#111827]">{requestedDateLabel}</span>
              </p>
            </div>
            <div className="grid gap-x-4 gap-y-3 sm:grid-cols-3 lg:grid-cols-[2fr_1fr_1fr_1.5fr]">
              <label className="block sm:col-span-3 lg:col-span-1">
                <span className="block text-sm font-semibold text-[#111827]">
                  Purpose / reason <span className="ml-0.5 text-[#ED1C24]">*</span>
                </span>
                <input name="purpose" className={inp} placeholder="e.g. Stock replenishment" />
                {errors.purpose && <p data-form-problem className="mt-1 text-xs text-[#DC2626]">{errors.purpose}</p>}
              </label>
              <label className="block">
                <span className="block text-sm font-semibold text-[#111827]">
                  Department <span className="text-xs font-normal text-[#6B7280]">optional</span>
                </span>
                <input name="department" className={inp} placeholder="e.g. Maintenance" />
              </label>
              <label className="block">
                <span className="block text-sm font-semibold text-[#111827]">
                  Location <span className="text-xs font-normal text-[#6B7280]">optional</span>
                </span>
                <input name="location" className={inp} placeholder="e.g. Main Store" />
              </label>
              <label className="block">
                <span className="block text-sm font-semibold text-[#111827]">
                  Remarks <span className="text-xs font-normal text-[#6B7280]">optional</span>
                </span>
                <input name="remarks" className={inp} placeholder="General notes for this request…" />
              </label>
            </div>
          </div>

          <div className="mt-4 rounded-lg border border-[#E5E7EB] bg-white p-4 shadow-sm">
            <div className="mb-3">
              <h2 className="text-base font-bold text-[#111827]">Material items</h2>
              <p className="mt-0.5 text-xs text-[#4B5563]">
                Type a material name and pick it from the Inventory list. A material that is not in Inventory must be added there
                first.
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className={cn("w-full table-fixed border-collapse text-sm", canEnterPrices ? "min-w-[960px]" : "min-w-[560px]")}>
                <colgroup>
                  <col />
                  <col className={canEnterPrices ? "w-[16%]" : "w-[30%]"} />
                  {canEnterPrices && <col className="w-[14%]" />}
                  {canEnterPrices && <col className="w-[18%]" />}
                  {canEnterPrices && <col className="w-[13%]" />}
                  <col className="w-16" />
                </colgroup>
                <thead>
                  <tr className="bg-[#F3F4F6] text-left text-[14px] font-bold leading-[15px] tracking-tight text-[#1F2937]">
                    <th scope="col" className="border border-[#E5E7EB] py-2 pl-3 pr-1">Material Name</th>
                    <th scope="col" className="border border-[#E5E7EB] py-2 pl-3 pr-1">Requested Purchase Qty</th>
                    {canEnterPrices && <th scope="col" className="border border-[#E5E7EB] py-2 pl-3 pr-1">Estimated Price (KWD)</th>}
                    {canEnterPrices && <th scope="col" className="border border-[#E5E7EB] py-2 pl-3 pr-1">Price Basis</th>}
                    {canEnterPrices && <th scope="col" className="border border-[#E5E7EB] py-2 pl-1 pr-3 text-right">Estimated Total (KWD)</th>}
                    <th scope="col" className="border border-[#E5E7EB] px-2 py-2 text-center">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {/* slot identifies a row while the form is open and can pass 7 after a
                      remove and add; the server reads rows 0-7 only. So the submitted
                      names use the row's position, never its slot. */}
                  {rowSlots.map((slot, position) => {
                    const row = rows[slot] ?? emptyRow();
                    const preview = computePreview(row);
                    const hasName = row.materialName.trim().length > 0;
                    const listOpen = row.showSuggestions && !row.existing && row.materialName.trim().length >= 2;
                    const more = details[slot] ?? CLOSED_DETAILS;
                    const itemLabel = `item ${position + 1}`;
                    return (
                      <Fragment key={slot}>
                        <tr className={position > 0 ? "border-t-2 border-t-[#9CA3AF]" : undefined}>
                          <td className={cell}>
                            <input type="hidden" name={`material_key_${position}`} value={row.existing?.key ?? ""} />
                            <input
                              id={`gir-material-${slot}`}
                              name={`material_name_${position}`}
                              value={row.materialName}
                              onChange={(e) => handleMaterialNameChange(slot, e.target.value)}
                              onFocus={() => handleNameFocus(slot)}
                              onBlur={() => handleNameBlur(slot)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape" && listOpen) {
                                  e.stopPropagation();
                                  setSuggestionsShown(slot, false);
                                }
                              }}
                              autoComplete="off"
                              role="combobox"
                              aria-expanded={listOpen}
                              aria-controls={`gir-suggestions-${slot}`}
                              aria-autocomplete="list"
                              aria-label={`Material name, ${itemLabel}`}
                              className={cellInput}
                              placeholder="Name, part no. or SS Rec. Code"
                            />
                            {row.existing && (
                              <div className="px-2.5 text-xs text-[#4B5563] [&>p]:py-0.5">
                                <FullNameWhenCut inputId={`gir-material-${slot}`} name={row.materialName} />
                                {materialCodes(row.existing) && <p className="break-words">{materialCodes(row.existing)}</p>}
                              </div>
                            )}
                          </td>
                          <td className={cell}>
                            <div className="flex items-center">
                              <input
                                name={`quantity_${position}`}
                                type="number"
                                step="0.01"
                                min="0"
                                inputMode="decimal"
                                placeholder="e.g. 1"
                                value={row.purchaseQty}
                                onChange={(e) => updateRow(slot, { purchaseQty: e.target.value })}
                                aria-label={`Requested purchase quantity, ${itemLabel}`}
                                aria-describedby={row.existing ? `gir-unit-${slot}` : undefined}
                                className={cn(cellInput, "min-w-0 flex-1")}
                              />
                              {/* Purchase Unit comes from the material's Inventory
                                  setup (read-only); only a Manager override row
                                  for a material not in Inventory picks one. */}
                              {row.existing && (
                                <span id={`gir-unit-${slot}`} className="max-w-[50%] break-words px-2 text-sm font-bold text-[#111827]">
                                  {preview.purchaseUnit}
                                </span>
                              )}
                            </div>
                            {!row.existing && row.unlinkedOverride && (
                              <>
                                <select
                                  value={row.unlinkedUnit}
                                  onChange={(e) => updateRow(slot, { unlinkedUnit: e.target.value })}
                                  aria-label={`Unit, ${itemLabel}`}
                                  className={cn(cellSelect, "mt-1")}
                                >
                                  {unitOptionList().map((u) => (
                                    <option key={u} value={u}>
                                      {unitLabel(u)}
                                    </option>
                                  ))}
                                </select>
                                {row.unlinkedUnit === CUSTOM_UNIT_VALUE && (
                                  <input
                                    value={row.customUnlinkedUnit}
                                    onChange={(e) => updateRow(slot, { customUnlinkedUnit: e.target.value })}
                                    placeholder="e.g. Bundle"
                                    aria-label={`Custom unit, ${itemLabel}`}
                                    className={subInput}
                                  />
                                )}
                              </>
                            )}
                            {/* What the server reads; it re-takes the units from
                                Inventory for a linked material. */}
                            <input type="hidden" name={`purchase_unit_${position}`} value={preview.purchaseUnit} />
                            <input type="hidden" name={`unit_${position}`} value={preview.stockUnit} />
                            {preview.unitsDiffer && preview.conversion !== null && (
                              <input type="hidden" name={`conversion_quantity_${position}`} value={preview.conversion} />
                            )}
                            {!row.existing && row.unlinkedOverride && (
                              <input type="hidden" name={`unlinked_override_${position}`} value="1" />
                            )}
                          </td>
                          {canEnterPrices && (
                            <td className={cell}>
                              <input
                                name={`unit_price_${position}`}
                                type="number"
                                step="0.001"
                                min="0"
                                inputMode="decimal"
                                placeholder="0.000"
                                value={row.unitPrice}
                                onChange={(e) => updateRow(slot, { unitPrice: e.target.value })}
                                aria-label={`Estimated price, ${itemLabel}`}
                                className={cellInput}
                              />
                            </td>
                          )}
                          {canEnterPrices && (
                            <td className={cn(cell, "[&_[role=radiogroup]]:flex-wrap")}>
                              <PriceBasisField
                                name={`price_basis_${position}`}
                                purchaseUnit={preview.purchaseUnit}
                                stockUnit={preview.stockUnit}
                                unitsDiffer={preview.unitsDiffer}
                                value={preview.basis}
                                onChange={(basis) => updateRow(slot, { priceBasis: basis })}
                                needsChoice={preview.price !== null && preview.basis === null}
                                label={`Price basis, ${itemLabel}`}
                              />
                            </td>
                          )}
                          {canEnterPrices && (
                            <td className="border border-[#E5E7EB] px-3 py-2 text-right align-top text-sm font-semibold tabular-nums text-[#111827]">
                              {preview.total !== null ? (
                                formatKwd(preview.total)
                              ) : preview.price === null && preview.po?.ok ? (
                                <>
                                  {formatKwd(preview.po.cost.printedTotal!)}
                                  <span className="block text-xs font-normal text-[#4B5563]">PO total</span>
                                </>
                              ) : (
                                <span className="text-xs text-[#4B5563]">{preview.price === null ? "Not priced yet" : "Choose price basis"}</span>
                              )}
                            </td>
                          )}
                          <td className="border border-[#E5E7EB] p-0.5 text-center align-top">
                            <button
                              type="button"
                              onClick={() => removeRow(slot)}
                              disabled={rowSlots.length <= 1}
                              aria-label={`Remove ${itemLabel}${hasName ? `: ${row.materialName.trim()}` : ""}`}
                              title={rowSlots.length <= 1 ? "At least one row is required" : "Remove row"}
                              className="focus-ring inline-flex h-8 w-8 items-center justify-center rounded-md text-[#DC2626] hover:bg-red-50 disabled:cursor-not-allowed disabled:text-[#D1D5DB] disabled:hover:bg-transparent"
                            >
                              <X className="h-4 w-4" aria-hidden="true" />
                            </button>
                          </td>
                        </tr>

                        {/* Suggestions open as a row directly under the item, so the
                            table's horizontal scroll never clips them. */}
                        {listOpen && (
                          <tr>
                            <td colSpan={colCount} className="border border-[#E5E7EB] bg-white p-0">
                              <div id={`gir-suggestions-${slot}`} role="listbox" className="max-h-56 overflow-y-auto">
                                {row.loading && <p className="px-3 py-2 text-xs text-[#4B5563]">Searching inventory…</p>}
                                {!row.loading &&
                                  row.suggestions.map((match) => (
                                    <button
                                      key={`${match.key}|${match.unit}`}
                                      type="button"
                                      role="option"
                                      aria-selected={false}
                                      // onMouseDown so the selection lands before the input's blur closes the list.
                                      onMouseDown={(e) => {
                                        e.preventDefault();
                                        handleSelectSuggestion(slot, match);
                                      }}
                                      className="flex min-h-[44px] w-full items-center gap-x-4 border-b border-[#F3F4F6] px-3 py-1.5 text-left last:border-b-0 hover:bg-red-50 focus:bg-red-50 focus:outline-none"
                                    >
                                      <span className="min-w-0 flex-1">
                                        <span className="block break-words text-sm font-semibold text-[#111827]">{match.display_name}</span>
                                        <span className="block break-words text-xs text-[#4B5563]">
                                          {[
                                            materialCodes(match),
                                            match.purchase_unit && match.conversion_quantity !== null
                                              ? `Bought by ${match.purchase_unit} (1 ${match.purchase_unit} = ${fmtQty(match.conversion_quantity)} ${match.unit})`
                                              : `Bought by ${match.purchase_unit ?? match.unit}`
                                          ]
                                            .filter(Boolean)
                                            .join(" · ")}
                                        </span>
                                      </span>
                                      <span className="shrink-0 text-right text-xs font-semibold tabular-nums text-[#111827]">
                                        Balance {fmtQty(match.balance)} {match.unit}
                                      </span>
                                      <span className="w-28 shrink-0">
                                        <StatusBadge
                                          label={stockStatusLabel(match.stock_status)}
                                          tone={stockStatusTone(match.stock_status)}
                                        />
                                      </span>
                                    </button>
                                  ))}
                                {!row.loading && row.searched && row.suggestions.length === 0 && (
                                  <p className="px-3 py-2 text-xs text-[#4B5563]">No matching inventory material.</p>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}

                        {/* Stock and price summary, warnings and More details, under the item. */}
                        <tr>
                          <td colSpan={colCount} className="border border-[#E5E7EB] bg-[#FAFAFA] px-2 py-1">
                            {hasName && !row.existing && (
                              <div role="alert" className="my-1 rounded-md border border-amber-400 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                                  <p className="min-w-[260px] flex-1">
                                    <span className="font-black">Material not found in Inventory.</span> Add it first (opens in a new tab, this
                                    request is kept), then search again.
                                  </p>
                                  <a
                                    href="/store/offline-inventory/add-material"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex min-h-9 items-center rounded-md bg-[#ED1C24] px-4 py-1.5 text-sm font-bold text-white hover:bg-[#c8181e]"
                                  >
                                    Add New Material
                                  </a>
                                  <button
                                    type="button"
                                    onClick={() => handleMaterialNameChange(slot, row.materialName)}
                                    className="inline-flex min-h-9 items-center rounded-md border border-amber-400 bg-white px-4 py-1.5 text-sm font-bold text-amber-900 hover:bg-amber-100"
                                  >
                                    Search again
                                  </button>
                                </div>
                                {canRequestUnlinked && (
                                  <label className="mt-2 flex items-center gap-2 border-t border-amber-200 pt-2 text-xs font-semibold">
                                    <input
                                      type="checkbox"
                                      checked={row.unlinkedOverride}
                                      onChange={(e) => updateRow(slot, { unlinkedOverride: e.target.checked })}
                                      className="h-4 w-4 accent-[#ED1C24]"
                                    />
                                    Manager override: request without an Inventory link (one unit, no conversion). Use only for
                                    emergencies.
                                  </label>
                                )}
                              </div>
                            )}
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1.5 text-xs text-[#4B5563]">
                              {row.existing && (
                                <>
                                  <StatusBadge label="Existing Inventory" tone="green" />
                                  <span className="text-[#111827]">
                                    Current balance:{" "}
                                    <span className="font-bold tabular-nums">
                                      {fmtQty(row.existing.balance)} {row.existing.unit}
                                    </span>
                                  </span>
                                  <StatusBadge
                                    label={stockStatusLabel(row.existing.stock_status)}
                                    tone={stockStatusTone(row.existing.stock_status)}
                                  />
                                </>
                              )}
                              {!row.existing && row.unlinkedOverride && (
                                <span>Not linked to Inventory — the material is registered when it is received.</span>
                              )}
                              <button
                                type="button"
                                onClick={() => setDetails((prev) => ({ ...prev, [slot]: { ...more, open: !more.open } }))}
                                aria-expanded={more.open}
                                aria-controls={`gir-details-${slot}`}
                                aria-label={`More details, ${itemLabel}${more.filled ? `, ${more.filled} filled` : ""}`}
                                className="focus-ring ml-auto inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 font-semibold text-[#111827] hover:bg-[#F3F4F6]"
                              >
                                <ChevronRight className={cn("h-4 w-4 transition-transform motion-reduce:transition-none", more.open && "rotate-90")} aria-hidden="true" />
                                More details{more.filled > 0 && <span className="font-normal text-[#4B5563]">({more.filled} filled)</span>}
                              </button>
                              {row.existing && (
                                <a
                                  href={`/store/offline-inventory?material=${encodeURIComponent(row.existing.key)}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="px-1.5 font-semibold text-[#2563EB] hover:underline"
                                >
                                  Edit units in Inventory
                                </a>
                              )}
                            </div>
                            {row.existing && (
                              <div data-item-summary className="flex flex-wrap items-start gap-x-4 gap-y-1 px-1.5 pb-1 text-sm text-[#111827]">
                                <div className="w-28 break-words">
                                  <span className={miniLabel}>Purchase Unit</span>
                                  <p className="font-semibold">{preview.purchaseUnit}</p>
                                </div>
                                <div className="w-24 break-words">
                                  <span className={miniLabel}>Stock Unit</span>
                                  <p className="font-semibold">{preview.stockUnit}</p>
                                </div>
                                <div className="w-52 break-words">
                                  <span className={miniLabel}>Conversion</span>
                                  <p className="font-semibold">
                                    {!preview.unitsDiffer
                                      ? "Same unit"
                                      : preview.conversion !== null
                                        ? `1 ${preview.purchaseUnit} = ${fmtQty(preview.conversion)} ${preview.stockUnit}`
                                        : "Not set in Inventory"}
                                  </p>
                                </div>
                                <div className="w-40 break-words">
                                  <span className={miniLabel}>Quantity to receive</span>
                                  <p className="font-bold tabular-nums">
                                    {preview.stockQty !== null && preview.qty > 0 ? `${fmtQty(preview.stockQty)} ${preview.stockUnit}` : "—"}
                                  </p>
                                </div>
                                {canEnterPrices && (
                                  <div className="ml-auto text-right">
                                    <span className={miniLabel}>Price breakdown</span>
                                    <p className="font-semibold tabular-nums">
                                      {preview.price === null
                                        ? "Not priced yet"
                                        : preview.basis === null
                                          ? "Choose price basis"
                                          : preview.total === null || !(preview.qty > 0)
                                            ? "—"
                                            : `${
                                                preview.basis === "stock_unit"
                                                  ? `${fmtQty(preview.stockQty ?? 0)} ${preview.stockUnit}`
                                                  : `${fmtQty(preview.qty)} ${preview.purchaseUnit}`
                                              } × ${priceForUnit(preview.price, basisUnit(preview.basis, preview.purchaseUnit, preview.stockUnit))} = ${formatKwd(preview.total)} KWD`}
                                    </p>
                                  </div>
                                )}
                              </div>
                            )}
                            {canEnterPrices && (row.existing || row.unlinkedOverride) && (
                              <div data-po-total className="px-1.5 pb-1 text-sm text-[#111827]">
                                <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
                                  {preview.po?.ok && preview.po.cost.confirmedTotal !== null && (
                                    <p role="status" className="mr-auto font-semibold tabular-nums">
                                      Order total: {formatKwd(preview.po.cost.confirmedTotal)} KWD
                                    </p>
                                  )}
                                  <label htmlFor={`gir-po-total-${slot}`} className="font-semibold">
                                    Total for this item on the PO (KWD) <span className="text-xs font-normal text-[#4B5563]">Optional</span>
                                  </label>
                                  <input
                                    id={`gir-po-total-${slot}`}
                                    name={`printed_total_${position}`}
                                    type="number"
                                    step="0.001"
                                    min="0"
                                    inputMode="decimal"
                                    value={row.poTotal}
                                    onChange={(e) => updateRow(slot, { poTotal: e.target.value })}
                                    aria-label={`Total for this item on the PO in KWD, ${itemLabel}`}
                                    className={cn(cellInput, "w-36 text-right tabular-nums")}
                                  />
                                  <input type="hidden" name={`amount_choice_${position}`} value={preview.poAmounts ? preview.poChosen ?? "" : ""} />
                                </div>
                                {preview.poAmounts && (
                                  <fieldset
                                    data-totals-differ
                                    className={cn(
                                      "mt-1 rounded-md bg-amber-50 px-3 py-1.5 text-amber-900",
                                      preview.poChosen === null ? "border-2 border-amber-400" : "border border-amber-300"
                                    )}
                                  >
                                    <legend className="sr-only">Correct total, {itemLabel}</legend>
                                    <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                                      <p className="font-bold">The totals differ. Which one is correct?</p>
                                      {(
                                        [
                                          ["printed", `PO total: ${formatKwd(preview.poAmounts.printed)} KWD`],
                                          ["calculated", `Calculated total: ${formatKwd(preview.poAmounts.calculated)} KWD`]
                                        ] as const
                                      ).map(([value, label]) => (
                                        <label key={value} className="flex min-h-9 items-center gap-2 font-semibold tabular-nums">
                                          <input
                                            type="radio"
                                            checked={preview.poChosen === value}
                                            onChange={() => updateRow(slot, { totalChoice: { for: preview.poKey, value } })}
                                            className="h-4 w-4 accent-[#ED1C24]"
                                          />
                                          {label}
                                        </label>
                                      ))}
                                    </div>
                                  </fieldset>
                                )}
                              </div>
                            )}
                            {/* Hidden, never removed: a closed row still submits its values. */}
                            <div
                              id={`gir-details-${slot}`}
                              hidden={!more.open}
                              onChange={(e) => {
                                const filled = [...e.currentTarget.querySelectorAll("input")].filter((i) => i.value.trim()).length;
                                setDetails((prev) => ({ ...prev, [slot]: { ...more, filled } }));
                              }}
                            >
                              <div className="grid grid-cols-[2fr_1fr_1.5fr] gap-3 px-1.5 pb-2 pt-1">
                                <label className="block">
                                  <span className={miniLabel}>Description / Specification</span>
                                  <input
                                    name={`description_${position}`}
                                    aria-label={`Description / specification, ${itemLabel}`}
                                    className={cn(cellInput, "mt-1")}
                                    placeholder="brand, size, specification"
                                  />
                                </label>
                                <label className="block">
                                  <span className={miniLabel}>Supplier</span>
                                  <input
                                    name={`supplier_${position}`}
                                    aria-label={`Supplier, ${itemLabel}`}
                                    className={cn(cellInput, "mt-1")}
                                    placeholder="optional"
                                  />
                                </label>
                                <label className="block">
                                  <span className={miniLabel}>Remarks / Note</span>
                                  <input
                                    name={`remarks_${position}`}
                                    aria-label={`Remarks / note, ${itemLabel}`}
                                    className={cn(cellInput, "mt-1")}
                                    placeholder="optional"
                                  />
                                </label>
                              </div>
                            </div>
                            {canEnterPrices && (row.existing || row.unlinkedOverride) && (
                              <PriceBasisWarnings
                                purchaseUnit={preview.purchaseUnit}
                                stockUnit={preview.stockUnit}
                                unitsDiffer={preview.unitsDiffer}
                                conversion={preview.conversion}
                                price={preview.price}
                                basis={preview.basis}
                                total={preview.total}
                                largeTotal={preview.largeTotal}
                                acknowledged={preview.largeTotalAcked}
                                onAcknowledge={(checked) =>
                                  updateRow(slot, {
                                    largeTotalAckKey:
                                      checked && preview.basis && preview.total !== null && preview.price !== null
                                        ? largeTotalAckKey(preview.price, preview.basis, preview.total)
                                        : null
                                  })
                                }
                              />
                            )}
                          </td>
                        </tr>
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {errors.items && <p data-form-problem className="mt-2 text-xs text-[#DC2626]">{errors.items}</p>}

            {rowSlots.length < MAX_ITEM_ROWS && (
              <button
                type="button"
                onClick={addRow}
                className="focus-ring mt-3 inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-3 py-1.5 text-xs font-semibold text-[#4B5563] hover:bg-[#F3F4F6]"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Add another material
              </button>
            )}

            <p className="mt-3 text-xs text-[#6B7280]">
              Units and conversion come from Inventory Control.
              {canEnterPrices &&
                " Estimated total = purchase quantity × price for 1 purchase unit, or quantity to receive × price for 1 stock unit. A large total must be confirmed before submit."}
            </p>
          </div>

          {saveProblem && (
            <p role="alert" data-form-problem className="mt-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">
              {saveProblem} The request was not saved. Your entries are kept.
            </p>
          )}
          {priceRefused && (
            <p role="alert" data-form-problem className="mt-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">
              {priceRefused} The request was not saved. You can still submit it without prices.
            </p>
          )}
        </div>

        {/* Always visible: below the scrolling part in the popup; on the page it
            is fixed at the bottom, beside the sidebar and above the phone
            navigation bar (the space it covers is reserved above). */}
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[#E5E7EB] bg-white py-3",
            modalMode
              ? "shrink-0 rounded-b-xl px-6"
              : "fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-10 px-4 lg:bottom-0 lg:left-64 lg:px-6"
          )}
        >
          {unconfirmed && !submitting && (
            <p role="alert" className="order-first w-full text-sm font-semibold text-[#B91C1C]">
              No answer from the server, so it is not clear whether the request was saved. Press Try Again: it is never created twice.
            </p>
          )}
          {stuck && savedHref && (
            <p role="status" className="order-first w-full text-sm font-semibold text-green-800">
              The request is saved. The next screen did not open.{" "}
              <a href={savedHref} className="font-bold underline">Open the request</a>
            </p>
          )}
          {modalMode && (
            <button
              type="button"
              onClick={() => modal?.requestClose()}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] bg-white px-4 py-2 text-sm font-semibold text-[#ED1C24] shadow-sm transition hover:bg-red-50"
            >
              Cancel
            </button>
          )}
          <p className="order-first w-full text-sm text-[#4B5563] sm:order-none sm:ml-auto sm:w-auto">
            Stock increases only when you confirm receipt.
          </p>
          <button
            type="submit"
            disabled={submitting || savedHref !== null}
            className="focus-ring inline-flex items-center gap-1.5 rounded-md bg-[#ED1C24] px-5 py-2.5 text-sm font-bold text-white transition hover:bg-[#c8181e] disabled:opacity-60"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {submitting ? "Submitting…" : unconfirmed ? "Try Again" : "Submit Materials Request"}
          </button>
        </div>
      </form>
    </div>
  );
}
