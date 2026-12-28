"use client";

import { useState, useTransition } from "react";

import { verifyGeneralInventoryRequestPricesAction } from "@/app/actions/general-inventory-requests";
import { pricePerStockUnitOf } from "@/lib/materials/receipt-price";
import { priceInputText, samePrice } from "@/lib/store/default-price";
import { parseMaterialUnitCost } from "@/lib/work-orders/material-cost-rules";

export type VerifyPriceLine = {
  id: string;
  materialName: string;
  quantityLabel: string;
  unitPrice: number;
  unit: string;
  inventoryUnit: string | null;
  conversionQuantity: number | null;
};

const stockPrice = (price: number, line: VerifyPriceLine) =>
  `${Number(pricePerStockUnitOf(price, line.conversionQuantity).toFixed(6)).toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 6 })} KWD per ${line.inventoryUnit ?? line.unit}`;

// Verify Price for a pending standalone Materials Request. Saves the price
// only: nothing is received and the request stays Pending.
export function VerifyRequestPriceForm({
  requestId,
  lines,
  onDone,
  onRefused,
  onCancel
}: {
  requestId: string;
  lines: VerifyPriceLine[];
  onDone: () => void;
  /** Refused by the server: the parent shows the message and loads the latest prices. */
  onRefused: (message: string) => void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();
  const valueOf = (line: VerifyPriceLine) => typed[line.id] ?? priceInputText(line.unitPrice);

  function confirm() {
    if (saving) return;
    const bad = lines.find((line) => {
      const p = parseMaterialUnitCost(valueOf(line));
      return !p.ok || p.value === null;
    });
    if (bad) {
      setError(`Enter a price of 0 or more, with up to 3 decimals, for ${bad.materialName}.`);
      return;
    }
    setError(null);
    startSaving(async () => {
      const result = await verifyGeneralInventoryRequestPricesAction({
        requestId,
        items: lines.map((line) => ({
          itemId: line.id,
          confirmedPrice: valueOf(line),
          shown: { unitPrice: line.unitPrice, unit: line.unit, inventoryUnit: line.inventoryUnit, conversionQuantity: line.conversionQuantity }
        }))
      });
      if (result.ok) onDone();
      else onRefused(result.error);
    });
  }

  return (
    <form
      aria-label="Verify Price"
      onSubmit={(e) => {
        e.preventDefault();
        confirm();
      }}
    >
      <p className="mb-3 text-sm text-[#4B5563]">Keep the original price or enter the correct one. No stock is received.</p>
      <ul className="space-y-3">
        {lines.map((line) => {
          const parsed = parseMaterialUnitCost(valueOf(line));
          const price = parsed.ok ? parsed.value : null;
          const inputId = `verify-price-${line.id}`;
          return (
            <li key={line.id} className="rounded-md border border-[#E5E7EB] p-4">
              <p className="break-words text-sm font-bold text-[#111827]">{line.materialName}</p>
              <dl className="mt-2 grid gap-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs text-[#4B5563]">Requested quantity</dt>
                  <dd className="font-semibold tabular-nums text-[#111827]">{line.quantityLabel}</dd>
                </div>
                <div>
                  <dt className="text-xs text-[#4B5563]">Original price</dt>
                  <dd className="font-semibold tabular-nums text-[#111827]">
                    {line.unitPrice.toFixed(3)} KWD per {line.unit}
                  </dd>
                  <dd className="text-xs tabular-nums text-[#4B5563]">
                    {line.conversionQuantity && (
                      <>
                        1 {line.unit} = {line.conversionQuantity} {line.inventoryUnit ?? line.unit} ·{" "}
                      </>
                    )}
                    {stockPrice(line.unitPrice, line)}
                  </dd>
                </div>
              </dl>
              <label htmlFor={inputId} className="mt-3 block text-xs font-bold text-[#111827]">
                Confirmed price (KWD per {line.unit})
              </label>
              <div className="mt-1 flex flex-wrap items-center gap-3">
                <input
                  id={inputId}
                  inputMode="decimal"
                  autoComplete="off"
                  value={valueOf(line)}
                  onChange={(e) => setTyped((prev) => ({ ...prev, [line.id]: e.target.value }))}
                  aria-invalid={price === null}
                  className="focus-ring min-h-[44px] w-36 rounded-md border border-[#E5E7EB] px-3 py-2 text-right text-sm tabular-nums"
                />
                <p aria-live="polite" className="text-sm tabular-nums text-[#4B5563]">
                  {price === null ? "Enter a price" : `= ${stockPrice(price, line)}${samePrice(price, line.unitPrice) ? "" : " (corrected)"}`}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
      {error && (
        <p role="alert" className="mt-3 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">
          {error}
        </p>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex min-h-[44px] items-center rounded-md bg-[#ED1C24] px-4 py-2 text-sm font-bold text-white hover:bg-[#c8141b] disabled:opacity-60"
        >
          {saving ? "Saving…" : "Confirm Price"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="inline-flex min-h-[44px] items-center rounded-md border border-[#E5E7EB] bg-white px-4 py-2 text-sm font-bold text-[#4B5563] hover:bg-gray-50"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
