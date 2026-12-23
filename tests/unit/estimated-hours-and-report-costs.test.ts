// Total Estimated Worker Hours (derived) and report labor cost columns.
// Run with `npm run test:unit`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { deriveEstimatedTotalHours, historicalEstimateNote, sumWorkerEstimatedHours } from "@/lib/work-orders/estimated-hours";
import { combineJobCardCostColumns } from "@/lib/reports/job-card-cost-columns";

describe("Total Estimated Worker Hours", () => {
  it("is the sum of each on-team worker's estimate (Supervisor + Technician + Helper, each once)", () => {
    const t = deriveEstimatedTotalHours({ savedHours: 3, workerEstimates: [2, 3, 4], status: "In Progress" });
    assert.equal(t.hours, 9);
    assert.equal(t.source, "workers");
  });

  it("follows the workers when one is added, removed or re-estimated (saved figure ignored)", () => {
    // Saved 3 h at creation; the Technician later became 2.5 h, then the Helper was removed.
    assert.equal(deriveEstimatedTotalHours({ savedHours: 3, workerEstimates: [1, 2.5, 1], status: "In Progress" }).hours, 4.5);
    assert.equal(deriveEstimatedTotalHours({ savedHours: 3, workerEstimates: [1, 2.5], status: "Closure Requested" }).hours, 3.5);
    // A worker added without an estimate does not change the total.
    assert.equal(deriveEstimatedTotalHours({ savedHours: 3, workerEstimates: [1, 2.5, null], status: "In Progress" }).hours, 3.5);
  });

  it("uses the saved figure only when no worker has an estimate", () => {
    const t = deriveEstimatedTotalHours({ savedHours: 6, workerEstimates: [null, null], status: "In Progress" });
    assert.equal(t.hours, 6);
    assert.equal(t.source, "saved");
    assert.equal(deriveEstimatedTotalHours({ savedHours: null, workerEstimates: [], status: "Approved" }).hours, null);
  });

  it("a Closed Job Card keeps the figure it was closed with, and says when the workers add up to something else", () => {
    const t = deriveEstimatedTotalHours({ savedHours: 3, workerEstimates: [1, 2.5], status: "Closed" });
    assert.equal(t.hours, 3);
    assert.equal(t.source, "saved");
    assert.equal(t.historicalDifference, true);
    assert.equal(historicalEstimateNote(t), "Saved when closed. Worker estimates add up to 3.5 h.");
    const same = deriveEstimatedTotalHours({ savedHours: 3, workerEstimates: [1, 1, 1], status: "Closed" });
    assert.equal(same.historicalDifference, false);
    assert.equal(historicalEstimateNote(same), null);
    // Closed with no saved figure: the worker sum, as before.
    assert.equal(deriveEstimatedTotalHours({ savedHours: null, workerEstimates: [2], status: "Closed" }).hours, 2);
  });

  it("rounds to 2 decimals without drift", () => {
    assert.equal(sumWorkerEstimatedHours([0.1, 0.2]), 0.3);
    assert.equal(sumWorkerEstimatedHours([null, undefined]), null);
  });
});

describe("Report labor cost columns", () => {
  it("brief example: Supervisor 2 h × 2.500 + Technician 3 h × 1.750 + Helper 4 h × 0.750 = 9 h / 13.250 KWD", () => {
    const workerCost = 2 * 2.5 + 3 * 1.75 + 4 * 0.75;
    const c = combineJobCardCostColumns({ workerLaborHours: 9, workerLaborCost: workerCost, legacyLaborLinesCost: 0, materialCost: 1.5 });
    assert.equal(c.workerLaborCost, 13.25);
    assert.equal(c.laborCost, 13.25);
    assert.equal(c.totalCost, 14.75);
    assert.equal(c.laborNeedsReview, false);
  });

  it("an older Job Card with only old labor lines keeps them as its labor", () => {
    const c = combineJobCardCostColumns({ workerLaborHours: 0, workerLaborCost: 0, legacyLaborLinesCost: 12, materialCost: 3 });
    assert.equal(c.laborCost, 12);
    assert.equal(c.totalCost, 15);
    assert.equal(c.laborNeedsReview, false);
  });

  it("both sources present: the old lines are shown but not added, and flagged", () => {
    const c = combineJobCardCostColumns({ workerLaborHours: 9, workerLaborCost: 13.25, legacyLaborLinesCost: 10, materialCost: 0 });
    assert.equal(c.legacyLaborLinesCost, 10);
    assert.equal(c.laborCost, 13.25, "never 23.25");
    assert.equal(c.totalCost, 13.25);
    assert.equal(c.laborNeedsReview, true);
  });

  it("a 0.000-rate worker with recorded hours still counts as worker time for the duplicate check", () => {
    const c = combineJobCardCostColumns({ workerLaborHours: 1, workerLaborCost: 0, legacyLaborLinesCost: 4, materialCost: 0 });
    assert.equal(c.laborNeedsReview, true);
    assert.equal(c.laborCost, 0);
  });

  it("brief example: 13.250 labor + 8.500 issued material + 2.000 indirect = 23.750 Total Job Card Cost", () => {
    const c = combineJobCardCostColumns({
      workerLaborHours: 9, workerLaborCost: 13.25, legacyLaborLinesCost: 0,
      inventoryMaterialCost: 8.5, issuedMaterialLines: 2, materialCost: 0, indirectCost: 2,
    });
    assert.equal(c.laborCost, 13.25);
    assert.equal(c.materialCost, 8.5);
    assert.equal(c.indirectCost, 2);
    assert.equal(c.totalCost, 23.75);
    assert.equal(c.materialNeedsReview, false);
  });

  it("old material lines count only when nothing was issued; both present → shown, not added, flagged", () => {
    const only = combineJobCardCostColumns({ workerLaborHours: 0, workerLaborCost: 0, legacyLaborLinesCost: 0, materialCost: 5, inventoryMaterialCost: 0, issuedMaterialLines: 0 });
    assert.equal(only.materialCost, 5);
    assert.equal(only.materialNeedsReview, false);
    const both = combineJobCardCostColumns({ workerLaborHours: 0, workerLaborCost: 0, legacyLaborLinesCost: 0, materialCost: 5, inventoryMaterialCost: 8.5, issuedMaterialLines: 2 });
    assert.equal(both.legacyMaterialLinesCost, 5);
    assert.equal(both.materialCost, 8.5, "never 13.5");
    assert.equal(both.materialNeedsReview, true);
    // An issued but unpriced line is still issued material: old lines not added.
    const unpriced = combineJobCardCostColumns({ workerLaborHours: 0, workerLaborCost: 0, legacyLaborLinesCost: 0, materialCost: 5, inventoryMaterialCost: 0, issuedMaterialLines: 1, unpricedMaterialLines: 1 });
    assert.equal(unpriced.materialCost, 0);
    assert.equal(unpriced.materialNeedsReview, true);
    assert.equal(unpriced.unpricedMaterialLines, 1);
  });

  it("a Job Card with nothing recorded still carries the indirect cost, like the print", () => {
    const c = combineJobCardCostColumns({ workerLaborHours: 0, workerLaborCost: 0, legacyLaborLinesCost: 0, materialCost: 0, indirectCost: 2 });
    assert.equal(c.totalCost, 2);
  });

  it("KWD to 3 decimals", () => {
    const c = combineJobCardCostColumns({ workerLaborHours: 1, workerLaborCost: 1 / 3, legacyLaborLinesCost: 0, materialCost: 0.1 + 0.2 });
    assert.equal(c.workerLaborCost, 0.333);
    assert.equal(c.totalCost, 0.633);
  });
});
