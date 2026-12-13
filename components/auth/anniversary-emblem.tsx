"use client";

import { useSyncExternalStore } from "react";

import { COMPANY_FOUNDING_YEAR, getAnniversaryYears, msUntilNextKuwaitYear } from "@/lib/brand/company-anniversary";

// setTimeout overflows (fires at once) past 2^31-1 ms, about 24.8 days.
const MAX_TIMEOUT_MS = 2_147_483_647;

// Re-render at Kuwait New Year so a login page left open across 1 January
// shows the new number with no reload or redeploy. A sleeping device can
// delay timers, so the value is also checked again whenever the tab comes back.
function subscribe(onChange: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(() => {
      onChange();
      schedule();
    }, Math.min(msUntilNextKuwaitYear() + 1_000, MAX_TIMEOUT_MS));
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") onChange();
  };
  schedule();
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

// Laurel leaves up each side of the wreath (left side; the right mirrors it),
// from the bottom stem to near the top, each tilted outward like a laurel.
// Fixed precision so server and client markup are identical.
const LEAVES = Array.from({ length: 6 }, (_, i) => {
  const deg = 108 + i * 22;
  const angle = (deg * Math.PI) / 180;
  const x = 24 + 18.5 * Math.cos(angle);
  const y = 24 + 18.5 * Math.sin(angle);
  return { x: x.toFixed(2), y: y.toFixed(2), rotate: (deg + 90 - 28).toFixed(1) };
});

type AnniversaryEmblemProps = {
  /** Server-computed value used for the first render, then replaced by the client clock. */
  initialYears: number;
};

export function AnniversaryEmblem({ initialYears }: AnniversaryEmblemProps) {
  const years = useSyncExternalStore(subscribe, () => getAnniversaryYears(), () => initialYears);

  return (
    <span className="flex items-center gap-3">
      <span className="sr-only">
        {years} years of industrial excellence, since {COMPANY_FOUNDING_YEAR}
      </span>
      <span className="relative flex size-[54px] shrink-0 items-center justify-center" aria-hidden="true">
        <svg viewBox="0 0 48 48" className="absolute inset-0 size-full text-[#D5DCE6]" fill="currentColor">
          {[false, true].map((mirrored) => (
            <g key={String(mirrored)} transform={mirrored ? "matrix(-1 0 0 1 48 0)" : undefined}>
              <path d="M22.5 42.4 A18.5 18.5 0 0 1 10.3 11.6" fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
              {LEAVES.map((leaf) => (
                <ellipse key={leaf.rotate} cx={leaf.x} cy={leaf.y} rx="3.6" ry="1.6" transform={`rotate(${leaf.rotate} ${leaf.x} ${leaf.y})`} />
              ))}
            </g>
          ))}
        </svg>
        {/* Number only: a "YEARS" caption this small is unreadable on screen; the label beside it says it. */}
        <span className="relative text-[16px] font-extrabold leading-none tracking-[-0.02em] text-white tabular-nums">{years}</span>
      </span>
      <span className="text-[11px] font-semibold leading-[15px] tracking-[0.12em] text-[#C3CBD8]" aria-hidden="true">
        Years of industrial
        <br />
        excellence
      </span>
    </span>
  );
}
