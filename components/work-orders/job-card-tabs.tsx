"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";

// Job Card Detail tabs (Overview, Assignment & Work Time, Materials,
// Attachments, Closure, History). Same tabs, same ?tab= links as before —
// only easier to read and hit: 16 px semibold (15 px on phones), 48 px tall,
// 3 px red indicator under the active tab on a very light red background.
// When the tabs are wider than the screen only this bar scrolls sideways
// (never the page), and the active tab is scrolled into view.
//
// Active label #D41B26: #E51F2B on the light red tint is about 4.4:1 (below
// WCAG AA for 16 px text); the indicator and focus ring use #E51F2B.

export function JobCardTabs({
  tabs,
  activeTab,
  hrefFor,
  label = "Job Card sections",
}: {
  tabs: readonly { id: string; label: string }[];
  activeTab: string;
  hrefFor: Record<string, string>;
  // Also used by Asset Detail ("Asset sections").
  label?: string;
}) {
  const activeRef = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab]);

  return (
    <nav aria-label={label} className="overflow-x-auto overscroll-x-contain border-t border-[#EEF2F6]">
      <div className="flex min-w-max gap-1 px-2">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTab;
          return (
            <Link
              key={tab.id}
              ref={isActive ? activeRef : undefined}
              href={hrefFor[tab.id]}
              aria-current={isActive ? "page" : undefined}
              className={`inline-flex min-h-12 items-center whitespace-nowrap rounded-t-md border-b-[3px] px-[18px] text-[15px] font-semibold leading-tight transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#E51F2B] sm:px-5 sm:text-base ${
                isActive
                  ? "border-[#E51F2B] bg-[#FFF5F5] text-[#D41B26]"
                  : "border-transparent text-[#1F2937] hover:bg-[#F4F6F9] hover:text-[#111827]"
              }`}
            >
              {tab.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
