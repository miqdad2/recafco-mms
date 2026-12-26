// Default Job Card Price — client-safe wording, types and rules.
//
// KWD per Stock Unit, saved on the material (inventory_material_settings.
// default_job_card_price). It is only SUGGESTED: choosing the material on a
// Job Card copies it into that line, and from then on the line keeps its own
// price. null = no default (unknown), 0 = a real zero. It is never used for
// stock value, Last Unit Cost, Closure Review or reports.

import { parseMaterialUnitCost } from "@/lib/work-orders/material-cost-rules";

export const DEFAULT_PRICE_LABEL = "Default Job Card Price";
export const DEFAULT_PRICE_HELP = "This price is suggested for new Job Cards. It does not change existing jobs or stock value.";
export const USE_AS_DEFAULT_LABEL = "Use this price for future Job Cards";

/** Another user changed a default while this form was open; the newest value has to be confirmed. */
export type DefaultPriceConflict = { key: string; name: string; unit: string; latest: number | null };

export type DefaultPriceChange = {
  id: string;
  previous: number | null;
  next: number | null;
  source: "inventory_control" | "job_card";
  jobCard: { id: string; number: string | null } | null;
  by: string;
  at: string;
};

/** Price as shown in an input or a table cell: always 3 decimals; "" when unknown. */
export function priceInputText(price: number | null | undefined): string {
  return price === null || price === undefined ? "" : price.toFixed(3);
}

export function samePrice(a: number | null, b: number | null): boolean {
  return a === null || b === null ? a === b : Math.round(a * 1000) === Math.round(b * 1000);
}

export function describeDefaultPrice(price: number | null, unit: string): string {
  return price === null ? "no default price" : `${price.toFixed(3)} KWD per ${unit}`;
}

export function defaultPriceConflictMessage(conflicts: DefaultPriceConflict[]): string {
  const list = conflicts.map((c) => `"${c.name}" is now ${describeDefaultPrice(c.latest, c.unit)}`).join("; ");
  return `Another user changed a default price while this form was open: ${list}. Confirm that you want to replace it, or untick “${USE_AS_DEFAULT_LABEL}”.`;
}

/** The default a form was showing (blank = none). An unreadable value never matches a saved price by accident. */
export function parseExpectedDefault(raw: unknown): number | null {
  const parsed = parseMaterialUnitCost(raw);
  return parsed.ok ? parsed.value : null;
}
