"use client";

import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { AlertCircle, Loader2 } from "lucide-react";

import { addOpeningStockAction, type OfflineMovementState } from "@/app/actions/offline-inventory";
import { MATERIAL_CATEGORIES, UNITS, inputCls as inp, labelCls as lbl } from "@/components/store/offline-inventory-types";
import type { OpeningStockTarget } from "@/lib/backend/store/register-material";
import { cn } from "@/lib/utils";

const secondaryLink =
  "inline-flex min-h-[44px] items-center rounded-md border border-[#D1D5DB] bg-white px-4 text-sm font-bold text-[#111827] hover:bg-gray-50";

// existing: the material is fixed; only quantity, location and notes are
// entered, and the server takes its identity from the key.
export function OpeningStockForm({ existing = null }: { existing?: OpeningStockTarget | null }) {
  const router = useRouter();
  const [state, formAction, isPending] = useActionState<OfflineMovementState, FormData>(
    addOpeningStockAction,
    null
  );
  const [unit, setUnit] = useState("PCS");
  const [category, setCategory] = useState("");

  useEffect(() => {
    if (state?.ok) {
      router.push("/store/offline-inventory?success=opening-stock-saved");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.ok]);

  // The message sits above a long form: bring it into view.
  const messageRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state?.ok === false) {
      messageRef.current?.focus({ preventScroll: true });
      messageRef.current?.scrollIntoView({ block: "center" });
    }
  }, [state]);

  // Recorded before the page opened, or by someone else while it was open.
  const refused = state?.ok === false ? state.existing : undefined;
  const recorded = existing && !state?.ok ? [existing, refused].find((m) => m && m.openingStock > 0) : undefined;
  if (recorded) {
    return (
      <div className="mx-auto w-full max-w-2xl rounded-md border border-[#E5E7EB] bg-white p-6 text-sm text-[#111827] shadow-sm">
        <p className="font-bold">Opening stock is already recorded for {recorded.name}.</p>
        <p className="mt-1">
          Recorded: {recorded.openingStock} {recorded.unit}. For a new delivery, use Receive Materials.
        </p>
        <Link
          href={`/store/offline-inventory?material=${encodeURIComponent(recorded.key)}`}
          className={cn(secondaryLink, "mt-4")}
        >
          Open existing material
        </Link>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-2xl rounded-md border border-[#E5E7EB] bg-white p-6 shadow-sm">
      {/* Submitted by hand: a form action would clear what was typed when the
          save is refused. */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (isPending) return;
          const data = new FormData(e.currentTarget);
          startTransition(() => formAction(data));
        }}
        className="space-y-4"
      >
        {state?.ok === false && (
          <div ref={messageRef} tabIndex={-1} role="alert" className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <div>
              <p>{state.error}</p>
              {state.existing && (
                <>
                  <p className="mt-1 text-[#111827]">
                    <strong>{state.existing.name}</strong> · {state.existing.unit}
                    {state.existing.itemCode ? ` · Item Code ${state.existing.itemCode}` : ""} · Balance {state.existing.balance} {state.existing.unit}
                  </p>
                  <p className="mt-1">Nothing was saved.</p>
                  {!state.existing.archived && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Link href={`/store/offline-inventory?material=${encodeURIComponent(state.existing.key)}`} className={secondaryLink}>
                        Open existing material
                      </Link>
                      {state.existing.canAddOpeningStock && !existing && (
                        <Link href={`/store/offline-inventory/opening-stock?material=${encodeURIComponent(state.existing.key)}`} className={secondaryLink}>
                          Add opening stock to it
                        </Link>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {existing ? (
          <div className="rounded-md bg-[#F5F6F8] px-3 py-2.5 text-sm">
            <input type="hidden" name="material_key" value={existing.key} />
            <p className="font-bold text-[#111827]">{existing.name}</p>
            <p className="mt-0.5 text-[#4B5563]">
              {existing.itemCode ? `Item Code ${existing.itemCode} · ` : ""}Balance {existing.balance} {existing.unit}
            </p>
            <p className="mt-1 text-[#4B5563]">
              Enter only stock already in store that was never recorded. For a new delivery, use Receive Materials.
            </p>
          </div>
        ) : (
          <>
        {/* Material Name */}
        <div>
          <label htmlFor="os-name" className={lbl}>
            Material Name <span className="text-[#ED1C24]">*</span>
          </label>
          <input
            id="os-name"
            type="text"
            name="manual_material_name"
            required
            placeholder="e.g. Hydraulic Hose 12 mm"
            className={inp}
            disabled={isPending}
          />
        </div>

        {/* Category */}
        <div>
          <label htmlFor="os-category" className={lbl}>
            Category <span className="text-[#ED1C24]">*</span>
          </label>
          <select
            id="os-category"
            name="category"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            required
            className={inp}
            disabled={isPending}
          >
            <option value="" disabled>Select a category</option>
            {MATERIAL_CATEGORIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>

        {/* Part Number */}
        <div>
          <label htmlFor="os-partnum" className={lbl}>Part Number</label>
          <input
            id="os-partnum"
            type="text"
            name="manual_part_number"
            placeholder="Optional"
            className={inp}
            disabled={isPending}
          />
        </div>

        {/* SS Rec. Code */}
        <div>
          <label htmlFor="os-sscode" className={lbl}>SS Rec. Code</label>
          <input
            id="os-sscode"
            type="text"
            name="ss_rec_code"
            placeholder="Optional"
            className={inp}
            disabled={isPending}
          />
          <p className="mt-1 text-xs text-[#9CA3AF]">Reserved for SAP material/reference mapping.</p>
        </div>

          </>
        )}

        {/* Initial Quantity + Unit */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="os-qty" className={lbl}>
              Initial Quantity <span className="text-[#ED1C24]">*</span>
            </label>
            <input
              id="os-qty"
              type="number"
              name="quantity"
              min="1"
              step="1"
              inputMode="numeric"
              required
              placeholder="0"
              className={inp}
              disabled={isPending}
            />
            <p className="mt-1 text-xs text-[#9CA3AF]">Enter quantity already available when adding this material.</p>
          </div>
          <div>
            <label htmlFor="os-unit" className={lbl}>
              Unit <span className="text-[#ED1C24]">*</span>
            </label>
            {existing ? (
              <p id="os-unit" className={cn(inp, "bg-gray-50 font-semibold")}>{existing.unit}</p>
            ) : (
            <select
              id="os-unit"
              name="unit"
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
              required
              className={inp}
              disabled={isPending}
            >
              {UNITS.map((u) => (
                <option key={u} value={u}>{u}</option>
              ))}
            </select>
            )}
          </div>
        </div>

        {/* Location / Bin */}
        <div>
          <label htmlFor="os-location" className={lbl}>Location / Bin</label>
          <input
            id="os-location"
            type="text"
            name="location"
            placeholder="Optional — e.g. Shelf A3, Store Room 2"
            className={inp}
            disabled={isPending}
          />
        </div>

        {/* Reference / Note */}
        <div>
          <label htmlFor="os-refnote" className={lbl}>Reference / Note</label>
          <input
            id="os-refnote"
            type="text"
            name="reference_note"
            placeholder="Optional"
            className={inp}
            disabled={isPending}
          />
        </div>

        {/* Remarks */}
        <div>
          <label htmlFor="os-remarks" className={lbl}>Remarks</label>
          <textarea
            id="os-remarks"
            name="remarks"
            rows={2}
            placeholder="Optional notes"
            className={cn(inp, "resize-none")}
            disabled={isPending}
          />
        </div>

        <div className="flex items-center gap-2 border-t border-[#F3F4F6] pt-4">
          <button
            type="submit"
            disabled={isPending}
            className="flex flex-1 items-center justify-center gap-2 rounded-md bg-[#ED1C24] py-2.5 text-sm font-bold text-white transition hover:bg-red-700 disabled:opacity-60 sm:flex-none sm:px-8"
          >
            {isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            {isPending ? "Saving…" : "Save Opening Stock"}
          </button>
          <Link
            href="/store/offline-inventory"
            className="rounded-md border border-[#E5E7EB] bg-white px-4 py-2.5 text-sm font-bold text-[#4B5563] transition hover:bg-gray-50"
          >
            Cancel
          </Link>
        </div>
      </form>
    </div>
  );
}
