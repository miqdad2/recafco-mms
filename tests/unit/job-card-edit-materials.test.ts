// Edit Job Card — Inventory material line rules. Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planInventoryLineEdits, type ExistingInventoryLine, type PostedInventoryLine } from "@/lib/work-orders/job-card-edit-materials";

const line = (over: Partial<ExistingInventoryLine> = {}): ExistingInventoryLine => ({
  id: "11111111-1111-4111-8111-111111111111",
  description: "Oil Filter",
  unit: "PCS",
  quantity: 4,
  notes: null,
  estimatedUnitCost: 2.5,
  issued: 0,
  materialKey: "manual:oil filter|pcs",
  ...over,
});
const keep = (e: ExistingInventoryLine, over: Partial<PostedInventoryLine> = {}): PostedInventoryLine => ({
  id: e.id, materialKey: null, description: e.description, unit: e.unit, quantity: e.quantity, notes: e.notes, price: undefined, ...over,
});
const open = { openRequestNumber: null };

describe("Edit Job Card — Inventory material lines", () => {
  it("nothing changed → no plan", () => {
    const e = line();
    const r = planInventoryLineEdits([e], [keep(e)], open);
    assert.ok(r.ok);
    assert.equal(r.plan.changed, false);
  });

  it("price, notes and quantity change in place (same id); blank price becomes unknown; 0 is a real price", () => {
    const e = line();
    const r = planInventoryLineEdits([e], [keep(e, { quantity: 6, notes: "urgent", price: 0 })], open);
    assert.ok(r.ok);
    assert.equal(r.plan.update.length, 1);
    assert.deepEqual([r.plan.update[0].id, r.plan.update[0].quantity, r.plan.update[0].price, r.plan.update[0].quantityChanged], [e.id, 6, 0, true]);
    const blank = planInventoryLineEdits([e], [keep(e, { price: null })], open);
    assert.ok(blank.ok);
    assert.equal(blank.plan.update[0].price, null);
    const same = planInventoryLineEdits([e], [keep(e, { price: 2.5 })], open);
    assert.ok(same.ok);
    assert.equal(same.plan.changed, false, "same price is not a change");
  });

  it("issued lines: cannot be removed, quantity cannot go below what was issued; price and notes still editable", () => {
    const e = line({ issued: 3 });
    const removed = planInventoryLineEdits([e], [], open);
    assert.equal(removed.ok, false);
    assert.match((removed as { problem: string }).problem, /issued from stock, so it cannot be removed/);
    const lower = planInventoryLineEdits([e], [keep(e, { quantity: 2 })], open);
    assert.equal(lower.ok, false);
    assert.match((lower as { problem: string }).problem, /cannot be less than 3/);
    const raised = planInventoryLineEdits([e], [keep(e, { quantity: 5, price: 3.125, notes: "x" })], open);
    assert.ok(raised.ok);
    assert.equal(raised.plan.update[0].quantity, 5);
  });

  it("not-issued lines can be removed; a new Inventory line is added; the same material cannot be added twice", () => {
    const e = line();
    const r = planInventoryLineEdits([e], [], open);
    assert.ok(r.ok);
    assert.equal(r.plan.remove.length, 1);
    const add: PostedInventoryLine = { id: null, materialKey: "part:abc", description: "Belt", unit: "PCS", quantity: 2, notes: null, price: 1.5 };
    const added = planInventoryLineEdits([e], [keep(e), add], open);
    assert.ok(added.ok);
    assert.equal(added.plan.add.length, 1);
    const twice = planInventoryLineEdits([e], [keep(e), add, { ...add }], open);
    assert.equal(twice.ok, false);
    const sameName = planInventoryLineEdits([line({ materialKey: null })], [keep(line({ materialKey: null })), { ...add, materialKey: "part:other", description: "oil filter", unit: "pcs" }], open);
    assert.equal(sameName.ok, false, "older line without a key is matched by name + unit");
  });

  it("whole-number quantity rule for changed and new lines", () => {
    const e = line();
    assert.equal(planInventoryLineEdits([e], [keep(e, { quantity: 1.5 })], open).ok, false);
    assert.equal(planInventoryLineEdits([e], [keep(e, { quantity: 0 })], open).ok, false);
    // An unchanged converted quantity (e.g. 0.5) is not re-checked.
    const half = line({ quantity: 0.5 });
    assert.ok(planInventoryLineEdits([half], [keep(half, { notes: "x" })], open).ok);
  });

  it("an open Materials Request locks add / remove / quantity, but not price or notes", () => {
    const e = line();
    const locked = { openRequestNumber: "MR-0007" };
    assert.match((planInventoryLineEdits([e], [], locked) as { problem: string }).problem, /Materials Request MR-0007 is open/);
    assert.equal(planInventoryLineEdits([e], [keep(e, { quantity: 5 })], locked).ok, false);
    assert.equal(planInventoryLineEdits([e], [keep(e), { id: null, materialKey: "part:x", description: "X", unit: "PCS", quantity: 1, notes: null, price: undefined }], locked).ok, false);
    const priceOnly = planInventoryLineEdits([e], [keep(e, { price: 9, notes: "checked" })], locked);
    assert.ok(priceOnly.ok);
    assert.equal(priceOnly.plan.update[0].quantityChanged, false);
  });

  it("an unknown or repeated line id means the page is out of date", () => {
    const e = line();
    const stale = planInventoryLineEdits([e], [keep(e, { id: "22222222-2222-4222-8222-222222222222" })], open);
    assert.equal(stale.ok, false);
    assert.equal((stale as { stale?: boolean }).stale, true);
    assert.equal(planInventoryLineEdits([e], [keep(e), keep(e)], open).ok, false);
  });
});
