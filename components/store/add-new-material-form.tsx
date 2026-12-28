"use client";

import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { AlertCircle, ArrowLeft, ChevronDown, Loader2 } from "lucide-react";

import {
  addNewMaterialAction,
  findExistingMaterialsAction,
  startExistingMaterialDeliveryAction,
  type ExistingMaterialMatch,
  type OfflineMovementState,
  type StartDeliveryState,
} from "@/app/actions/offline-inventory";
import {
  MATERIAL_CATEGORIES,
  ADD_NEW_CATEGORY_VALUE,
  inputCls as inp,
  labelCls as lbl,
} from "@/components/store/offline-inventory-types";
import { GENERAL_INVENTORY_UNIT_OPTIONS, CUSTOM_UNIT_VALUE, DEFAULT_UNIT } from "@/components/store/general-inventory-units";
import { useLargeFormModal } from "@/components/ui/large-form-modal";
import { ITEM_CODE_MAX_LENGTH } from "@/lib/store/material-master-import";
import { cn } from "@/lib/utils";
import { formatKwd, unitPairKey, unitsLookReversed } from "@/lib/materials/request-pricing";
import { resolvePurchaseCost, type AmountChoice } from "@/lib/materials/purchase-cost";
import { priceUnitLabel } from "@/lib/store/stock-unit-label";
import { formatUnitCost } from "@/lib/store/unit-cost-correction";

// Add New Material: one short form, the same in the popup and on its own page.
//
// - Always visible: Item Code, Material Name, Category, Purchase Unit and the
//   three figures of the purchase document. Everything else is under More
//   details. While the name or code is typed, materials already in Inventory
//   are offered, so nothing is added twice.
// - Save Material registers the material with balance 0; a cost is saved as
//   Estimated. Save & Receive also puts the figures on a Materials Request and
//   opens its receipt, where the counted quantity is confirmed.
// - The total is quantity x unit price until the user types the printed one.
//   When the two differ, the user chooses; nothing is overwritten.
// - Stock Unit (posted as inventory_unit) is the Purchase Unit unless "Use a
//   different stock unit" is ticked; then it is a choice that starts blank.
// - Opening stock (Super Admin) is stock already in store that was never
//   recorded: separate fields, never together with purchase figures.
//
// All calculation here is a preview; the server recalculates every figure.

export const ADD_MATERIAL_SUBTITLE = "Register a material once, then receive its deliveries.";

const INVENTORY_HREF = "/store/offline-inventory";
const sectionTitle = "text-sm font-black text-[#111827]";
const optional = <span className="font-normal text-[#6B7280]">Optional</span>;
const star = <span className="text-[#ED1C24]">*</span>;
const field = cn(inp, "min-h-[44px]");
const secondaryBtn =
  "inline-flex min-h-[44px] items-center justify-center rounded-md border border-[#D1D5DB] bg-white px-4 text-sm font-bold text-[#111827] transition hover:bg-gray-50 disabled:opacity-60";

function unitOptionList() {
  return [...GENERAL_INVENTORY_UNIT_OPTIONS, CUSTOM_UNIT_VALUE];
}
function unitLabel(value: string) {
  return value === CUSTOM_UNIT_VALUE ? "OTHER / CUSTOM" : value;
}
function fmt3(n: number): string {
  return Number.isFinite(n) ? n.toFixed(3) : "0.000";
}
// Quantities: up to 3 decimals, no trailing zeros (0, 10, 200, 2.5).
function fmtQty(n: number): string {
  return Number.isFinite(n) ? String(Number(n.toFixed(3))) : "0";
}

const FIGURE_FIELD = { quantity: "nm-order-qty", unitPrice: "nm-unit-price", printedTotal: "nm-order-total", conversion: "nm-conversion-qty" } as const;

