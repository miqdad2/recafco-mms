"use client";

import { describeDefaultPrice, priceInputText, samePrice, USE_AS_DEFAULT_LABEL } from "@/lib/store/default-price";

// "Use this price for future Job Cards" under one Inventory material line, on
// the New and Edit Job Card forms. Never ticked by the form itself; the default
// is changed only when the Job Card is saved with it ticked. When another
// user changed the default meanwhile, the user must choose which price stays.

export type DefaultChoice = {
  /** The default the form knows (sent with the save, so a change by someone else is noticed). */
  seen: number | null;
  use: boolean;
  /** The last save was stopped: the default is now `seen`, and a choice is needed. */
  conflict: boolean;
};

export const NO_DEFAULT_CHOICE: DefaultChoice = { seen: null, use: false, conflict: false };

export function UseAsDefaultPrice({
  names,
  choice,
  price,
  unit,
  material,
  onChange,
}: {
  names: { use: string; seen: string };
  choice: DefaultChoice;
  /** The line's price now; null = blank or not valid. */
  price: number | null;
  unit: string;
  material: string;
  onChange: (choice: DefaultChoice) => void;
}) {
  // Nothing to save as a default: no price, or the default already is this price.
  if (price === null || samePrice(price, choice.seen)) return null;
  const btn = "focus-ring inline-flex min-h-11 items-center rounded-md px-3 text-sm font-bold";
  return (
    <div>
      {choice.use && !choice.conflict ? (
        <>
          <input type="hidden" name={names.use} value="1" />
          <input type="hidden" name={names.seen} value={priceInputText(choice.seen)} />
        </>
      ) : null}
      {choice.conflict ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-amber-900">
          <span className="font-semibold">Another user changed the default price. It is now {describeDefaultPrice(choice.seen, unit)}.</span>
          <button type="button" onClick={() => onChange({ ...choice, use: true, conflict: false })} className={`${btn} bg-[#ED1C24] text-white hover:bg-red-700`}>
            Replace with {price.toFixed(3)}
          </button>
          <button type="button" onClick={() => onChange({ ...choice, use: false, conflict: false })} className={`${btn} border border-[#D1D5DB] bg-white text-[#111827] hover:bg-gray-50`}>
            Keep the default
          </button>
        </div>
      ) : (
        <label className="inline-flex min-h-11 cursor-pointer flex-wrap items-center gap-x-2 text-sm text-[#111827]">
          <input
            type="checkbox"
            checked={choice.use}
            onChange={(e) => onChange({ ...choice, use: e.target.checked })}
            aria-label={`${USE_AS_DEFAULT_LABEL} — ${material}`}
            className="h-5 w-5 shrink-0 accent-[#ED1C24]"
          />
          <span className="font-semibold">{USE_AS_DEFAULT_LABEL}</span>
          <span className="text-[#6B7280]">{choice.seen === null ? "(no default price yet)" : `(default now: ${choice.seen.toFixed(3)} KWD per ${unit})`}</span>
        </label>
      )}
    </div>
  );
}
