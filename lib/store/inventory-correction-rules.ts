// Correct Inventory (Super Admin): client-safe types, wording and rules.
// The service is lib/backend/store/inventory-corrections.ts.

export type CorrectionKind = "undo_receipt" | "correct_unit" | "opening_stock" | "combine";

/**
 * What the saved numbers mean when the unit changes. Never assumed:
 * - same_quantity: the numbers were always in the new unit, only the label was wrong;
 * - convert: the numbers were right in the old unit, and 1 old unit = factor new units.
 */
export type UnitBasis = "same_quantity" | "convert";

export type CorrectionInput =
  | { kind: "undo_receipt"; key: string; movementId: string; reason: string }
  | { kind: "correct_unit"; key: string; newUnit: string; basis: UnitBasis | null; factor: string; reason: string }
  | { kind: "opening_stock"; key: string; movementId: string; quantity: string; unitCost: string; reason: string }
  | { kind: "combine"; key: string; targetKey: string; sameItem: boolean; basis: UnitBasis | null; factor: string; reason: string };

export const CORRECTION_LABEL: Record<CorrectionKind, string> = {
  undo_receipt: "Undo Mistaken Receipt",
  correct_unit: "Correct Unit",
  opening_stock: "Correct Opening Stock",
  combine: "Combine Duplicate Materials",
};

export const CORRECTION_FORBIDDEN = "Only a Super Admin can correct inventory. Nothing was saved.";
export const CORRECTION_CHANGED = "The stock, costs or linked records changed since you checked. Nothing was saved. Check the latest figures below and save again.";
export const CORRECTION_AUDIT_ACTION = "offline_inventory.corrected";

export type MaterialFigures = {
  key: string;
  name: string;
  itemCode: string | null;
  unit: string;
  opening: number;
  received: number;
  issued: number;
  balance: number;
  lastUnitCost: number | null;
  stockValue: number;
  receivedValue: number;
  issuedValue: number;
};

export type JobCardFigures = {
  id: string;
  number: string;
  status: string;
  closed: boolean;
  /** This material's lines on the Job Card. */
  lines: Array<{ id: string; description: string; unit: string; required: number; issued: number; cost: number | null; missingPrice: boolean }>;
  /** Every Inventory material on the Job Card. */
  materialCost: number;
  missingPrice: boolean;
};

export type RequestFigures = {
  id: string;
  number: string;
  status: string;
  lines: Array<{ id: string; description: string; unit: string | null; requested: number; received: number }>;
  /** Live receipts of this material on Inventory for this request; null for a standalone request. */
  receivedInStock: number | null;
};

export type CorrectionFigures = { materials: MaterialFigures[]; jobCards: JobCardFigures[]; requests: RequestFigures[] };

export type CorrectionPreview = {
  kind: CorrectionKind;
  summary: string;
  before: CorrectionFigures;
  after: CorrectionFigures;
  /** Received Value of the current month: what FMP receives with its next reading. */
  receivedThisMonth: { before: number; after: number };
  /** Facts worth knowing; nothing to confirm. */
  notes: string[];
  /** Differences the administrator must confirm before saving. */
  discrepancies: string[];
  token: string;
};

export type CorrectionResult = { status: "saved"; key: string; summary: string } | { status: "changed"; message: string; preview: CorrectionPreview };

/** A positive number typed by a person, with a limit on decimals; null when it is not one. */
export function parseAmount(raw: unknown, decimals: number, allowZero = false): string | null {
  let text = String(raw ?? "").trim();
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) text = text.replace(/,/g, "");
  if (!new RegExp(`^\\d{1,8}(\\.\\d{1,${decimals}})?$`).test(text)) return null;
  return Number(text) > 0 || allowZero ? text : null;
}

export function reasonProblem(reason: string): string | null {
  const n = reason.trim().length;
  return n < 3 ? "Write why this is being corrected." : n > 500 ? "The reason can be at most 500 characters." : null;
}

export function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
}

type CoverageRow = { id: string; type: string; day: string; quantity: number };

/**
 * Whether what is left still covers what was issued. `balance` must not be
 * negative. `earlyIssues` are issues dated before enough stock had arrived
 * without this receipt: the total still covers them, but the dates should be
 * looked at. Stock that arrived the same day counts first.
 */
export function coverageAfter(rows: CoverageRow[], withoutId: string | null): { balance: number; earlyIssues: string[] } {
  const run = (skip: string | null) => {
    const left = rows
      .filter((r) => r.id !== skip)
      .sort((a, b) => a.day.localeCompare(b.day) || Number(a.type === "ISSUED") - Number(b.type === "ISSUED"));
    let balance = 0;
    const early: string[] = [];
    for (const r of left) {
      if (r.type === "ISSUED") {
        balance -= r.quantity;
        if (balance < -1e-9) early.push(r.id);
      } else if (r.type === "RECEIVED" || r.type === "OPENING_STOCK") balance += r.quantity;
    }
    return { balance: Math.round(balance * 1000) / 1000, early };
  };
  const already = new Set(run(null).early);
  const after = run(withoutId);
  return { balance: after.balance, earlyIssues: after.early.filter((id) => !already.has(id)) };
}

/** What to do about a material that cannot be deleted or archived because it has a balance. */
export function balanceCorrectionAdvice(balance: number, unit: string): string {
  const amount = `${Math.abs(balance).toLocaleString("en-US", { maximumFractionDigits: 3 })} ${unit}`;
  return balance < 0
    ? `${amount} more was issued than received. Correct the opening stock or record the missing receipt, then archive.`
    : `${amount} is still in stock. If a receipt was entered by mistake, undo it. If the opening quantity is wrong, correct it. If this is a duplicate, combine it. It can be archived at zero stock.`;
}
