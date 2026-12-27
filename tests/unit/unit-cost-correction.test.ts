import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MATERIAL_PRICE_PERMISSIONS } from "@/lib/permissions/material-prices";
import { canCorrectInventoryCosts } from "@/lib/security/permissions";
import { formatUnitCost, isCorrectableStockRecord, parseCorrectedUnitCost, stockRecordReference } from "@/lib/store/unit-cost-correction";
import { priceUnitLabel, stockQuantityLabel } from "@/lib/store/stock-unit-label";

describe("Correct Unit Cost rules", () => {
  it("cost: zero and up to six decimals accepted; blank, negative and non-numbers refused", () => {
    for (const [raw, value] of [["0", 0], ["16", 16], [" 1,250.5 ", 1250.5], ["0.123456", 0.123456]] as const) assert.deepEqual(parseCorrectedUnitCost(raw), { ok: true, value }, raw);
    for (const bad of ["", " ", "-1", "1.1234567", "1e3", "abc", "Infinity", "1000000", null, undefined]) assert.equal(parseCorrectedUnitCost(bad).ok, false, String(bad));
    assert.equal(formatUnitCost(16), "16.000");
  });

  it("Nos and Pcs read as pieces; every other unit keeps its own name", () => {
    assert.deepEqual(["Nos", "PCS", " nos. ", "Set", "Mtr"].map(priceUnitLabel), ["piece", "piece", "piece", "Set", "Mtr"]);
    assert.deepEqual([stockQuantityLabel(1, "Nos"), stockQuantityLabel(0, "Nos"), stockQuantityLabel(1250.5, "Mtr")], ["1 piece", "0 pieces", "1,250.5 Mtr"]);
  });

  it("a stock record is named by its reference, or its movement ID when that is missing or shared", () => {
    const r = (id: string, reference_number: string | null) => ({ id: `${id}-91ff-4631-9e0f-e877e184e5d5`, reference_number });
    const all = [r("aaaaaaaa", "REC/1"), r("bbbbbbbb", " REC/2 "), r("cccccccc", "REC/2"), r("dddddddd", null), r("eeeeeeee", " ")];
    assert.deepEqual(all.map((x) => stockRecordReference(x, all)), ["REC/1", "REC/2 (Movement bbbbbbbb)", "REC/2 (Movement cccccccc)", "Movement dddddddd", "Movement eeeeeeee"]);
  });

  it("only stock that was received or opened can be corrected", () => {
    const r = (movementType: string, quantity: number, unitCost: number | null) => isCorrectableStockRecord({ movementType, quantity, unitCost });
    assert.deepEqual([r("RECEIVED", 1, null), r("OPENING_STOCK", 1, 2), r("OPENING_STOCK", 0, null), r("OPENING_STOCK", 0, 2), r("ISSUED", 1, 2)], [true, true, false, true, false]);
  });

  it("right: Super Admin always; Manager and Data Entry by the switch; other roles never", () => {
    const may = (slug: string, on: boolean) =>
      canCorrectInventoryCosts({ role: { slug }, permissions: on ? [MATERIAL_PRICE_PERMISSIONS.inventory_cost] : [], profile: { can_view_costs: true } } as unknown as Parameters<typeof canCorrectInventoryCosts>[0]);
    assert.deepEqual([may("super_admin", false), may("maintenance_manager", true), may("maintenance_manager", false), may("maintenance_data_entry", true), may("maintenance_data_entry", false), may("store_keeper", true)], [true, true, false, true, false, false]);
  });
});
