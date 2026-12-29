"use client";

import { Fragment, useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, X } from "lucide-react";

import { StatusBadge } from "@/components/ui/status-badge";
import { receiveGeneralInventoryRequestAction } from "@/app/actions/general-inventory-requests";
import { expectedLineAmount, resolveReceiptCost, type ReceiptAmountChoice } from "@/lib/materials/receipt-amount";
import { VerifyRequestPriceForm, type VerifyPriceLine } from "@/components/store/verify-request-price-form";
import { VERIFY_PRICE_FIRST_MESSAGE, type RequestPriceState } from "@/lib/materials/receipt-price";
import { formatKwd, round3, type PriceBasis } from "@/lib/materials/request-pricing";
import { formatUnitCost } from "@/lib/store/unit-cost-correction";

export type GeneralInventoryRequestQuickViewItem = {
  id: string;
  materialName: string;
  description: string | null;
  quantityRequested: number;
  unit: string;
  unitPrice: number | null;
  totalPrice: number | null;
  // Confirmed total of the purchase document, when it is not quantity × price.
  orderTotal: number | null;
  // On the rest of a partly received order: the total of the whole first order.
  originalOrderTotal: number | null;
  // Purchase-first price basis: the price exactly as typed and which unit
  // it is per. Both null on rows saved before that unit (their unit_price
  // above is then shown per purchase unit).
  enteredUnitPrice: number | null;
  priceBasis: PriceBasis | null;
  // Whether the saved price may become stock cost as it is
  // (lib/materials/receipt-price.ts). "none" for a viewer who may not see it.
  priceState: RequestPriceState;
  // Latest Verify Price record of a verified line; null when it was priced by
  // its requester, is not verified, or the viewer may not see prices.
  verification: { by: string; atLabel: string; original: number } | null;
  supplier: string | null;
  receivedQuantity: number;
  // General Inventory Request Unit, Price, and Conversion Polish Unit
  // 10G.58A, Task 5/8/9 — both null means no conversion (inventory unit =
  // purchase unit, 1:1); inventoryQuantity/unitCost are the DB's own
  // generated-column values for the ORIGINAL requested quantity/price
  // (`inventory_quantity_to_add`/`unit_cost`), shown here and then
  // recalculated live in the Receive form as the user edits.
  inventoryUnit: string | null;
  conversionQuantity: number | null;
  inventoryQuantity: number | null;
  unitCost: number | null;
  // Materials Request Existing-vs-New Material and Unit Conversion UX Fix —
  // the Request / Issue Unit and the quantity entered in it; both null on
  // rows saved before that unit (their requested figures are then derived
  // from the purchase quantity and conversion, see itemQuantities below).
  // isExistingMaterial: true = linked to an Offline Inventory material,
  // false = New Material Request, null = older row with no link recorded.
  requestUnit: string | null;
  requestQuantity: number | null;
  isExistingMaterial: boolean | null;
  // Live Offline Inventory balance of the linked material, in its own unit;
  // null for an unlinked row or when the link no longer resolves.
  currentBalance: number | null;
  remarks: string | null;
};

// One place for the two units of a row: Requested is always in the
// Request / Issue Unit; the purchase side only exists when the row has a
// conversion ("1 purchaseUnit = conversion requestedUnit").
// Estimated price as entered, the unit it is per, and the total — same
// rule as the request form (lib/materials/request-pricing.ts): per purchase
// unit -> purchase qty × price; per stock unit -> stock qty × price. Rows
// saved before the price basis existed show their stored unit_price, which
// is per purchase unit.
function requestUnitPricing(item: GeneralInventoryRequestQuickViewItem, q: ReturnType<typeof itemQuantities>) {
  if (item.enteredUnitPrice !== null && item.priceBasis) {
    const perStock = item.priceBasis === "stock_unit";
    const unitLabel = perStock ? q.requestedUnit : q.purchaseUnit;
    return {
      price: item.enteredUnitPrice,
      unitLabel,
      total: item.orderTotal ?? round3((perStock ? q.requestedQty : item.quantityRequested) * item.enteredUnitPrice)
    };
  }
  if (item.unitPrice === null) return { price: null, unitLabel: "", total: null };
  return {
    price: item.unitPrice,
    unitLabel: q.purchaseUnit,
    total: item.orderTotal ?? round3(item.quantityRequested * item.unitPrice)
  };
}

function itemQuantities(item: GeneralInventoryRequestQuickViewItem) {
  const conversion = item.inventoryUnit && item.conversionQuantity ? item.conversionQuantity : null;
  if (!conversion) {
    return {
      conversion: null,
      requestedQty: item.requestQuantity ?? item.quantityRequested,
      requestedUnit: item.requestUnit ?? item.unit,
      purchaseQty: item.quantityRequested,
      purchaseUnit: item.unit
    };
  }
  return {
    conversion,
    requestedQty: item.requestQuantity ?? item.inventoryQuantity ?? item.quantityRequested * conversion,
    requestedUnit: item.inventoryUnit ?? item.unit,
    // From the exact requested quantity where it was recorded, so the
    // estimate is not limited to the stored purchase quantity's 2 decimals.
    purchaseQty: item.requestQuantity !== null ? item.requestQuantity / conversion : item.quantityRequested,
    purchaseUnit: item.unit
  };
}

