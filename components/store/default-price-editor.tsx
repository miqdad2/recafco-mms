"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Pencil, Plus } from "lucide-react";

import { getDefaultPriceHistoryAction, saveDefaultJobCardPriceAction } from "@/app/actions/material-master";
import type { BalanceItem } from "@/components/store/offline-inventory-types";
import { formatKuwaitDateTime } from "@/lib/format/kuwait-time";
import { DEFAULT_PRICE_HELP, DEFAULT_PRICE_LABEL, describeDefaultPrice, priceInputText, samePrice, type DefaultPriceChange } from "@/lib/store/default-price";
import { priceUnitLabel } from "@/lib/store/stock-unit-label";
import { parseMaterialUnitCost } from "@/lib/work-orders/material-cost-rules";

// Material Details — Default Job Card Price. Separate from Last Unit Cost and
// stock value: saving here changes neither (lib/backend/material-prices/default-prices.ts).

export function DefaultPriceEditor({ item, canEdit }: { item: BalanceItem; canEdit: boolean }) {
  const router = useRouter();
  const saved = item.default_job_card_price ?? null;
  // The newest value known here: from the page, a save, or a conflict answer.
  const [price, setPrice] = useState(saved);
  const [seenSaved, setSeenSaved] = useState(saved);
  if (seenSaved !== saved) {
    setSeenSaved(saved);
    setPrice(saved);
  }
  const [editing, setEditing] = useState(false);
  // The default the user is looking at while typing; sent with the save.
  const [expected, setExpected] = useState<number | null>(saved);
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ latest: number | null } | null>(null);
  const [history, setHistory] = useState<DefaultPriceChange[]>([]);

  useEffect(() => {
    let alive = true;
    getDefaultPriceHistoryAction(item.key)
      .then((r) => {
        if (alive && r.ok) setHistory(r.data);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [item.key, price]);

  const parsed = parseMaterialUnitCost(value);
  const unit = priceUnitLabel(item.unit);

  function open() {
    setValue(priceInputText(price));
    setExpected(price);
    setError(null);
    setConflict(null);
    setEditing(true);
  }

  async function save(expectedNow: number | null) {
    if (!parsed.ok) {
      setError(parsed.error.replace(/^Unit cost/, "Price"));
      return;
    }
    setError(null);
    setPending(true);
    try {
      const result = await saveDefaultJobCardPriceAction({ key: item.key, price: value, expected: expectedNow });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (result.data.status === "conflict") {
        setConflict({ latest: result.data.conflict.latest });
        setExpected(result.data.conflict.latest);
        setPrice(result.data.conflict.latest);
        return;
      }
      setPrice(result.data.latest);
      setConflict(null);
      setEditing(false);
      router.refresh();
    } catch {
      setError("Could not reach the server. The price was not changed.");
    } finally {
      setPending(false);
    }
  }

  const btn = "focus-ring inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md px-4 text-sm font-bold disabled:opacity-50";

  return (
    <section aria-label={DEFAULT_PRICE_LABEL} className="row-span-4 grid grid-rows-subgrid gap-y-3 rounded-md border border-[#D1D5DB] bg-white px-4 py-4">
      <div>
        <p className="text-sm font-bold text-[#4B5563]">{DEFAULT_PRICE_LABEL}</p>
        <p className="mt-1 text-2xl font-black tabular-nums text-[#111827]">
          {price === null ? <span className="text-xl font-bold text-[#4B5563]">Not set</span> : <>{price.toFixed(3)} <span className="text-base font-semibold text-[#4B5563]">KWD per {unit}</span></>}
        </p>
      </div>
      <p className="text-sm text-[#4B5563]">{DEFAULT_PRICE_HELP}</p>

      <div>
        {canEdit && !editing && (
          <button type="button" onClick={open} className={`${btn} w-full bg-[#ED1C24] text-white hover:bg-[#c8181e] sm:w-auto`}>
            {price === null ? <Plus className="h-4 w-4" aria-hidden /> : <Pencil className="h-4 w-4" aria-hidden />}
            {price === null ? "Add Job Card Price" : "Edit Job Card Price"}
          </button>
        )}
        {editing && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!conflict) void save(expected);
            }}
          >
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label={`${DEFAULT_PRICE_LABEL} in KWD per ${unit}`}
                aria-invalid={!parsed.ok || undefined}
                autoFocus
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  setError(null);
                }}
                placeholder="Enter amount"
                className={`focus-ring h-11 w-36 rounded-md border px-3 text-right text-base tabular-nums ${parsed.ok ? "border-[#D1D5DB]" : "border-red-400"}`}
              />
              <span className="text-sm font-semibold text-[#4B5563]">KWD per {unit}</span>
              {!conflict && (
                <>
                  <button type="submit" disabled={pending || !parsed.ok || samePrice(parsed.value, price)} className={`${btn} bg-[#ED1C24] text-white hover:bg-[#c8181e]`}>
                    {pending && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />}
                    {pending ? "Saving…" : "Save Price"}
                  </button>
                  <button type="button" disabled={pending} onClick={() => setEditing(false)} className={`${btn} border border-[#D1D5DB] bg-white text-[#111827] hover:bg-gray-50`}>
                    Cancel
                  </button>
                </>
              )}
            </div>
            {price !== null && !conflict && <p className="mt-1.5 text-sm text-[#4B5563]">Leave it blank and save to remove the default price.</p>}
            {conflict && (
              <div role="alert" className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                <p className="font-semibold">Another user changed this price. It is now {describeDefaultPrice(conflict.latest, unit)}.</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" disabled={pending || !parsed.ok} onClick={() => save(conflict.latest)} className={`${btn} bg-[#ED1C24] text-white hover:bg-[#c8181e]`}>
                    {parsed.ok && parsed.value === null ? "Remove it" : `Replace with ${parsed.ok ? priceInputText(parsed.value) : "…"}`}
                  </button>
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => {
                      setConflict(null);
                      setEditing(false);
                      router.refresh();
                    }}
                    className={`${btn} border border-[#D1D5DB] bg-white text-[#111827] hover:bg-gray-50`}
                  >
                    Keep the latest price
                  </button>
                </div>
              </div>
            )}
            {(error || !parsed.ok) && (
              <p role="alert" className="mt-1.5 text-sm font-semibold text-[#B91C1C]">
                {error ?? (parsed.ok ? "" : parsed.error.replace(/^Unit cost/, "Price"))}
              </p>
            )}
          </form>
        )}
      </div>

      {history.length > 0 && (
        <details>
          <summary className="focus-ring inline-flex min-h-11 cursor-pointer items-center rounded text-sm font-bold text-[#111827]">Price changes</summary>
          <ul className="space-y-1 text-sm text-[#4B5563]">
            {history.map((h) => (
              <li key={h.id}>
                {formatKuwaitDateTime(h.at)} — {h.by}: {h.previous === null ? "Not set" : h.previous.toFixed(3)} → <strong className="text-[#111827]">{h.next === null ? "Removed" : h.next.toFixed(3)}</strong>
                {h.source === "job_card" ? ` (from Job Card${h.jobCard?.number ? ` ${h.jobCard.number}` : ""})` : " (from Inventory Control)"}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
