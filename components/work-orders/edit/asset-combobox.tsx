"use client";

import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";

import { findAssets, type JobCardAssetChoice } from "@/lib/work-orders/job-card-asset";

// Machine / Asset on Edit Job Card: click and type, choose from the list.
// Same field and keyboard behaviour as "Add from Inventory" on the Materials
// tab. It has no name, so what is typed is never part of the saved form, and
// closing the list without choosing changes nothing.

export const ASSET_FIELD_ID = "job-card-asset";
const LIST_ID = "job-card-asset-results";
const SHOWN = 50;
export const NO_ASSET_LABEL = "No asset selected";
const labelOf = (a: JobCardAssetChoice | null) => (a ? `${a.code} - ${a.name}` : "");
const has = (value: string, query: string) => query.length > 1 && value.toLowerCase().includes(query);

export function AssetCombobox({ assets, selected, onChoose }: { assets: JobCardAssetChoice[]; selected: JobCardAssetChoice | null; onChoose: (asset: JobCardAssetChoice | null) => void }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const label = labelOf(selected);
  const text = query.trim().toLowerCase();
  const found = findAssets(assets, text);
  // null is "No asset selected", offered before a search is typed.
  const options: Array<JobCardAssetChoice | null> = [...(text ? [] : [null]), ...found.slice(0, SHOWN)];

  function show() {
    if (open) return;
    setQuery("");
    setActive(-1);
    setOpen(true);
  }
  function choose(index: number) {
    const option = options[index];
    if (option === undefined) return;
    setOpen(false);
    if ((option?.id ?? "") !== (selected?.id ?? "")) onChoose(option);
  }

  // The Save bar covers the bottom of the page: make room for the list.
  useEffect(() => {
    const box = boxRef.current;
    if (open && box && box.getBoundingClientRect().bottom + 380 > window.innerHeight) box.scrollIntoView({ block: "start" });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  useEffect(() => {
    if (open && active >= 0) listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  return (
    <div ref={boxRef} className="relative min-w-0 scroll-mt-20">
      <label htmlFor={ASSET_FIELD_ID} className="text-sm font-semibold text-[#111827]">Machine / Asset</label>
      <div className="relative mt-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#6B7280]" aria-hidden="true" />
        <input
          id={ASSET_FIELD_ID}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={LIST_ID}
          aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 && active < options.length ? `${LIST_ID}-${active}` : undefined}
          aria-describedby={`${ASSET_FIELD_ID}-help`}
          value={open ? query : label}
          onChange={(e) => {
            // Typing is not an edit of the Job Card.
            e.stopPropagation();
            const value = e.target.value;
            // Typed while the list was closed: only what was added to the asset's name.
            setQuery(open ? value : value.startsWith(label) ? value.slice(label.length) : value.endsWith(label) ? value.slice(0, -label.length) : "");
            setActive(-1);
            setOpen(true);
          }}
          onFocus={show}
          onClick={show}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              // Enter chooses an asset; it never saves the Job Card.
              e.preventDefault();
              if (!open) show();
              else choose(active >= 0 ? active : text && found.length === 1 ? 0 : -1);
            } else if (e.key === "Escape" && open) {
              e.preventDefault();
              setOpen(false);
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (!open) show();
              else if (options.length) setActive((a) => (e.key === "ArrowDown" ? (a + 1) % options.length : (a <= 0 ? options.length : a) - 1));
            }
          }}
          onBlur={(e) => {
            if (!boxRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
          }}
          placeholder={open && selected ? "Code, name, plate, chassis or file number" : open ? "Search by code, name, plate or serial" : NO_ASSET_LABEL}
          autoComplete="off"
          className="focus-ring min-h-11 w-full rounded-md border border-[#E5E7EB] bg-white py-2 pl-9 pr-3 text-base text-[#111827] placeholder:text-[#6B7280] sm:text-sm"
        />
      </div>
      {open ? (
        <div className="absolute inset-x-0 top-full z-30 mt-1 overflow-hidden rounded-md border border-[#D1D5DB] bg-white shadow-lg">
          <ul ref={listRef} id={LIST_ID} role="listbox" aria-label="Machines and assets" className="max-h-72 divide-y divide-[#F3F4F6] overflow-y-auto">
            {options.map((a, i) => {
              const current = (a?.id ?? "") === (selected?.id ?? "");
              return (
                <li
                  key={a?.id ?? "none"}
                  id={`${LIST_ID}-${i}`}
                  role="option"
                  aria-selected={current}
                  // Keeps the focus in the search field until the choice is made.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(i)}
                  className={`flex min-h-11 cursor-pointer items-center justify-between gap-3 px-3 py-2 text-sm hover:bg-gray-50 ${i === active ? "bg-gray-100" : ""}`}
                >
                  {a ? (
                    <span className="min-w-0">
                      <span className="block break-words font-semibold text-[#111827]">{labelOf(a)}</span>
                      <span className="block break-words text-xs text-[#4B5563]">
                        {[
                          a.plate ? `Plate ${a.plate}` : "No plate",
                          a.location ? `${a.atSite ? "At site: " : ""}${a.location}` : "No location",
                          ...(has(a.serial, text) ? [`Serial ${a.serial}`] : []),
                          ...(has(a.chassis, text) ? [`Chassis ${a.chassis}`] : []),
                          ...(has(a.fileNo, text) ? [`File No. ${a.fileNo}`] : []),
                        ].join(" · ")}
                      </span>
                    </span>
                  ) : (
                    <span className="font-semibold text-[#4B5563]">{NO_ASSET_LABEL}</span>
                  )}
                  {current ? <span className="shrink-0 text-xs font-bold text-[#4B5563]">Selected</span> : null}
                </li>
              );
            })}
          </ul>
          <p role="status" className={found.length > 0 && found.length <= SHOWN ? "sr-only" : "px-3 py-2 text-sm text-[#4B5563]"}>
            {found.length === 0
              ? `No asset matches “${query.trim()}”. Try the asset code, plate or chassis number.`
              : found.length > SHOWN
                ? `Showing ${SHOWN} of ${found.length}. Type more to narrow the list.`
                : `${found.length} found`}
          </p>
        </div>
      ) : null}
    </div>
  );
}