// Quantities: up to 3 decimals, no trailing zeros (0.111, 0.25, 2) — same
// precision the request form's own Purchase Estimate preview uses.
function fmtQty(n: number): string {
  return Number.isFinite(n) ? String(Number(n.toFixed(3))) : "0";
}

export type GeneralInventoryRequestQuickViewData = {
  id: string;
  requestNumber: string | null;
  purpose: string;
  remarks: string | null;
  department: string | null;
  location: string | null;
  requestedByName: string | null;
  requestedDateLabel: string;
  status: string;
  items: GeneralInventoryRequestQuickViewItem[];
  closeHref: string;
  // True only right after a successful submit (and only while Pending):
  // shows the "request submitted" message and the next-action buttons.
  // viewHref is this same request's plain detail view, without that state.
  justSubmitted: boolean;
  viewHref: string;
  // Both decided server-side; when false the matching item fields above
  // are already null. canViewPrices covers the request's own Estimated Unit
  // Price / Estimated Total (Manager, Super Admin, Data Entry).
  // canViewCosts is full cost visibility and covers the inventory unit cost.
  // canEditReceiptPrices: may type a price while receiving.
  canViewPrices: boolean;
  canViewCosts: boolean;
  canEditReceiptPrices: boolean;
  // May confirm the amount of what arrived (canConfirmReceiptAmounts).
  canConfirmAmounts: boolean;
  canReceive: boolean;
  // Open the Receive form at once (Save & Receive).
  startReceiving: boolean;
  // Just received in part: the new request that holds the rest.
  restHref: string | null;
  // needsPriceVerification: pending, and a priced line nobody confirmed yet.
  // Told to every viewer (no price in it); receiving waits for it.
  needsPriceVerification: boolean;
  canVerifyPrices: boolean;
  inventoryReference: string | null;
  errorMessage?: string | null;
};

function statusTone(status: string): "green" | "amber" | "gray" {
  if (status === "Completed") return "green";
  if (status === "Cancelled") return "gray";
  return "amber";
}

// Materials Request Type Selection Flow Unit 10G.58, Task 6/10 — detail
// view for a General Inventory / Stock Request, plus (when Pending and the
// viewer has the offline-inventory receive permission) an inline Receive
// Materials form. Submitting it posts to receiveGeneralInventoryRequestAction,
// which writes offline_inventory_movements rows (movement_type "RECEIVED",
// reference_number = this request's number) — never touches any Job Card
// table. Entirely separate from MaterialsRequestQuickView/
// StoreSendMaterialsPopup (the Job Card-linked equivalents), which are
// unchanged.
type ReceiveDraft = {
  qty: string;
  price: string;
  // Amount for this delivery on its invoice; optional.
  amount: string;
  // The confirmed amount, valid only for the exact figures it was given for.
  choice: { for: string; value: ReceiptAmountChoice } | null;
};

const draftFigures = (d: ReceiveDraft) => `${d.qty}|${d.price}|${d.amount}`;

// The same rule the server saves with (lib/materials/receipt-amount.ts).
function draftAmounts(item: GeneralInventoryRequestQuickViewItem, d: ReceiveDraft, price: number | null, canConfirm: boolean) {
  const qty = Number(d.qty) || 0;
  // The order total belongs to the order's own price.
  const order = { quantity: item.quantityRequested, total: price === item.unitPrice ? item.orderTotal : null };
  const calculated = qty > 0 ? expectedLineAmount({ receivedQuantity: qty, unitPrice: price, order }) : null;
  const invoice = d.amount.trim() !== "" ? round3(Number(d.amount)) : null;
  const differs = calculated !== null && invoice !== null && calculated !== invoice;
  const choice = d.choice?.for === draftFigures(d) ? d.choice.value : null;
  const partial = canConfirm && calculated !== null && qty !== item.quantityRequested;
  const cost = resolveReceiptCost({
    receivedQuantity: qty,
    conversion: item.inventoryUnit && item.conversionQuantity ? item.conversionQuantity : null,
    unitPrice: price,
    order,
    invoiceAmount: invoice ?? undefined,
    choice: choice ?? undefined,
    originalTotal: item.originalOrderTotal
  });
  // The whole order's total was typed for a part of it: never accepted.
  const wholeOrder = !cost.ok ? cost.wholeOrder ?? null : null;
  // What the order still costs after this delivery, as the server carries it over.
  const left = round3(item.quantityRequested - qty);
  const thisDelivery = cost.ok ? cost.totalCost : null;
  const leftAmount =
    qty > 0 && left > 0 && thisDelivery !== null
      ? order.total !== null
        ? round3(order.total - thisDelivery)
        : item.unitPrice !== null
          ? round3(left * item.unitPrice)
          : null
      : null;
  return {
    qty,
    order,
    calculated,
    invoice,
    differs,
    choice,
    partial,
    cost,
    wholeOrder,
    left,
    leftAmount,
    waiting: canConfirm && (wholeOrder !== null || ((differs || (partial && invoice === null)) && choice === null))
  };
}

