"use client";

import type { ReactNode } from "react";

import {
  SUPERVISION_ONLY_HELP,
  SUPERVISION_ONLY_LABEL,
  WORKED_HELP,
  WORKED_LABEL,
  type SupervisorInvolvement,
} from "@/lib/work-orders/supervisor-involvement";

/**
 * "Supervisor's Involvement" — the same two choices in the New Job Card wizard
 * (Step 3) and Edit Assignment. `children` is shown under "Worked on this Job
 * Card" while it is selected (the wizard's optional Actual Working Time).
 */
export function SupervisorInvolvementChoice({
  name,
  value,
  onChange,
  disabled,
  supervisionOnlyBlockedReason,
  error,
  children,
}: {
  name: string;
  value: SupervisorInvolvement | null;
  onChange: (value: SupervisorInvolvement) => void;
  disabled?: boolean;
  // Set when Supervision Only cannot be chosen (time already recorded).
  supervisionOnlyBlockedReason?: string | null;
  error?: string | null;
  children?: ReactNode;
}) {
  const options: { value: SupervisorInvolvement; label: string; help: string; blocked: string | null }[] = [
    { value: "supervision_only", label: SUPERVISION_ONLY_LABEL, help: SUPERVISION_ONLY_HELP, blocked: supervisionOnlyBlockedReason ?? null },
    { value: "worked", label: WORKED_LABEL, help: WORKED_HELP, blocked: null },
  ];
  return (
    <fieldset className="rounded-lg border border-[#E5E7EB] bg-[#F9FAFB] p-3 sm:p-4" data-supervisor-involvement>
      <legend className="px-1 text-sm font-bold text-[#111827]">Supervisor&apos;s Involvement</legend>
      {error ? <p className="mb-2 text-sm font-semibold text-red-700" role="alert">{error}</p> : null}
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((o) => {
          const off = disabled || Boolean(o.blocked);
          return (
            <label key={o.value} className={`flex min-h-11 gap-3 rounded-md border bg-white p-3 ${value === o.value ? "border-[#ED1C24] shadow-[inset_0_0_0_1px_#ED1C24]" : "border-[#D1D5DB]"} ${off ? "cursor-not-allowed opacity-70" : "cursor-pointer"}`}>
              <input
                type="radio"
                name={name}
                value={o.value}
                checked={value === o.value}
                disabled={off}
                onChange={() => onChange(o.value)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-[#ED1C24]"
              />
              <span className="min-w-0">
                <span className="block text-sm font-bold text-[#111827]">{o.label}</span>
                <span className="block text-xs text-[#4B5563]">{o.help}</span>
                {o.blocked ? <span className="mt-1 block text-xs text-[#92400E]">{o.blocked}</span> : null}
              </span>
            </label>
          );
        })}
      </div>
      {value === "worked" && children ? <div className="mt-3">{children}</div> : null}
    </fieldset>
  );
}