export function AddNewMaterialForm({
  modalMode = false,
  canViewCosts = false,
  canEnterCost = false,
  canReceive = false,
  canAddOpeningStock = false,
  categories,
  onOpenExisting,
}: {
  modalMode?: boolean;
  // Cost of opening stock (Super Admin).
  canViewCosts?: boolean;
  // Unit price and total of the purchase (canCorrectInventoryCosts).
  canEnterCost?: boolean;
  // May create a Materials Request and receive it (canStartMaterialReceipt).
  canReceive?: boolean;
  // Super Admin only; the server decides again on every save.
  canAddOpeningStock?: boolean;
  // The shared category list (fixed list plus custom categories in use).
  // Without it, the fixed list.
  categories?: readonly string[];
  // Inventory Control opens Material Details in place; elsewhere it is a link.
  onOpenExisting?: (key: string) => void;
} = {}) {
  const router = useRouter();
  const modal = useLargeFormModal();
  const [state, formAction, isPending] = useActionState<OfflineMovementState, FormData>(addNewMaterialAction, null);
  // Stays locked after a successful save until the next page opens, so a
  // second click never sends a second save.
  const busy = isPending || state?.ok === true;
  const sending = useRef(false);
  const errorRef = useRef<HTMLDivElement>(null);

  const [text, setText] = useState({ name: "", itemCode: "", partNumber: "", ssRecCode: "", location: "", remarks: "" });
  const bind = (key: keyof typeof text) => ({
    value: text[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setText((t) => ({ ...t, [key]: e.target.value })),
    disabled: busy,
  });

  const [category, setCategory] = useState("Other");
  const [newCategoryName, setNewCategoryName] = useState("");
  const isAddingCategory = category === ADD_NEW_CATEGORY_VALUE;

  const [purchaseUnit, setPurchaseUnit] = useState<string>(DEFAULT_UNIT);
  const [customPurchaseUnit, setCustomPurchaseUnit] = useState("");
  const [useConversion, setUseConversion] = useState(false);
  // Starts blank on purpose: never pre-selected once it differs.
  const [inventoryUnit, setInventoryUnit] = useState("");
  const [customInventoryUnit, setCustomInventoryUnit] = useState("");
  const [conversionQty, setConversionQty] = useState("");
  // Set by "Keep as entered" on the reversed-units panel, for that exact pair.
  const [unitsConfirmedKey, setUnitsConfirmedKey] = useState<string | null>(null);

  const [orderQty, setOrderQty] = useState("");
  const [unitPrice, setUnitPrice] = useState("");
  // null = follow quantity x unit price; text = typed from the document.
  const [typedTotal, setTypedTotal] = useState<string | null>(null);
  // The chosen amount, valid only for the exact figures it was chosen for.
  const [choice, setChoice] = useState<{ for: string; value: AmountChoice } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // One id per form: a save sent twice is saved once.
  const [submissionId] = useState(() => crypto.randomUUID());

  const [matches, setMatches] = useState<ExistingMaterialMatch[]>([]);
  const [delivery, setDelivery] = useState<{ key: string; result: Extract<StartDeliveryState, { ok: false }> } | null>(null);
  const [startingKey, setStartingKey] = useState<string | null>(null);

  const [openingStockOn, setOpeningStockOn] = useState(false);
  const [purchaseQty, setPurchaseQty] = useState("");
  const [purchaseUnitCost, setPurchaseUnitCost] = useState("");

  const [moreOpen, setMoreOpen] = useState(false);
  const [minimumStock, setMinimumStock] = useState("");
  const [reorderQty, setReorderQty] = useState("");
  const moreFilled = [text.partNumber, text.location, minimumStock, reorderQty, text.ssRecCode, text.remarks].filter((v) => v.trim() !== "").length;

  const purchaseUnitName = purchaseUnit === CUSTOM_UNIT_VALUE ? customPurchaseUnit.trim() : purchaseUnit;
  // "" while a different stock unit is required but not chosen yet.
  const stockUnitName = useConversion
    ? inventoryUnit === CUSTOM_UNIT_VALUE
      ? customInventoryUnit.trim()
      : inventoryUnit
    : purchaseUnitName;
  const purchaseUnitText = purchaseUnitName || "purchase unit";
  const stockUnitText = stockUnitName || "stock unit";
  const sameUnitChosen =
    useConversion && stockUnitName !== "" && stockUnitName.toLowerCase() === purchaseUnitName.toLowerCase();

  // Likely reversed units ("1 PCS = 9 BOX"): saving is blocked until the
  // user picks Fix automatically or Keep as entered — this setup is what
  // every later Materials Request for the material reads.
  const unitsReversed = useConversion && unitsLookReversed(purchaseUnitName, stockUnitName);
  const unitsConfirmed = unitsReversed && unitsConfirmedKey === unitPairKey(purchaseUnitName, stockUnitName);
  const reversedBlocked = unitsReversed && !unitsConfirmed;

  function fixReversedUnits() {
    // Swap the two units; the conversion stays (1 PCS = 9 BOX -> 1 BOX = 9 PCS).
    setInventoryUnit(purchaseUnit);
    setCustomInventoryUnit(customPurchaseUnit);
    setPurchaseUnit(inventoryUnit);
    setCustomPurchaseUnit(customInventoryUnit);
  }

  const purchaseQtyNum = Number(purchaseQty) || 0;
  const conversionNum = useConversion ? Number(conversionQty) || 0 : 0;
  const conversionFactor = conversionNum > 0 ? conversionNum : 1;
  const purchaseUnitCostNum = purchaseUnitCost.trim() ? Number(purchaseUnitCost) : null;

  const figuresKey = `${orderQty}|${unitPrice}|${typedTotal ?? ""}`;
  const chosen = choice?.for === figuresKey ? choice.value : null;
  const figures = resolvePurchaseCost({
    quantity: orderQty,
    unitPrice,
    printedTotal: typedTotal ?? "",
    choice: chosen,
    conversion: useConversion ? conversionQty : ""
  });
  const autoTotal = figures.ok ? figures.cost.calculatedTotal : figures.amounts?.calculated ?? null;
  const amounts =
    !figures.ok && figures.amounts
      ? figures.amounts
      : figures.ok && figures.cost.calculatedTotal !== null && figures.cost.printedTotal !== null && figures.cost.calculatedTotal !== figures.cost.printedTotal
        ? { calculated: figures.cost.calculatedTotal, printed: figures.cost.printedTotal }
        : null;
  // "KWD per litre"
  const priceUnit = purchaseUnitName ? priceUnitLabel(purchaseUnitName) : "unit";
  const stockPriceUnit = stockUnitName ? priceUnitLabel(stockUnitName) : "stock unit";
  const shownProblem = problem ?? (state?.ok === false ? state.error : null);

  function showProblem(message: string, fieldId?: string) {
    setProblem(message);
    const target = fieldId ? document.getElementById(fieldId) : null;
    if (target) target.focus();
    else requestAnimationFrame(() => errorRef.current?.focus());
  }

  useEffect(() => {
    sending.current = false;
    if (state?.ok) {
      const params = new URLSearchParams({ success: "material-added" });
      if (state.category) params.set("category", state.category);
      router.push(state.receiveHref ?? `${INVENTORY_HREF}?${params}`);
    } else if (state) {
      errorRef.current?.scrollIntoView({ block: "center" });
      errorRef.current?.focus({ preventScroll: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  // Materials already in Inventory with this code or name, while typing.
  const searchSeq = useRef(0);
  const { name: typedName, itemCode: typedCode } = text;
  useEffect(() => {
    const mine = ++searchSeq.current;
    const timer = setTimeout(async () => {
      if (typedName.trim().length < 2 && typedCode.trim().length < 2) {
        setMatches([]);
        return;
      }
      try {
        const found = await findExistingMaterialsAction({ name: typedName, itemCode: typedCode });
        if (mine === searchSeq.current) setMatches(found);
      } catch {
        // The server checks again when the material is saved.
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [typedName, typedCode]);

  // An existing material: put the typed figures on a request and open its receipt.
  async function receiveExisting(key: string, createAnother = false) {
    if (startingKey || busy) return;
    setStartingKey(key);
    setProblem(null);
    try {
      const result = await startExistingMaterialDeliveryAction({
        materialKey: key,
        purchaseUnit: purchaseUnitName,
        figures: { quantity: orderQty, unitPrice, printedTotal: typedTotal ?? "", choice: chosen },
        submissionId,
        createAnother,
      });
      if (result.ok) {
        router.push(result.href);
        return; // stays locked until the next page opens
      }
      setDelivery({ key, result });
    } catch {
      setDelivery({ key, result: { ok: false, error: "Could not reach the server. Try again: nothing is created twice." } });
    }
    setStartingKey(null);
  }

  // Sent by hand instead of <form action>, which would clear the entries when
  // the server refuses the save.
  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending.current || busy || reversedBlocked || startingKey) return;
    const button = (e.nativeEvent as SubmitEvent).submitter;
    const receive = button instanceof HTMLButtonElement && button.value === "receive";
    if (!openingStockOn) {
      if (receive && !orderQty.trim()) return showProblem("Enter the quantity ordered to use Save & Receive.", "nm-order-qty");
      if (!figures.ok) {
        // The two totals are already shown with their question: go there.
        if (figures.field === "choice") {
          setProblem(null);
          document.querySelector<HTMLInputElement>("#nm-amounts input")?.focus();
          return;
        }
        return showProblem(figures.error, FIGURE_FIELD[figures.field]);
      }
    }
    setProblem(null);
    sending.current = true;
    const data = new FormData(e.currentTarget);
    if (receive) data.set("after_save", "receive");
    startTransition(() => formAction(data));
  }

  const cancel = modalMode ? (
    <button type="button" onClick={() => modal?.requestClose()} disabled={busy} className={secondaryBtn}>
      Cancel
    </button>
  ) : (
    <Link href={INVENTORY_HREF} className={secondaryBtn}>
      Cancel
    </Link>
  );

  const existing = problem === null && state?.ok === false ? state.existing : undefined;

  const existingActions = (key: string) => (
    <>
      {onOpenExisting ? (
        <button type="button" onClick={() => onOpenExisting(key)} className={secondaryBtn}>
          Open existing material
        </button>
      ) : (
        <Link href={`${INVENTORY_HREF}?material=${encodeURIComponent(key)}`} className={secondaryBtn}>
          Open existing material
        </Link>
      )}
      {canReceive && !openingStockOn && (
        <button type="button" onClick={() => receiveExisting(key)} disabled={startingKey !== null} className={secondaryBtn}>
          {startingKey === key ? "Opening…" : "Receive this material"}
        </button>
      )}
    </>
  );
  const deliveryNote = (key: string) =>
    delivery?.key === key && (
      <div role="alert" className="mt-2 text-sm text-[#111827]">
        <p className="font-semibold text-[#B91C1C]">{delivery.result.error}</p>
        {delivery.result.openRequests && (
          <div className="mt-2 flex flex-wrap gap-2">
            {delivery.result.openRequests.map((r) => (
              <Link key={r.id} href={r.href} className={secondaryBtn}>
                Receive {r.requestNumber ?? "open request"} ({fmtQty(r.quantity)} {r.unit})
              </Link>
            ))}
            <button type="button" onClick={() => receiveExisting(key, true)} disabled={startingKey !== null} className={secondaryBtn}>
              Create another
            </button>
          </div>
        )}
      </div>
    );

  const formEl = (
    <form
      onSubmit={submit}
      aria-label="Add New Material"
      // A problem inside the closed More details section must be visible
      // before the browser points at it.
      onInvalidCapture={(e) => {
        if (!moreOpen && (e.target as HTMLElement).closest("#nm-more")) flushSync(() => setMoreOpen(true));
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
        {shownProblem && (
          <div
            ref={errorRef}
            tabIndex={-1}
            role="alert"
            className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700 outline-none"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <div className="min-w-0">
              <p className="font-semibold">{shownProblem}</p>
              {existing && (
                <>
                  <p className="mt-1 text-[#111827]">
                    <strong>{existing.name}</strong> · {existing.unit}
                    {existing.itemCode ? ` · Item Code ${existing.itemCode}` : ""} · Balance {fmtQty(existing.balance)} {existing.unit}
                  </p>
                  {existing.archived ? (
                    <p className="mt-1">It is archived. Ask the System Administrator to restore it.</p>
                  ) : (
                    <>
                      <p className="mt-1">Nothing was saved. Use the existing material.</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {existingActions(existing.key)}
                        {existing.canAddOpeningStock && (
                          <Link href={`${INVENTORY_HREF}/opening-stock?material=${encodeURIComponent(existing.key)}`} className={secondaryBtn}>
                            Add opening stock
                          </Link>
                        )}
                      </div>
                      {deliveryNote(existing.key)}
                      {existing.canAddOpeningStock && (
                        <p className="mt-2 text-xs text-[#4B5563]">Opening stock is only for stock already in store that was never recorded.</p>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        <section aria-label="Material" className="grid gap-x-4 gap-y-3 sm:grid-cols-6">
          <input type="hidden" name="submission_id" value={submissionId} />
          <div className="sm:col-span-2">
            <label htmlFor="nm-item-code" className={lbl}>Item Code {optional}</label>
            <input id="nm-item-code" type="text" name="item_code" maxLength={ITEM_CODE_MAX_LENGTH} autoComplete="off" className={cn(field, "font-mono")} {...bind("itemCode")} />
          </div>
          <div className="sm:col-span-4">
            <label htmlFor="nm-name" className={lbl}>Material Name {star}</label>
            <input id="nm-name" type="text" name="manual_material_name" required autoComplete="off" placeholder="e.g. Hydraulic Hose 12 mm" className={field} {...bind("name")} />
          </div>

          {matches.length > 0 && !existing && (
            <div data-existing-matches className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2.5 sm:col-span-6">
              <p className="text-sm font-bold text-amber-900">Already in Inventory</p>
              <ul className="mt-1 divide-y divide-amber-200">
                {matches.map((m) => (
                  <li key={m.key} className="py-2 last:pb-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="min-w-0 flex-1 basis-48 text-sm text-[#111827] [overflow-wrap:anywhere]">
                        <strong>{m.name}</strong>
                        {m.itemCode ? ` · ${m.itemCode}` : ""} · {fmtQty(m.balance)} {m.unit}
                      </p>
                      {existingActions(m.key)}
                    </div>
                    {deliveryNote(m.key)}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="sm:col-span-3">
            <label htmlFor="nm-category" className={lbl}>Category {star}</label>
            <select id="nm-category" name="category" value={category} onChange={(e) => setCategory(e.target.value)} required className={field} disabled={busy}>
              {(categories ?? MATERIAL_CATEGORIES).map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
              <option value={ADD_NEW_CATEGORY_VALUE}>+ Add New Category</option>
            </select>
            {isAddingCategory && (
              <div className="mt-2">
                <label htmlFor="nm-new-category" className={lbl}>New Category Name {star}</label>
                <input
                  id="nm-new-category"
                  type="text"
                  name="new_category_name"
                  required
                  value={newCategoryName}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  placeholder="e.g. Hydraulic Materials"
                  className={field}
                  disabled={busy}
                />
              </div>
            )}
          </div>
          <div className="sm:col-span-3">
            <label htmlFor="nm-purchase-unit" className={lbl}>Purchase Unit {star}</label>
            <select id="nm-purchase-unit" name="purchase_unit" value={purchaseUnit} onChange={(e) => setPurchaseUnit(e.target.value)} required className={field} disabled={busy}>
              {unitOptionList().map((u) => (
                <option key={u} value={u}>{unitLabel(u)}</option>
              ))}
            </select>
            {purchaseUnit === CUSTOM_UNIT_VALUE && (
              <input
                type="text"
                name="custom_purchase_unit"
                value={customPurchaseUnit}
                onChange={(e) => setCustomPurchaseUnit(e.target.value)}
                required
                placeholder="e.g. BARREL"
                aria-label="Custom purchase unit"
                className={cn(field, "mt-1.5")}
                disabled={busy}
              />
            )}
          </div>

          {/* The purchase document's figures. Not while opening stock is chosen. */}
          {!openingStockOn && (
            <>
              <div className={canEnterCost ? "sm:col-span-2" : "sm:col-span-3"}>
                <label htmlFor="nm-order-qty" className={lbl}>Quantity ordered ({priceUnit})</label>
                <input id="nm-order-qty" type="text" name="order_quantity" inputMode="decimal" autoComplete="off" value={orderQty} onChange={(e) => setOrderQty(e.target.value)} className={cn(field, "tabular-nums")} disabled={busy} />
              </div>
              {canEnterCost && (
                <>
                  <div className="sm:col-span-2">
                    <label htmlFor="nm-unit-price" className={lbl}>Unit price (KWD per {priceUnit})</label>
                    <input id="nm-unit-price" type="text" name="order_unit_price" inputMode="decimal" autoComplete="off" value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)} className={cn(field, "tabular-nums")} disabled={busy} />
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="nm-order-total" className={lbl}>Total amount (KWD)</label>
                    <input
                      id="nm-order-total"
                      type="text"
                      // Posted only when typed; otherwise the server calculates it.
                      name={typedTotal !== null ? "order_total" : undefined}
                      inputMode="decimal"
                      autoComplete="off"
                      value={typedTotal ?? (autoTotal !== null ? autoTotal.toFixed(3) : "")}
                      // Emptied = calculate it again.
                      onChange={(e) => setTypedTotal(e.target.value === "" ? null : e.target.value)}
                      className={cn(field, "tabular-nums")}
                      disabled={busy}
                    />
                  </div>
                </>
              )}
              {canEnterCost && amounts && (
                <fieldset id="nm-amounts" data-amounts-differ disabled={busy} className="rounded-md border border-amber-400 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 sm:col-span-6">
                  <legend className="sr-only">Correct total amount</legend>
                  <p className="font-bold">The amounts differ. Which one is correct?</p>
                  <div className="flex flex-wrap gap-x-6">
                    {(
                      [
                        ["printed", `Printed total: ${formatKwd(amounts.printed)} KWD`],
                        ["calculated", `Quantity × unit price: ${formatKwd(amounts.calculated)} KWD`],
                      ] as const
                    ).map(([value, label]) => (
                      <label key={value} className="flex min-h-[44px] items-center gap-2 font-semibold sm:min-h-[36px]">
                        <input
                          type="radio"
                          name="amount_choice"
                          value={value}
                          checked={chosen === value}
                          onChange={() => setChoice({ for: figuresKey, value })}
                          className="h-4 w-4 accent-[#ED1C24]"
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              {canEnterCost && figures.ok && figures.cost.unitCost !== null && (
                <p data-unit-cost-preview className="text-sm text-[#4B5563] sm:col-span-6">
                  Estimated cost: <strong className="tabular-nums text-[#111827]">{formatUnitCost(figures.cost.unitCost)} KWD per {stockPriceUnit}</strong>
                </p>
              )}
            </>
          )}
        </section>

        <section aria-label="Stock unit">
          <label className="flex min-h-[44px] items-center gap-2 text-sm font-semibold text-[#111827] sm:min-h-[32px]">
            <input
              type="checkbox"
              name="use_conversion"
              checked={useConversion}
              onChange={(e) => setUseConversion(e.target.checked)}
              className="h-4 w-4 shrink-0 accent-[#ED1C24]"
              disabled={busy}
            />
            Use a different stock unit
          </label>

          {useConversion && (
            <div className="mt-2 rounded-md bg-[#F5F6F8] p-3">
              {reversedBlocked && (
                <div role="alert" className="mb-3 rounded-md border-2 border-amber-400 bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
                  <p className="font-black">Units look reversed.</p>
                  <p className="mt-1">
                    You selected: Purchase Unit <strong>{purchaseUnitName}</strong>, Stock Unit <strong>{stockUnitName}</strong>. Usually
                    this should be: Purchase Unit <strong>{stockUnitName}</strong>, Stock Unit <strong>{purchaseUnitName}</strong>.
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={fixReversedUnits}
                      className="inline-flex min-h-[44px] items-center rounded-md bg-[#ED1C24] px-4 text-sm font-bold text-white hover:bg-[#c8181e]"
                    >
                      Fix automatically
                    </button>
                    <button
                      type="button"
                      onClick={() => setUnitsConfirmedKey(unitPairKey(purchaseUnitName, stockUnitName))}
                      className="inline-flex min-h-[44px] items-center rounded-md border border-amber-400 bg-white px-4 text-sm font-bold text-amber-900 hover:bg-amber-100"
                    >
                      Keep as entered
                    </button>
                  </div>
                </div>
              )}
              <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
                <div className="w-full sm:w-56">
                  <label htmlFor="nm-inventory-unit" className={lbl}>Stock Unit {star}</label>
                  <select id="nm-inventory-unit" name="inventory_unit" value={inventoryUnit} onChange={(e) => setInventoryUnit(e.target.value)} required className={field} disabled={busy}>
                    <option value="" disabled>Select stock unit</option>
                    {unitOptionList().map((u) => (
                      <option key={u} value={u}>{unitLabel(u)}</option>
                    ))}
                  </select>
                  {inventoryUnit === CUSTOM_UNIT_VALUE && (
                    <input
                      type="text"
                      name="custom_inventory_unit"
                      value={customInventoryUnit}
                      onChange={(e) => setCustomInventoryUnit(e.target.value)}
                      required
                      placeholder="e.g. LITER"
                      aria-label="Custom stock unit"
                      className={cn(field, "mt-1.5")}
                      disabled={busy}
                    />
                  )}
                </div>
                <div>
                  <label htmlFor="nm-conversion-qty" className={lbl}>
                    {stockUnitText} in 1 {purchaseUnitText} {star}
                  </label>
                  <input
                    id="nm-conversion-qty"
                    type="number"
                    name="conversion_quantity"
                    min="0.0001"
                    step="0.0001"
                    inputMode="decimal"
                    required
                    placeholder="e.g. 200"
                    value={conversionQty}
                    onChange={(e) => setConversionQty(e.target.value)}
                    className={cn(field, "sm:w-48")}
                    disabled={busy}
                  />
                </div>
                {!sameUnitChosen && !reversedBlocked && conversionNum > 0 && stockUnitName && (
                  <p className="text-base font-black text-[#111827] sm:pb-1.5">
                    1 {purchaseUnitText} = {fmtQty(conversionNum)} {stockUnitText}
                  </p>
                )}
              </div>
              {sameUnitChosen ? (
                <p className="mt-2 text-xs font-semibold text-[#B91C1C]">
                  The stock unit is the same as the purchase unit. Choose another one, or untick “Use a different stock unit”.
                </p>
              ) : (
                <p className="mt-2 text-xs text-[#4B5563]">Example: 1 barrel = 200 litres. Stock is counted and issued in the stock unit.</p>
              )}
              {unitsConfirmed && (
                <>
                  <input type="hidden" name="units_confirmed" value="1" />
                  <p className="mt-1 text-xs font-semibold text-amber-800">Units confirmed manually.</p>
                </>
              )}
            </div>
          )}
        </section>

        {(canAddOpeningStock || openingStockOn) && (
        <section className="border-t border-[#E5E7EB] pt-4">
          {/* Stays while chosen even if the right was just removed, so the user
              switches to Register only and nothing changes on its own. */}
            <fieldset disabled={busy}>
              <legend className={cn(sectionTitle, "float-left mb-2 w-full")}>Starting stock</legend>
              <div className="clear-both grid gap-2 sm:grid-cols-2">
                {(
                  [
                    [false, "Register only — start at zero", "Use this for new materials and new deliveries."],
                    [true, "Add opening stock", "Only for stock already in store that was never recorded."],
                  ] as const
                ).map(([value, title, hint]) => (
                  <label
                    key={title}
                    className={cn(
                      "flex min-h-[44px] cursor-pointer items-start gap-2 rounded-md border px-3 py-2",
                      openingStockOn === value ? "border-[#ED1C24] bg-red-50" : "border-[#E5E7EB] bg-white hover:bg-gray-50"
                    )}
                  >
                    <input
                      type="radio"
                      name="starting_stock"
                      checked={openingStockOn === value}
                      onChange={() => setOpeningStockOn(value)}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-[#ED1C24]"
                    />
                    <span>
                      <span className="block text-sm font-semibold text-[#111827]">{title}</span>
                      <span className="block text-xs text-[#4B5563]">{hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

          {/* Only while chosen: a register-only save posts no quantity or cost. */}
          {openingStockOn && (
            <div className="mt-3 rounded-md bg-[#F5F6F8] p-3">
              <input type="hidden" name="add_opening_stock" value="on" />
              <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="nm-purchase-qty" className={lbl}>Quantity in store ({purchaseUnitText}) {star}</label>
                  <input
                    id="nm-purchase-qty"
                    type="number"
                    name="purchase_quantity"
                    min="0.001"
                    step="0.001"
                    inputMode="decimal"
                    required
                    value={purchaseQty}
                    onChange={(e) => setPurchaseQty(e.target.value)}
                    className={field}
                    disabled={busy}
                  />
                </div>
                {canViewCosts && (
                  <div>
                    <label htmlFor="nm-purchase-cost" className={lbl}>Cost for 1 {purchaseUnitText} (KWD) {optional}</label>
                    <input
                      id="nm-purchase-cost"
                      type="number"
                      name="purchase_unit_cost"
                      min="0"
                      step="0.001"
                      inputMode="decimal"
                      value={purchaseUnitCost}
                      onChange={(e) => setPurchaseUnitCost(e.target.value)}
                      className={field}
                      disabled={busy}
                    />
                  </div>
                )}
              </div>
              <p className="mt-2 text-sm text-[#4B5563]">
                Opening balance:{" "}
                <strong className="text-[#111827]">
                  {fmtQty(purchaseQtyNum * conversionFactor)} {stockUnitName}
                </strong>
                {canViewCosts && purchaseUnitCostNum !== null && (
                  <>
                    {" "}· {fmt3(purchaseUnitCostNum / conversionFactor)} KWD per {stockUnitText} · Value{" "}
                    <strong className="text-[#111827]">{fmt3(purchaseQtyNum * purchaseUnitCostNum)} KWD</strong>
                  </>
                )}
              </p>
            </div>
          )}
        </section>
        )}

        <section className="border-t border-[#E5E7EB] pt-2">
          <button
            type="button"
            aria-expanded={moreOpen}
            aria-controls="nm-more"
            onClick={() => setMoreOpen((open) => !open)}
            className="flex min-h-[44px] w-full items-center gap-2 text-left text-sm font-bold text-[#111827]"
          >
            <ChevronDown className={cn("h-4 w-4 shrink-0 transition-transform motion-reduce:transition-none", moreOpen && "rotate-180")} aria-hidden />
            More details
            <span className="text-xs font-normal text-[#4B5563]">
              {moreFilled > 0 ? `${moreFilled} entered` : "Part Number, SS Rec. Code, Location, stock alerts, remarks"}
            </span>
          </button>
          {/* Kept in the form while closed, so entered values are still saved. */}
          <div id="nm-more" hidden={!moreOpen} className="pb-1 pt-1">
            <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
              <div>
                <label htmlFor="nm-partnum" className={lbl}>Part Number</label>
                <input id="nm-partnum" type="text" name="manual_part_number" className={field} {...bind("partNumber")} />
              </div>
              <div>
                <label htmlFor="nm-location" className={lbl}>Location / Bin</label>
                <input id="nm-location" type="text" name="location" placeholder="e.g. Shelf A3, Store Room 2" className={field} {...bind("location")} />
              </div>
              <div>
                <label htmlFor="nm-sscode" className={lbl}>SS Rec. Code <span className="font-normal text-[#6B7280]">(SAP reference)</span></label>
                <input id="nm-sscode" type="text" name="ss_rec_code" className={field} {...bind("ssRecCode")} />
              </div>
              <div>
                <label htmlFor="nm-min-stock" className={lbl}>Minimum Stock Level ({stockUnitText})</label>
                <input
                  id="nm-min-stock"
                  type="number"
                  name="minimum_stock_quantity"
                  min="0"
                  step="0.001"
                  inputMode="decimal"
                  value={minimumStock}
                  onChange={(e) => setMinimumStock(e.target.value)}
                  className={field}
                  disabled={busy}
                />
              </div>
              <div>
                <label htmlFor="nm-reorder-qty" className={lbl}>Reorder Quantity ({stockUnitText})</label>
                <input
                  id="nm-reorder-qty"
                  type="number"
                  name="reorder_quantity"
                  min="0.001"
                  step="0.001"
                  inputMode="decimal"
                  value={reorderQty}
                  onChange={(e) => setReorderQty(e.target.value)}
                  className={field}
                  disabled={busy}
                />
              </div>
              <div>
                <label htmlFor="nm-remarks" className={lbl}>Remarks</label>
                <textarea id="nm-remarks" name="remarks" rows={2} className={cn(inp, "resize-none")} {...bind("remarks")} />
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* Outside the scrolling area, so it is always visible. */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-b-xl border-t border-[#E5E7EB] bg-white px-4 py-3 sm:px-6">
        <button
          type="submit"
          disabled={busy || reversedBlocked}
          title={reversedBlocked ? "Fix the reversed units, or choose Keep as entered." : undefined}
          className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-md bg-[#ED1C24] px-5 text-sm font-bold text-white transition hover:bg-[#c8181e] disabled:opacity-60 sm:flex-none"
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          {busy ? "Saving…" : openingStockOn ? "Save with Opening Stock" : "Save Material"}
        </button>
        {canReceive && !openingStockOn && (
          <button type="submit" value="receive" disabled={busy || reversedBlocked} className={cn(secondaryBtn, "flex-1 border-[#ED1C24] text-[#ED1C24] sm:flex-none")}>
            Save &amp; Receive
          </button>
        )}
        <span className="sm:ml-auto">{cancel}</span>
      </div>
    </form>
  );

  if (modalMode) return formEl;

  // The card fits between the top bar and the bottom of the screen (or the
  // mobile menu) and scrolls inside, like the popup.
  return (
    <div className="mx-auto flex max-h-[calc(100dvh-11rem-env(safe-area-inset-bottom))] min-h-[320px] w-full max-w-[760px] flex-col rounded-xl border border-[#E5E7EB] bg-white shadow-sm lg:max-h-[calc(100dvh-7.5rem)]">
      <div className="flex shrink-0 items-start justify-between gap-3 rounded-t-xl border-b border-[#E5E7EB] bg-white px-4 py-3 sm:px-6 sm:py-4">
        <div className="min-w-0">
          <h1 className="text-xl font-black text-[#111827]">Add New Material</h1>
          <p className="mt-0.5 text-sm text-[#4B5563]">{ADD_MATERIAL_SUBTITLE}</p>
        </div>
        <Link href={INVENTORY_HREF} className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 text-sm font-bold text-[#4B5563] hover:text-[#111827]">
          <ArrowLeft className="h-4 w-4" aria-hidden />
          <span className="hidden sm:inline">Inventory Control</span>
          <span className="sm:hidden">Back</span>
        </Link>
      </div>
      {formEl}
    </div>
  );
}
