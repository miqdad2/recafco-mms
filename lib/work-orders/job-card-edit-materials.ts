// Edit Job Card — Inventory material lines (Required Materials, entry_type
// 'inventory'). Pure planning rules, client-safe, no database.
//
// Each line keeps its id (price history in job_card_material_cost_changes
// links to it). What may change on a line depends on what already happened
// to it:
//   * Nothing issued yet: quantity, notes and price change freely; the line
//     can be removed. To use a different material, remove the line and add
//     the new one (a line never changes its material).
//   * Some or all issued: the quantity cannot go below what was issued and the
//     line cannot be removed. Stock that was issued is never returned or
//     re-moved from here.
//   * While a Materials Request is open for the Job Card, its state decides
//     (materialsLockFor in lib/parts-requests/request-correction.ts):
//       "none"      not approved yet, or returned by the Manager: the list is
//                   open and the request follows it in the same save;
//       "list"      approved, nothing moved: add / remove / quantity wait for
//                   the Manager's Return Request for Correction;
//       "requested" already received or purchased (it cannot be returned): only
//                   the lines it asks for are locked.
//     Prices and notes stay editable in every state. An edit may not leave an
//     open request with nothing to ask for: it could never be completed and
//     would block closure.
// The quantity is always in the material's Stock Unit; a changed or new
// quantity must be a whole number greater than 0 (the existing Job Card rule).

import { shortRequestNumber, type MaterialsLock } from "@/lib/parts-requests/request-correction";

export const MAX_INVENTORY_EDIT_ROWS = 40;
export const INVENTORY_NOTES_MAX = 500;

export type ExistingInventoryLine = {
  id: string;
  description: string;
  unit: string;
  quantity: number;
  notes: string | null;
  estimatedUnitCost: number | null;
  issued: number;
  materialKey: string | null;
};

/** One posted line: an existing line (id) or a new one (materialKey). price undefined = not posted (kept). */
export type PostedInventoryLine = {
  id: string | null;
  materialKey: string | null;
  description: string;
  /** Stock Unit (from Inventory for a new line). */
  unit: string;
  quantity: number;
  notes: string | null;
  price: number | null | undefined;
};

export type InventoryEditPlan = {
  update: Array<{ id: string; before: ExistingInventoryLine; quantity: number; notes: string | null; price: number | null | undefined; quantityChanged: boolean }>;
  add: PostedInventoryLine[];
  remove: ExistingInventoryLine[];
  changed: boolean;
};

export type InventoryEditResult = { ok: true; plan: InventoryEditPlan } | { ok: false; problem: string; stale?: boolean };

/** The open Materials Request of the Job Card, as the material list sees it. */
export type RequestLock = {
  number: string | null;
  lock: MaterialsLock;
  /** Why the locked lines wait and what to do next. */
  help: string;
  /** "requested": the Job Card lines this request asks for. */
  lineIds?: ReadonlySet<string>;
};

const EPS = 1e-9;
const sameQty = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const fmt = (n: number) => String(Math.round(n * 1000) / 1000);

/** Said wherever issued stock holds back an edit: the system has no return of issued stock. */
export const ISSUED_STOCK_NEXT_STEP =
  "If it was not used and is back in the store, or was issued by mistake, tell your Manager or Super Admin first. Issued stock cannot be returned on this page.";

/** The quantity asked for is below what was already issued. */
export function belowIssuedProblem(line: { description: string; unit: string; issued: number }, quantity: number): string {
  return `"${line.description}" already has ${fmt(line.issued)} ${line.unit} issued, so the quantity cannot be ${fmt(quantity)} ${line.unit}. ${fmt(line.issued - quantity)} issued ${line.unit} must be accounted for first. ${ISSUED_STOCK_NEXT_STEP}`;
}

