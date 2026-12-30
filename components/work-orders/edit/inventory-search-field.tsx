"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Search } from "lucide-react";

import { browseInventoryForJobCardAction } from "@/app/actions/offline-inventory";
import type { InventoryPickerPage } from "@/lib/store/inventory-picker";
import type { OfflineInventorySearchMatch } from "@/lib/store/offline-inventory-data";

// "Add from Inventory" on Edit Job Card > Materials: type a name or part
// number and choose from the list. Same server search, permission and cost
// rule as the Inventory picker; "Browse" opens that picker with its filters.
// The field has no name, so it is never part of the saved form.

const SHOWN = 8;
const MIN_LETTERS = 2;
const LIST_ID = "add-inventory-results";
const qty = (n: number) => String(Math.round(n * 1000) / 1000);

export function InventorySearchField({
  disabled,
  describedBy,
  isOnCard,
  onPick,
  onBrowse,
}: {
  disabled: boolean;
  describedBy?: string;
  isOnCard: (m: OfflineInventorySearchMatch) => boolean;
  onPick: (m: OfflineInventorySearchMatch) => void;
  onBrowse: () => void;
}) {
  const [query, setQuery] = useState("");
  // The answer and the text it belongs to: an answer to older text is not shown.
  const [answer, setAnswer] = useState<{ text: string; page: InventoryPickerPage | null } | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const boxRef = useRef<HTMLDivElement>(null);
  const text = query.trim();
  const ready = text.length >= MIN_LETTERS;

  useEffect(() => {
    if (!ready) return;
    let current = true;
    const timer = setTimeout(() => {
      browseInventoryForJobCardAction({ search: text, category: "", location: "", stock: "all", page: 1 })
        .then((page) => current && setAnswer({ text, page }))
        .catch(() => current && setAnswer({ text, page: null }));
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [text, ready]);

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  const current = ready && answer?.text === text ? answer : null;
  const loading = ready && !current;
  const items = current?.page?.items.slice(0, SHOWN) ?? [];
  const showPanel = open && ready && !disabled;

  function pick(index: number) {
    const item = items[index];
    if (!item || isOnCard(item.match)) return;
    onPick(item.match);
    setQuery("");
    setOpen(false);
    setActive(-1);
  }

  return (
    <div ref={boxRef} className="relative min-w-0 flex-1 basis-full sm:basis-80">
      <label htmlFor="add-inventory-search" className="mb-1 block text-sm font-semibold text-[#111827]">Add from Inventory</label>
      <div className="flex">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#6B7280]" aria-hidden="true" />
          <input
            id="add-inventory-search"
            type="search"
            role="combobox"
            aria-expanded={showPanel && items.length > 0}
            aria-controls={LIST_ID}
            aria-autocomplete="list"
            aria-activedescendant={showPanel && active >= 0 && items[active] ? `${LIST_ID}-${active}` : undefined}
            aria-describedby={describedBy}
            value={query}
            disabled={disabled}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(-1);
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onKeyDown={(e) => {
              // Enter chooses a material; it never saves the Job Card.
              if (e.key === "Enter") {
                e.preventDefault();
                pick(active);
              } else if (e.key === "Escape" && showPanel) {
                e.preventDefault();
                setOpen(false);
              } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length > 0) {
                e.preventDefault();
                setOpen(true);
                setActive((a) => (e.key === "ArrowDown" ? (a + 1) % items.length : (a <= 0 ? items.length : a) - 1));
              }
            }}
            onBlur={(e) => {
              if (!boxRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
            }}
            placeholder="Search by material name or part number"
            autoComplete="off"
            className="focus-ring h-11 w-full rounded-l-md border border-[#D1D5DB] bg-white pl-9 pr-8 text-base text-[#111827] placeholder:text-[#6B7280] disabled:cursor-not-allowed disabled:bg-[#F3F4F6] sm:text-sm"
          />
          {loading ? <Loader2 className="absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-[#6B7280] motion-reduce:animate-none" aria-hidden="true" /> : null}
        </div>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            onBrowse();
          }}
          disabled={disabled}
          aria-label="Browse Inventory"
          className="focus-ring -ml-px h-11 shrink-0 rounded-r-md border border-[#D1D5DB] bg-[#F9FAFB] px-3 text-sm font-bold text-[#111827] hover:bg-gray-100 disabled:cursor-not-allowed disabled:text-[#6B7280]"
        >
          Browse
        </button>
      </div>
      {showPanel ? (
        <div className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-md border border-[#D1D5DB] bg-white shadow-lg">
          <ul id={LIST_ID} role="listbox" aria-label="Inventory materials" className="max-h-72 divide-y divide-[#F3F4F6] overflow-y-auto">
            {items.map((item, i) => {
              const listed = isOnCard(item.match);
              return (
                <li
                  key={item.key}
                  id={`${LIST_ID}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  aria-disabled={listed}
                  // Keeps the focus in the search field until the choice is made.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(i)}
                  className={`flex min-h-11 items-center justify-between gap-3 px-3 py-2 text-sm ${listed ? "cursor-not-allowed opacity-70" : "cursor-pointer hover:bg-gray-50"} ${i === active ? "bg-gray-100" : ""}`}
                >
                  <span className="min-w-0">
                    <span className="block break-words font-semibold text-[#111827]">{item.name}</span>
                    <span className="block break-words text-xs text-[#4B5563]">{item.partNumber ? `Part No. ${item.partNumber}` : item.itemCode ? `Item Code ${item.itemCode}` : "No part number"}</span>
                  </span>
                  <span className="shrink-0 text-right text-xs font-semibold text-[#4B5563]">{listed ? "Already on this Job Card" : `In stock: ${qty(item.balance)} ${item.unit}`}</span>
                </li>
              );
            })}
          </ul>
          <p role="status" className={items.length > 0 && current?.page && current.page.total <= items.length ? "sr-only" : "px-3 py-2 text-sm text-[#4B5563]"}>
            {loading
              ? "Searching…"
              : !current?.page
                ? "Inventory could not be searched. Please try again."
                : current.page.total === 0
                  ? "No Inventory material found. If it is not kept in the store, use Add Manual Material."
                  : current.page.total > items.length
                    ? `Showing ${items.length} of ${current.page.total.toLocaleString("en-US")}. Type more, or use Browse.`
                    : `${current.page.total} found`}
          </p>
        </div>
      ) : null}
    </div>
  );
}
