"use client";

import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { AlertCircle, ArrowLeft, ChevronDown, Loader2 } from "lucide-react";

import { addNewMaterialAction, type OfflineMovementState } from "@/app/actions/offline-inventory";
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
import { unitPairKey, unitsLookReversed } from "@/lib/materials/request-pricing";

// Add New Material: the one place a material's unit setup is defined
// (Materials Requests only read it).
//
// - Always visible: Material Name, Item Code, Category, Part Number, Unit
//   Setup and how stock starts. Everything else is under More details.
// - The default save only registers the material with balance 0. "Add opening
//   stock" is for physical stock already in store that was never recorded; its
//   fields exist only while it is chosen, and addNewMaterialAction ignores a
//   quantity posted without it.
// - A new delivery is never opening stock. "Save and receive materials" saves
//   the material and opens a Materials Request with it selected; the receipt
//   follows there.
// - Stock Unit (posted as inventory_unit) is the Purchase Unit until the user
//   says otherwise; then it is an explicit choice that starts blank. The
//   preview always reads 1 [Purchase Unit] = [Conversion] [Stock Unit].
// - Item Code, Part Number and SS Rec. Code are three separate values.
//
// All calculation here is a preview; the server recalculates every figure.

export const ADD_MATERIAL_SUBTITLE = "Register a material once. Receive deliveries separately.";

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

const receiveHref = (key: string) => `/store/parts-requests?newRequest=1&type=general&material=${encodeURIComponent(key)}`;

export function AddNewMaterialForm({
  modalMode = false,
  canViewCosts = false,
  canReceive = false,
  canAddOpeningStock = false,
  categories,
  onOpenExisting,
}: {
  modalMode?: boolean;
  canViewCosts?: boolean;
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

  const [openingStockOn, setOpeningStockOn] = useState(false);
  const [purchaseQty, setPurchaseQty] = useState("");
  const [purchaseUnitCost, setPurchaseUnitCost] = useState("");

  const [moreOpen, setMoreOpen] = useState(false);
  const [minimumStock, setMinimumStock] = useState("");
  const [reorderQty, setReorderQty] = useState("");
  const moreFilled = [text.location, minimumStock, reorderQty, text.ssRecCode, text.remarks].filter((v) => v.trim() !== "").length;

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

  useEffect(() => {
    sending.current = false;
    if (state?.ok) {
      const params = new URLSearchParams({ success: "material-added" });
      if (state.category) params.set("category", state.category);
      router.push(
        state.receiveNext && state.materialKey ? `${receiveHref(state.materialKey)}&${params}` : `${INVENTORY_HREF}?${params}`
      );
    } else if (state) {
      errorRef.current?.scrollIntoView({ block: "center" });
      errorRef.current?.focus({ preventScroll: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  // Sent by hand instead of <form action>, which would clear the entries when
  // the server refuses the save.
  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending.current || busy || reversedBlocked) return;
    sending.current = true;
    const data = new FormData(e.currentTarget);
    const button = (e.nativeEvent as SubmitEvent).submitter;
    if (button instanceof HTMLButtonElement && button.value === "receive") data.set("after_save", "receive");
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

  const existing = state?.ok === false ? state.existing : undefined;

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
        {state?.ok === false && (
          <div
            ref={errorRef}
            tabIndex={-1}
            role="alert"
            className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700 outline-none"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <div className="min-w-0">
              <p className="font-semibold">{state.error}</p>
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
                        {onOpenExisting ? (
                          <button type="button" onClick={() => onOpenExisting(existing.key)} className={secondaryBtn}>
                            Open existing material
                          </button>
                        ) : (
                          <Link href={`${INVENTORY_HREF}?material=${encodeURIComponent(existing.key)}`} className={secondaryBtn}>
                            Open existing material
                          </Link>
                        )}
                        {canReceive && (
                          <Link href={receiveHref(existing.key)} className={secondaryBtn}>
                            Receive this material
                          </Link>
                        )}
                        {existing.canAddOpeningStock && (
                          <Link href={`${INVENTORY_HREF}/opening-stock?material=${encodeURIComponent(existing.key)}`} className={secondaryBtn}>
                            Add opening stock
                          </Link>
                        )}
                      </div>
                      {(canReceive || existing.canAddOpeningStock) && (
                        <p className="mt-2 text-xs text-[#4B5563]">
                          {canReceive && "Use Receive for a new delivery."}
                          {existing.canAddOpeningStock && " Opening stock is only for stock already in store that was never recorded."}
                        </p>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        <section aria-label="Material" className="grid gap-x-4 gap-y-3 sm:grid-cols-6">
          <div className="sm:col-span-4">
            <label htmlFor="nm-name" className={lbl}>Material Name {star}</label>
            <input id="nm-name" type="text" name="manual_material_name" required placeholder="e.g. Hydraulic Hose 12 mm" className={field} {...bind("name")} />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="nm-item-code" className={lbl}>Item Code {optional}</label>
            <input id="nm-item-code" type="text" name="item_code" maxLength={ITEM_CODE_MAX_LENGTH} autoComplete="off" className={cn(field, "font-mono")} {...bind("itemCode")} />
          </div>
          <div className="sm:col-span-4">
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
          <div className="sm:col-span-2">
            <label htmlFor="nm-partnum" className={lbl}>Part Number {optional}</label>
            <input id="nm-partnum" type="text" name="manual_part_number" className={field} {...bind("partNumber")} />
          </div>
        </section>

        <section aria-labelledby="nm-units-title" className="border-t border-[#E5E7EB] pt-4">
          <h3 id="nm-units-title" className={sectionTitle}>Unit Setup</h3>
          <div className="mt-2 grid items-start gap-x-4 gap-y-3 sm:grid-cols-2">
            <div>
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
            {useConversion ? (
              <div>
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
            ) : (
              <p className="self-end text-sm text-[#4B5563] sm:pb-2">
                Stock Unit: <span className="font-semibold text-[#111827]">same as purchase unit{purchaseUnitName ? ` (${purchaseUnitName})` : ""}</span>
              </p>
            )}
          </div>

          <label className="mt-2 flex min-h-[44px] items-center gap-2 text-sm font-semibold text-[#111827] sm:min-h-[32px]">
            <input
              type="checkbox"
              name="use_conversion"
              checked={useConversion}
              onChange={(e) => setUseConversion(e.target.checked)}
              className="h-4 w-4 shrink-0 accent-[#ED1C24]"
              disabled={busy}
            />
            We buy and issue it in different units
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
                  The stock unit is the same as the purchase unit. Choose another stock unit, or untick “We buy and issue it in
                  different units”.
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

        <section className="border-t border-[#E5E7EB] pt-4">
          {/* Stays while chosen even if the right was just removed, so the user
              switches to Register only and nothing changes on its own. */}
          {canAddOpeningStock || openingStockOn ? (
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
          ) : (
            <>
              <h3 className={sectionTitle}>Starting stock</h3>
              <p className="mt-1 text-sm text-[#4B5563]">
                The material is registered at zero.{canReceive && " For a delivery, use Save and receive materials."}
              </p>
            </>
          )}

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
              {moreFilled > 0 ? `${moreFilled} entered` : "Location, stock alerts, SS Rec. Code, remarks"}
            </span>
          </button>
          {/* Kept in the form while closed, so entered values are still saved. */}
          <div id="nm-more" hidden={!moreOpen} className="pb-1 pt-1">
            <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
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
              <div className="sm:col-span-2">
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
          <button type="submit" value="receive" disabled={busy || reversedBlocked} className={cn(secondaryBtn, "order-last w-full sm:order-none sm:w-auto")}>
            Save and receive materials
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
