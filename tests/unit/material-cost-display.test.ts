import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { estimatedMaterialCostText, type LineEstimate } from "@/lib/work-orders/material-cost-display";

const priced = (total: number): LineEstimate => ({ kind: "priced", total });
const missing: LineEstimate = { kind: "missing" };
const text = (lines: LineEstimate[]) => {
  const t = estimatedMaterialCostText(lines);
  return t && [`${t.label}: ${t.value}`, ...t.notes].join(" · ");
};

describe("Edit Job Card estimated material cost wording", () => {
  it("no line: nothing to show", () => assert.equal(text([]), null));
  it("no price at all is never shown as 0.000", () => {
    assert.equal(text([missing]), "Estimated Material Cost: Not priced yet");
    assert.equal(text([missing, missing]), "Estimated Material Cost: Not priced yet");
  });
  it("some priced: subtotal and count", () => {
    assert.equal(text([priced(5), missing, priced(100)]), "Priced items: 105.000 KWD · 1 item missing a price");
    assert.equal(text([priced(1.25), missing, missing]), "Priced items: 1.250 KWD · 2 items missing a price");
  });
  it("all priced: the estimated total", () => assert.equal(text([priced(5), priced(0.1), priced(0.2)]), "Estimated Material Cost: 5.300 KWD"));
  it("an entered zero is a real price", () => {
    assert.equal(text([priced(0)]), "Estimated Material Cost: 0.000 KWD");
    assert.equal(text([priced(0), missing]), "Priced items: 0.000 KWD · 1 item missing a price");
  });
  it("a saved issue / Manager price is not called missing", () => {
    assert.equal(text([{ kind: "saved_elsewhere" }, priced(2)]), "Priced items: 2.000 KWD · 1 item using a saved price, not included");
    assert.equal(text([{ kind: "saved_elsewhere" }, missing]), "Estimated Material Cost: Not priced yet · 1 item missing a price · 1 item using a saved price, not included");
  });
  it("a price the viewer may not see: the same words whether one is saved or not", () => {
    const hidden: LineEstimate = { kind: "not_shown" };
    assert.equal(text([hidden, hidden]), "Estimated Material Cost: Not shown");
    assert.equal(text([priced(5), hidden]), "Priced items: 5.000 KWD · 1 item not shown");
    assert.equal(text([hidden, missing]), "Estimated Material Cost: Not shown · 1 item missing a price · 1 item not shown");
  });
  it("a priced line whose quantity is not a number", () => assert.equal(text([{ kind: "bad_quantity" }, priced(2)]), "Priced items: 2.000 KWD · 1 item with a quantity to check"));
});