export function planInventoryLineEdits(
  existing: ExistingInventoryLine[],
  posted: PostedInventoryLine[],
  request: RequestLock | null
): InventoryEditResult {
  const byId = new Map(existing.map((e) => [e.id, e]));
  const requestName = `Request ${shortRequestNumber(request?.number)}`.trim();
  const lockedByRequest = (what: string) => `${what} is not possible yet. ${request?.help ?? ""} Prices and notes can still be changed here.`;
  const lineLocked = (id: string) => request !== null && (request.lock === "list" || (request.lock === "requested" && request.lineIds?.has(id) === true));

  for (const p of posted) {
    if (p.id && !byId.has(p.id)) return { ok: false, stale: true, problem: "This Job Card's materials changed since you opened it. Reload the page and try again." };
  }
  const postedIds = new Set(posted.map((p) => p.id).filter((id): id is string => id !== null));
  if (postedIds.size !== posted.filter((p) => p.id).length) return { ok: false, stale: true, problem: "A material line is listed twice. Reload the page and try again." };

  const plan: InventoryEditPlan = { update: [], add: [], remove: [], changed: false };

  for (const e of existing) {
    if (postedIds.has(e.id)) continue;
    if (e.issued > EPS) return { ok: false, problem: `"${e.description}" has ${fmt(e.issued)} ${e.unit} issued from stock, so it cannot be removed. ${ISSUED_STOCK_NEXT_STEP}` };
    if (lineLocked(e.id)) return { ok: false, problem: lockedByRequest(`Removing "${e.description}"`) };
    plan.remove.push(e);
  }

  // Already on the card: by Inventory key, and by name + unit for older lines without a key.
  const nameKey = (description: string, unit: string) => `${description.trim().toLowerCase()}|${unit.trim().toLowerCase()}`;
  const kept = existing.filter((e) => postedIds.has(e.id));
  const keysOnCard = new Set(kept.filter((e) => e.materialKey).map((e) => e.materialKey!.toLowerCase()));
  const namesOnCard = new Set(kept.map((e) => nameKey(e.description, e.unit)));
  for (const p of posted) {
    if (p.notes && p.notes.length > INVENTORY_NOTES_MAX) return { ok: false, problem: `Keep the notes for "${p.description}" under ${INVENTORY_NOTES_MAX} characters.` };
    if (p.id) {
      const before = byId.get(p.id)!;
      const quantityChanged = !sameQty(before.quantity, p.quantity);
      if (quantityChanged) {
        if (lineLocked(before.id)) return { ok: false, problem: lockedByRequest(`Changing the quantity of "${before.description}"`) };
        if (!Number.isInteger(p.quantity) || p.quantity <= 0) return { ok: false, problem: `Quantity for "${before.description}" must be a whole number greater than 0 (in ${before.unit}).` };
        if (p.quantity + EPS < before.issued) return { ok: false, problem: belowIssuedProblem(before, p.quantity) };
      }
      const notesChanged = (before.notes ?? null) !== (p.notes ?? null);
      const priceChanged = p.price !== undefined && !(p.price === before.estimatedUnitCost || (p.price !== null && before.estimatedUnitCost !== null && Math.abs(p.price - before.estimatedUnitCost) < 0.0005));
      if (quantityChanged || notesChanged || priceChanged) plan.update.push({ id: p.id, before, quantity: p.quantity, notes: p.notes, price: priceChanged ? p.price : undefined, quantityChanged });
      continue;
    }
    if (request?.lock === "list") return { ok: false, problem: lockedByRequest(`Adding "${p.description}"`) };
    if (!p.materialKey) return { ok: false, problem: `Choose "${p.description || "the new material"}" from Inventory.` };
    const key = p.materialKey.toLowerCase();
    if (keysOnCard.has(key) || namesOnCard.has(nameKey(p.description, p.unit))) return { ok: false, problem: `"${p.description}" is already on this Job Card. Change the quantity on its line instead of adding it again.` };
    if (!Number.isInteger(p.quantity) || p.quantity <= 0) return { ok: false, problem: `Quantity for "${p.description}" must be a whole number greater than 0.` };
    keysOnCard.add(key);
    namesOnCard.add(nameKey(p.description, p.unit));
    plan.add.push(p);
  }
  // The open request must keep something to ask for (there is no cancel).
  if (request && listChanged(plan)) {
    const stillNeeded = (lines: Array<{ quantity: number; issued: number }>) => lines.some((l) => l.quantity - l.issued > EPS);
    const after = posted.map((p) => ({ quantity: p.quantity, issued: p.id ? byId.get(p.id)!.issued : 0 }));
    if (stillNeeded(existing) && !stillNeeded(after)) {
      return {
        ok: false,
        problem: `${requestName} would have nothing left to ask for. An open request cannot be cancelled in the system yet, and it would block closure. Keep this material, or add the correct Inventory material in the same save. If nothing more is needed, tell your Manager.`,
      };
    }
  }
  plan.changed = plan.update.length + plan.add.length + plan.remove.length > 0;
  return { ok: true, plan };
}

/** Lines added, removed or changed in quantity (not only a price or a note). */
export function listChanged(plan: InventoryEditPlan): boolean {
  return plan.add.length > 0 || plan.remove.length > 0 || plan.update.some((u) => u.quantityChanged);
}