export function GeneralInventoryRequestQuickView({ data }: { data: GeneralInventoryRequestQuickViewData }) {
  const router = useRouter();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [receivingOpen, setReceiving] = useState(data.startReceiving);
  const receiving = data.canReceive && data.status === "Pending" && receivingOpen && !data.needsPriceVerification;
  const [verifyingOpen, setVerifying] = useState(false);
  const verifying = verifyingOpen && data.needsPriceVerification && data.canVerifyPrices;
  const [verifyResult, setVerifyResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [submitting, startSubmit] = useTransition();
  // Set when the receiving-price right was switched off while the form was
  // open: prices become read-only, the quantities stay.
  const [priceRefused, setPriceRefused] = useState<string | null>(null);
  const mayEditPrices = data.canEditReceiptPrices && priceRefused === null;
  const showReceivePrices = mayEditPrices || data.canViewPrices;
  // Task 8 — live-recalculated Inventory Quantity/Unit Cost as the user
  // edits Received Qty / Unit Price in the receive form below; keyed by
  // item id, seeded from the requested values.
  const [receiveDrafts, setReceiveDrafts] = useState<Record<string, ReceiveDraft>>({});

  function receiveDraft(item: GeneralInventoryRequestQuickViewItem): ReceiveDraft {
    return (
      receiveDrafts[item.id] ?? {
        // Received quantity is entered in the purchase unit (the same unit
        // as the request when there is no conversion). It starts blank: the
        // ordered quantity is not proof of what was delivered.
        qty: "",
        price: item.unitPrice !== null ? String(item.unitPrice) : "",
        amount: "",
        choice: null
      }
    );
  }

  const draftPrice = (item: GeneralInventoryRequestQuickViewItem, draft: ReceiveDraft) =>
    !mayEditPrices ? item.unitPrice : draft.price.trim() !== "" ? Number(draft.price) : null;
  const waiting = data.items.some((item) => {
    const draft = receiveDraft(item);
    return draftAmounts(item, draft, draftPrice(item, draft), data.canConfirmAmounts).waiting;
  });
  const rest = data.items.flatMap((item) => {
    const left = round3(item.quantityRequested - (Number(receiveDraft(item).qty) || item.quantityRequested));
    return left > 0 ? [`${fmtQty(left)} ${item.unit}${data.items.length > 1 ? ` of ${item.materialName}` : ""}`] : [];
  });

  function updateReceiveDraft(item: GeneralInventoryRequestQuickViewItem, patch: Partial<ReceiveDraft>) {
    setReceiveDrafts((prev) => ({ ...prev, [item.id]: { ...receiveDraft(item), ...patch } }));
  }

  function close() {
    router.replace(data.closeHref, { scroll: false });
  }

  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") close();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.closeHref]);

  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
    };
  }, []);

  const canStartReceive = data.canReceive && data.status === "Pending" && !receiving && !data.needsPriceVerification;
  const canStartVerify = data.needsPriceVerification && data.canVerifyPrices && !verifying;
  const verifyLines: VerifyPriceLine[] = data.items.flatMap((item) => {
    if (item.priceState !== "unverified" || item.unitPrice === null) return [];
    const q = itemQuantities(item);
    return [
      {
        id: item.id,
        materialName: item.materialName,
        quantityLabel: `${fmtQty(q.purchaseQty)} ${q.purchaseUnit}${q.conversion ? ` (${fmtQty(q.requestedQty)} ${q.requestedUnit})` : ""}`,
        unitPrice: item.unitPrice,
        unit: item.unit,
        inventoryUnit: item.inventoryUnit,
        conversionQuantity: item.conversionQuantity
      }
    ];
  });
  const secondaryButton =
    "inline-flex min-h-[44px] items-center rounded-md border border-[#E5E7EB] bg-white px-4 py-2.5 text-sm font-bold text-[#4B5563] hover:bg-gray-50 sm:min-h-0";

  const pricedItems = data.items.filter((i) => i.unitPrice !== null);
  const pricedCount = pricedItems.length;
  const totalRequestedValue = pricedItems.reduce((sum, i) => sum + (requestUnitPricing(i, itemQuantities(i)).total ?? 0), 0);

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/50" aria-hidden="true" onClick={close} />

      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6" role="presentation">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="girqv-heading"
          className={`relative flex w-full ${receiving ? "max-w-[860px]" : "max-w-[720px]"} flex-col rounded-xl bg-white shadow-2xl max-h-[90vh] sm:max-h-[85vh]`}
        >
          <div className="flex shrink-0 items-start gap-3 rounded-t-xl border-b border-[#E5E7EB] bg-[#F5F6F8] px-5 py-4">
            <div className="min-w-0 flex-1">
              <p id="girqv-heading" className="text-xs font-black uppercase tracking-wide text-[#ED1C24]">
                {data.requestNumber ?? "General Inventory Request"}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-[#111827] px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
                  General Inventory Request
                </span>
                <StatusBadge label={data.status} tone={statusTone(data.status)} />
              </div>
              {data.status === "Pending" && (
                <p className="mt-1.5 text-xs text-[#4B5563]">
                  Pending means materials have been requested but not received yet.
                </p>
              )}
            </div>
            <button
              ref={closeButtonRef}
              onClick={close}
              className="mt-0.5 shrink-0 rounded-md p-1.5 text-[#4B5563] hover:bg-gray-200 hover:text-[#111827] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#ED1C24]"
              aria-label="Close quick view"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#E5E7EB]">
            {data.errorMessage && (
              <div className="mx-5 mt-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                {data.errorMessage}
              </div>
            )}

            {verifyResult && (
              <div
                role={verifyResult.ok ? "status" : "alert"}
                className={`mx-5 my-4 rounded-md border px-4 py-3 text-sm font-semibold ${
                  verifyResult.ok ? "border-green-200 bg-green-50 text-green-800" : "border-red-200 bg-red-50 text-red-700"
                }`}
              >
                {verifyResult.message}
              </div>
            )}

            {data.restHref && (
              <div role="status" className="mx-5 my-4 rounded-md border border-green-200 bg-green-50 px-4 py-3 text-sm font-semibold text-green-800">
                Added to Inventory. The rest of the order is on a new request.{" "}
                <Link href={data.restHref} className="font-bold underline">Open it</Link>
              </div>
            )}

            {data.needsPriceVerification && !verifying && (
              <div role="status" className="mx-5 my-4 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-900">
                {data.canVerifyPrices ? "The price on this request is not verified. Verify it before the materials are received." : VERIFY_PRICE_FIRST_MESSAGE}
              </div>
            )}

            {/* Shown once, right after submit. The request's own status
                badge above stays Pending — nothing has been received. */}
            {data.justSubmitted && (
              <div role="status" className="mx-5 my-4 flex items-start gap-3 rounded-md border border-green-200 bg-green-50 px-4 py-3">
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-green-700" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="text-sm font-bold text-green-800">General Inventory Material Request Submitted</p>
                  <p className="mt-0.5 text-sm text-green-800">
                    Your request has been saved. Stock balance will update only after materials are received.
                  </p>
                  <p className="mt-1.5 text-sm text-[#111827]">
                    Request No: <span className="font-bold">{data.requestNumber ?? "—"}</span>
                    <span className="mx-2 text-[#9CA3AF]">·</span>
                    Status: <span className="font-bold">{data.status}</span>
                  </p>
                </div>
              </div>
            )}

            <section className="grid gap-3 px-5 py-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <p className="text-xs font-bold uppercase tracking-wide text-[#4B5563]">Purpose</p>
                <p className="mt-0.5 text-sm font-semibold text-[#111827]">{data.purpose}</p>
              </div>
              <div>
                <p className="text-xs font-bold uppercase tracking-wide text-[#4B5563]">Requested By / Date</p>
                <p className="mt-0.5 text-sm font-semibold text-[#111827]">
                  {data.requestedByName ?? "—"} · {data.requestedDateLabel}
                </p>
              </div>
              <div>
                <p className="text-xs font-bold uppercase tracking-wide text-[#4B5563]">Department / Location</p>
                <p className="mt-0.5 text-sm font-semibold text-[#111827]">
                  {[data.department, data.location].filter(Boolean).join(" · ") || "—"}
                </p>
              </div>
              {data.remarks && (
                <div className="sm:col-span-2">
                  <p className="text-xs font-bold uppercase tracking-wide text-[#4B5563]">Remarks</p>
                  <p className="mt-0.5 text-sm text-[#4B5563]">{data.remarks}</p>
                </div>
              )}
              {data.status === "Completed" && data.inventoryReference && (
                <div className="sm:col-span-2">
                  <p className="text-xs font-bold uppercase tracking-wide text-[#4B5563]">Inventory movement reference</p>
                  <p className="mt-0.5 text-sm font-semibold text-[#111827]">{data.inventoryReference}</p>
                </div>
              )}
            </section>

            <section className="px-5 py-4">
              <p className="mb-2 text-xs font-bold uppercase tracking-wide text-[#4B5563]">{verifying ? "Verify Price" : "Material Items"}</p>
              {verifying ? (
                <VerifyRequestPriceForm
                  // New values from the server start a new form.
                  key={verifyLines.map((l) => [l.id, l.unitPrice, l.unit, l.inventoryUnit, l.conversionQuantity].join("|")).join(";")}
                  requestId={data.id}
                  lines={verifyLines}
                  onDone={() => {
                    setVerifying(false);
                    setVerifyResult({ ok: true, message: "Price verified. The materials can now be received at this price." });
                    router.refresh();
                  }}
                  onRefused={(message) => {
                    setVerifyResult({ ok: false, message });
                    router.refresh();
                  }}
                  onCancel={() => setVerifying(false)}
                />
              ) : !receiving ? (
                <div className="overflow-x-auto rounded-md border border-[#E5E7EB]">
                  <table className="w-full min-w-[560px] text-sm">
                    <thead className="bg-gray-50 text-xs uppercase text-[#4B5563]">
                      <tr>
                        <th className="px-3 py-2 text-left">Material</th>
                        <th className="px-3 py-2 text-right">Requested Purchase Qty</th>
                        <th className="px-3 py-2 text-right">Expected Stock After Receiving</th>
                        {data.canViewPrices && <th className="px-3 py-2 text-right">Estimated Price</th>}
                        {data.canViewPrices && <th className="min-w-[104px] px-3 py-2 text-right">Estimated Total</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E7EB]">
                      {data.items.map((item) => {
                        const q = itemQuantities(item);
                        const pricing = requestUnitPricing(item, q);
                        return (
                          <tr key={item.id}>
                            <td className="px-3 py-2 font-semibold text-[#111827]">
                              {item.isExistingMaterial !== null && (
                                <span className="mb-1 block">
                                  <StatusBadge
                                    label={item.isExistingMaterial ? "Existing Inventory" : "New Material"}
                                    tone={item.isExistingMaterial ? "green" : "amber"}
                                  />
                                </span>
                              )}
                              {item.materialName}
                              {item.isExistingMaterial === true && item.currentBalance !== null && (
                                <p className="text-xs font-normal text-[#4B5563]">
                                  Current Balance: {fmtQty(item.currentBalance)} {q.requestedUnit}
                                </p>
                              )}
                              {item.isExistingMaterial === false && (
                                <p className="text-xs font-normal text-[#4B5563]">Not linked to inventory yet</p>
                              )}
                              {item.description && <p className="text-xs font-normal text-[#9CA3AF]">{item.description}</p>}
                              {item.supplier && <p className="text-xs font-normal text-[#9CA3AF]">Supplier: {item.supplier}</p>}
                              {item.remarks && <p className="text-xs font-normal text-[#9CA3AF]">Note: {item.remarks}</p>}
                              {q.conversion && (
                                <p className="mt-0.5 text-xs font-normal text-[#4B5563]">
                                  1 {q.purchaseUnit} = {fmtQty(q.conversion)} {q.requestedUnit}
                                  {data.canViewCosts && item.unitCost !== null && (
                                    <> · Unit Cost {item.unitCost.toFixed(3)} per {q.requestedUnit}</>
                                  )}
                                </p>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-[#111827]">
                              {fmtQty(q.purchaseQty)} {q.purchaseUnit}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-[#4B5563]">
                              {fmtQty(q.requestedQty)} {q.requestedUnit}
                            </td>
                            {data.canViewPrices && (
                              <td className="px-3 py-2 text-right tabular-nums text-[#4B5563]">
                                {pricing.price !== null ? (
                                  <>
                                    {/* Always states the unit the price is for. */}
                                    {formatKwd(pricing.price)} KWD for 1 {pricing.unitLabel}
                                    {data.status === "Pending" && item.priceState === "unverified" && (
                                      <p className="text-xs font-semibold text-amber-800">Not verified</p>
                                    )}
                                    {item.verification && (
                                      <p className="ml-auto max-w-[150px] text-xs">
                                        Verified by {item.verification.by}, {item.verification.atLabel}
                                        {item.verification.original !== item.unitPrice && (
                                          <> · Original price {item.verification.original.toFixed(3)} KWD per {item.unit}</>
                                        )}
                                      </p>
                                    )}
                                  </>
                                ) : (
                                  "Not priced yet"
                                )}
                              </td>
                            )}
                            {data.canViewPrices && (
                              <td className="px-3 py-2 text-right tabular-nums font-semibold text-[#111827]">
                                {/* Per the price basis; "—" when unpriced, never 0. */}
                                {pricing.total !== null ? `${formatKwd(pricing.total)} KWD` : "—"}
                                {item.orderTotal !== null && <span className="block text-xs font-normal text-[#4B5563]">Order total</span>}
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                    {data.canViewPrices && (
                      <tfoot>
                        <tr className="bg-gray-50">
                          <td className="px-3 py-2 text-right text-xs font-bold text-[#4B5563]" colSpan={4}>
                            Estimated Total{pricedCount > 0 && pricedCount < data.items.length ? " (priced items only)" : ""}
                          </td>
                          <td className="px-3 py-2 text-right text-sm font-bold text-[#111827]">
                            {pricedCount > 0 ? `${formatKwd(totalRequestedValue)} KWD` : "Not priced yet"}
                          </td>
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              ) : (
                <form
                  // Sent by hand so a refused save keeps the quantities.
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (submitting) return;
                    const formData = new FormData(e.currentTarget);
                    startSubmit(async () => {
                      const result = await receiveGeneralInventoryRequestAction(formData);
                      if (result?.error) {
                        setPriceRefused(result.error);
                        router.refresh();
                      }
                    });
                  }}
                >
                  <input type="hidden" name="request_id" value={data.id} />
                  <div className="overflow-x-auto rounded-md border border-[#E5E7EB]">
                    <table className="w-full min-w-[720px] text-sm">
                      <thead className="bg-gray-50 text-xs uppercase text-[#4B5563]">
                        <tr>
                          <th className="px-3 py-2 text-left">Material</th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">Requested</th>
                          <th className="w-32 px-3 py-2 text-right">Received Qty</th>
                          {showReceivePrices && <th className="w-32 px-3 py-2 text-right">Unit Price (KWD)</th>}
                          <th className="px-3 py-2 text-right">Added to Inventory</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E5E7EB]">
                        {data.items.map((item, i) => {
                          const q = itemQuantities(item);
                          const draft = receiveDraft(item);
                          const price = draftPrice(item, draft);
                          const conversion = q.conversion ?? 1;
                          const { qty, order, calculated, invoice, differs, choice, partial, cost, wholeOrder, left, leftAmount } = draftAmounts(item, draft, price, data.canConfirmAmounts);
                          const invQty = qty * conversion;
                          const orderAmount = price === null ? null : order.total ?? expectedLineAmount({ receivedQuantity: item.quantityRequested, unitPrice: price, order });
                          const calculatedLabel = partial ? `Suggested share for ${fmtQty(qty)} ${q.purchaseUnit}` : "Order total";
                          const unitCost = cost.ok && qty > 0 ? cost.unitCost : wholeOrder === null && price !== null ? price / conversion : null;
                          return (
                            <Fragment key={item.id}>
                            <tr>
                              <td className="px-3 py-2 font-semibold text-[#111827]">
                                <input type="hidden" name={`item_id_${i}`} value={item.id} />
                                {item.materialName}
                                <p className="text-xs font-normal text-[#4B5563]">
                                  {item.isExistingMaterial
                                    ? "Existing inventory material — added to its current balance."
                                    : "Not linked to Inventory — registered as a new material on receive."}
                                </p>
                                {q.conversion && (
                                  <p className="text-xs font-normal text-[#4B5563]">
                                    1 {q.purchaseUnit} = {fmtQty(q.conversion)} {q.requestedUnit}
                                  </p>
                                )}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums text-[#4B5563]">
                                {fmtQty(q.requestedQty)} {q.requestedUnit}
                                {q.conversion && (
                                  <p className="text-xs">
                                    ≈ {fmtQty(q.purchaseQty)} {q.purchaseUnit}
                                  </p>
                                )}
                              </td>
                              <td className="px-1.5 py-1">
                                <input
                                  name={`received_quantity_${i}`}
                                  type="number"
                                  step="any"
                                  min="0.0001"
                                  required
                                  placeholder="Count"
                                  value={draft.qty}
                                  onChange={(e) => updateReceiveDraft(item, { qty: e.target.value })}
                                  aria-label={`Received quantity in ${q.purchaseUnit}`}
                                  className="focus-ring w-full rounded border border-[#E5E7EB] px-2 py-1 text-right text-sm"
                                />
                                <p className="mt-0.5 text-right text-xs text-[#4B5563]">{q.purchaseUnit}</p>
                              </td>
                              {showReceivePrices && !mayEditPrices && (
                                <td data-readonly-receipt-price className="px-3 py-2 text-right tabular-nums text-[#111827]">
                                  {item.unitPrice !== null ? (
                                    <>
                                      <span className="font-semibold">{formatKwd(item.unitPrice)}</span>
                                      <p className="text-xs text-[#4B5563]">per {q.purchaseUnit}</p>
                                    </>
                                  ) : (
                                    "—"
                                  )}
                                </td>
                              )}
                              {mayEditPrices && (
                                <td className="px-1.5 py-1">
                                  <input
                                    name={`received_unit_price_${i}`}
                                    type="number"
                                    step="0.001"
                                    min="0"
                                    value={draft.price}
                                    onChange={(e) => updateReceiveDraft(item, { price: e.target.value })}
                                    aria-label={`Unit price per ${q.purchaseUnit}`}
                                    className="focus-ring w-full rounded border border-[#E5E7EB] px-2 py-1 text-right text-sm"
                                  />
                                  <p className="mt-0.5 text-right text-xs text-[#4B5563]">per {q.purchaseUnit}</p>
                                </td>
                              )}
                              <td className="px-3 py-2 text-right text-xs tabular-nums text-[#111827]">
                                <span className="font-semibold">
                                  {fmtQty(invQty)} {q.requestedUnit}
                                </span>
                                {data.canConfirmAmounts && unitCost !== null && (
                                  <p className="text-[#4B5563]">{formatUnitCost(unitCost)} KWD / {q.requestedUnit}</p>
                                )}
                              </td>
                            </tr>
                            {data.canConfirmAmounts && (
                              <tr>
                                <td colSpan={5} className="bg-[#FAFAFA] px-3 py-2">
                                  <div className="sticky left-3 max-w-[min(780px,calc(100vw-6rem))] text-sm">
                                    <div data-delivery-amounts className="flex flex-wrap items-end gap-x-6 gap-y-2">
                                      <dl className="flex min-w-0 flex-[1_1_16rem] flex-wrap gap-x-6 gap-y-1 text-xs text-[#4B5563] [&_dd]:text-sm [&_dd]:whitespace-nowrap [&_dd]:font-bold [&_dd]:tabular-nums [&_dd]:text-[#111827]">
                                        <div>
                                          <dt>{item.originalOrderTotal !== null ? "Rest of the order" : "Order total"} ({fmtQty(item.quantityRequested)} {q.purchaseUnit})</dt>
                                          <dd>{orderAmount !== null ? `${formatKwd(orderAmount)} KWD` : "—"}</dd>
                                          {item.originalOrderTotal !== null && <dd className="!text-xs !font-normal">Whole order was {formatKwd(item.originalOrderTotal)} KWD</dd>}
                                        </div>
                                        {partial && (
                                          <div>
                                            <dt>Suggested for this delivery ({fmtQty(qty)} {q.purchaseUnit})</dt>
                                            <dd>{formatKwd(calculated!)} KWD</dd>
                                          </div>
                                        )}
                                        {partial && left > 0 && (
                                          <div>
                                            <dt>Remaining after it ({fmtQty(left)} {q.purchaseUnit})</dt>
                                            <dd>{leftAmount !== null ? `${formatKwd(leftAmount)} KWD` : "—"}</dd>
                                          </div>
                                        )}
                                      </dl>
                                      <label className="text-xs font-bold text-[#4B5563]">
                                        Amount for this delivery (KWD) <span className="font-normal">Optional</span>
                                        <input
                                          name={`invoice_amount_${i}`}
                                          type="number"
                                          step="0.001"
                                          min="0"
                                          inputMode="decimal"
                                          value={draft.amount}
                                          onChange={(e) => updateReceiveDraft(item, { amount: e.target.value })}
                                          className="focus-ring mt-1 block w-40 rounded border border-[#E5E7EB] bg-white px-2 py-1.5 text-right text-sm font-normal"
                                        />
                                      </label>
                                    </div>
                                    {invoice !== null && price === null && (
                                      <p className="mt-2 text-xs font-semibold text-[#B91C1C]">Enter the unit price as well.</p>
                                    )}
                                    {wholeOrder !== null && (
                                      <div role="alert" data-whole-order className="mt-2 rounded-md border-2 border-[#DC2626] bg-red-50 px-3 py-2.5 text-[#991B1B]">
                                        <p className="font-bold">
                                          {formatKwd(invoice!)} KWD looks like the total of the whole order, not of this delivery.
                                        </p>
                                        <p className="mt-0.5">
                                          {left > 0
                                            ? `Only ${fmtQty(qty)} ${q.purchaseUnit} is received now, so the rest would be charged again.`
                                            : "Part of this order was already received, so that part would be charged again."}{" "}
                                          Enter the amount for this delivery only.{!mayEditPrices && " If the price really changed, ask the Maintenance Manager."}
                                        </p>
                                        <button
                                          type="button"
                                          onClick={() => updateReceiveDraft(item, { amount: calculated!.toFixed(3), choice: null })}
                                          className="mt-2 inline-flex min-h-[44px] items-center rounded-md border border-[#DC2626] bg-white px-4 text-sm font-bold text-[#991B1B] hover:bg-red-100 sm:min-h-[36px]"
                                        >
                                          Use {formatKwd(calculated!)} KWD
                                        </button>
                                      </div>
                                    )}
                                    {partial && invoice === null && (
                                      <label data-confirm-partial className="mt-2 flex min-h-[44px] items-center gap-2 rounded-md border-2 border-amber-400 bg-amber-50 px-3 py-2 font-semibold text-amber-900">
                                        <input
                                          type="checkbox"
                                          name={`amount_choice_${i}`}
                                          value="calculated"
                                          required
                                          checked={choice === "calculated"}
                                          onChange={(e) => updateReceiveDraft(item, { choice: e.target.checked ? { for: draftFigures(draft), value: "calculated" } : null })}
                                          className="h-4 w-4 shrink-0 accent-[#ED1C24]"
                                        />
                                        <span>
                                          {fmtQty(qty)} of {fmtQty(item.quantityRequested)} {q.purchaseUnit} ordered. Confirm {formatKwd(calculated!)} KWD for this
                                          delivery, or enter the amount on its invoice.
                                        </span>
                                      </label>
                                    )}
                                    {differs && wholeOrder === null && (
                                      <fieldset className="mt-2 rounded-md border-2 border-amber-400 bg-amber-50 px-3 py-2.5 text-amber-900">
                                        <legend className="sr-only">Confirm the correct amount for {item.materialName}</legend>
                                        <p className="font-bold">
                                          The amounts differ by {formatKwd(Math.abs(round3(invoice! - calculated!)))} KWD. Check the invoice and choose
                                          the correct amount for this delivery.
                                        </p>
                                        {(
                                          [
                                            ["invoice", `Amount entered: ${formatKwd(invoice!)} KWD`],
                                            ["calculated", `${calculatedLabel}: ${formatKwd(calculated!)} KWD`]
                                          ] as const
                                        ).map(([value, label]) => (
                                          <label key={value} className="mt-1.5 flex min-h-[32px] items-center gap-2 font-semibold">
                                            <input
                                              type="radio"
                                              name={`amount_choice_${i}`}
                                              value={value}
                                              required
                                              checked={choice === value}
                                              onChange={() => updateReceiveDraft(item, { choice: { for: draftFigures(draft), value } })}
                                              className="h-4 w-4 accent-[#ED1C24]"
                                            />
                                            {label}
                                          </label>
                                        ))}
                                        {choice === "invoice" && unitCost !== null && (
                                          <p className="mt-1 text-xs">
                                            Saved cost: {formatUnitCost(unitCost)} KWD per {q.requestedUnit} (amount ÷ quantity).
                                          </p>
                                        )}
                                      </fieldset>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <p className="mt-2 text-xs text-[#9CA3AF]">
                    All items are received together and added into inventory. Count what arrived and enter it in the unit shown
                    under each field, even if it is less than ordered; where an item is purchased in a different unit, it is converted to the request unit
                    shown under Added to Inventory.
                  </p>
                  {rest.length > 0 && (
                    <div data-rest-of-order className="mt-3 rounded-md border border-[#D1D5DB] px-4 py-2 text-sm text-[#111827]">
                      <p className="font-semibold">Still to come: {rest.join(", ")}. It stays on a new request.</p>
                      <label className="flex min-h-[44px] items-center gap-2 sm:min-h-[32px]">
                        <input type="checkbox" name="close_remaining" value="1" className="h-4 w-4 accent-[#ED1C24]" />
                        Nothing more is coming
                      </label>
                    </div>
                  )}
                  {priceRefused && (
                    <p role="alert" className="mt-3 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">
                      {priceRefused} Nothing was received yet. Check the prices shown, then add to inventory.
                    </p>
                  )}
                  <div className="mt-4 flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={submitting || waiting}
                      title={waiting ? "Confirm the correct amount first." : undefined}
                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md bg-[#111827] px-4 py-2 text-sm font-bold text-white hover:bg-[#2b2b2b] disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-0"
                    >
                      {submitting ? "Saving…" : "Add to Inventory"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setReceiving(false)}
                      className="rounded-md border border-[#E5E7EB] bg-white px-4 py-2 text-sm font-bold text-[#4B5563] hover:bg-gray-50"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </section>
          </div>

          <div className="shrink-0 border-t border-[#E5E7EB] px-5 py-4">
            <div className="flex flex-wrap items-center gap-2">
              {canStartVerify && (
                <button
                  type="button"
                  onClick={() => {
                    setVerifyResult(null);
                    setVerifying(true);
                  }}
                  className="inline-flex min-h-[44px] items-center rounded-md bg-[#ED1C24] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#c8141b] sm:min-h-0"
                >
                  Verify Price
                </button>
              )}
              {canStartReceive && (
                <button
                  type="button"
                  onClick={() => setReceiving(true)}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md bg-[#111827] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#2b2b2b] sm:min-h-0"
                >
                  Receive Materials
                </button>
              )}
              {data.justSubmitted ? (
                <>
                  {/* Same request, plain detail view — drops the submitted state. */}
                  <button
                    type="button"
                    onClick={() => router.replace(data.viewHref, { scroll: false })}
                    className={secondaryButton}
                  >
                    View Material Request
                  </button>
                  <Link href="/store/offline-inventory" className={secondaryButton}>
                    Go to Inventory Control
                  </Link>
                  <button type="button" onClick={close} className={secondaryButton}>
                    Back to Materials Requests
                  </button>
                </>
              ) : (
                <button type="button" onClick={close} className={secondaryButton}>
                  Close
                </button>
              )}
            </div>
            {canStartReceive && (
              <p className="mt-2 text-xs text-[#4B5563]">
                Use Receive Materials only when the physical materials are available in store.
              </p>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
