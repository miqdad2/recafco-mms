import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { effectivePermissions, isMaterialPriceRightAvailable, MATERIAL_PRICE_PERMISSIONS as P, PRICE_PERMISSION_CHANGED_MESSAGE } from "@/lib/permissions/material-prices";
import { defaultPriceConflictMessage, parseExpectedDefault, priceInputText, samePrice } from "@/lib/store/default-price";
import type { CurrentUserContext } from "@/lib/auth/context";
import { decideReceiptPrice, pricePerStockUnitOf, requestPriceState } from "@/lib/materials/receipt-price";
import {
  canEditDefaultMaterialPrices,
  canEditIssuePrices,
  canEditJobCardIssuePrices,
  canEditJobCardMaterialCosts,
  canEditJobCardPrices,
  canEditReceiptPrices,
  canVerifyRequestPrices,
  canEditRequestPrices,
  canViewJobCardPrices,
} from "@/lib/security/permissions";

const perms = (roleSlug: string, rolePermissions: string[], canViewCosts = false, overrides: Array<{ permission_key: string; override_type: string }> = []) =>
  effectivePermissions({ roleSlug, canViewCosts, rolePermissions, overrides });
const ctx = (slug: string, permissions: Iterable<string>, can_view_costs = false) =>
  ({ role: { slug }, permissions: [...permissions], profile: { can_view_costs } }) as unknown as CurrentUserContext;

describe("material price permissions", () => {
  it("the two switched roles follow only their switch, even with cost visibility", () => {
    assert.equal(perms("maintenance_manager", [], true).has(P.job_card), false);
    assert.equal(perms("maintenance_data_entry", ["costs.view"]).has(P.job_card), false);
    assert.equal(perms("maintenance_manager", [P.job_card], true).has(P.job_card), true);
  });

  it("another cost-visible role keeps Job Card prices, never defaults or closure; a deny override wins", () => {
    const p = perms("purchase_manager", ["costs.view"]);
    assert.deepEqual([p.has(P.job_card), p.has(P.default), p.has(P.closure)], [true, false, false]);
    assert.equal(perms("purchase_manager", ["costs.view"], false, [{ permission_key: P.job_card, override_type: "deny" }]).has(P.job_card), false);
    assert.equal(perms("maintenance_supervisor", ["work_orders.manage"]).has(P.job_card), false);
  });

  it("deny beats allow; Super Admin is never overridden", () => {
    const both = [{ permission_key: P.default, override_type: "allow" }, { permission_key: P.default, override_type: "deny" }];
    assert.equal(perms("maintenance_manager", [P.default], false, both).has(P.default), false);
    assert.equal(perms("super_admin", [P.default], false, both).has(P.default), true);
  });

  it("seeing stays when editing is off; closure also needs Manager and cost visibility", () => {
    const off = ctx("maintenance_data_entry", []);
    assert.deepEqual([canViewJobCardPrices(off), canEditJobCardPrices(off), canEditDefaultMaterialPrices(off)], [true, false, false]);
    assert.equal(canEditJobCardMaterialCosts(ctx("maintenance_manager", [P.closure], true)), true);
    assert.equal(canEditJobCardMaterialCosts(ctx("maintenance_manager", [], true)), false);
    assert.equal(canEditJobCardMaterialCosts(ctx("maintenance_manager", [P.closure], false)), false);
    assert.equal(canEditJobCardMaterialCosts(ctx("maintenance_data_entry", [P.closure], true)), false);
    assert.equal(canEditJobCardMaterialCosts(ctx("super_admin", [])), true);
    assert.equal(canViewJobCardPrices(ctx("maintenance_engineer", ["work_orders.manage"])), false);
  });

  it("Data Entry can never be given the closure right; exact message", () => {
    assert.equal(isMaterialPriceRightAvailable("maintenance_data_entry", "closure"), false);
    assert.equal(isMaterialPriceRightAvailable("maintenance_manager", "closure"), true);
    assert.equal(PRICE_PERMISSION_CHANGED_MESSAGE, "Your price editing permission has changed. Refresh to see the latest prices.");
  });
});

describe("issue, request and receipt price rights", () => {
  it("a switch works only on top of the access the role already has", () => {
    assert.equal(canEditIssuePrices(ctx("maintenance_data_entry", [P.issue])), false);
    assert.equal(canEditReceiptPrices(ctx("maintenance_data_entry", [P.receipt])), false);
    assert.equal(canEditIssuePrices(ctx("maintenance_data_entry", [P.issue], true)), true);
    assert.equal(canEditRequestPrices(ctx("maintenance_data_entry", [P.request])), true);
    assert.equal(canEditRequestPrices(ctx("maintenance_engineer", [P.request])), false);
    assert.equal(canEditJobCardIssuePrices(ctx("maintenance_manager", [P.issue], true)), false);
    assert.equal(canEditJobCardIssuePrices(ctx("maintenance_manager", [P.job_card], true)), false);
    assert.equal(canEditJobCardIssuePrices(ctx("maintenance_manager", [P.issue, P.job_card], true)), true);
  });
  it("other cost-visible roles keep what they had", () => {
    const p = perms("purchase_manager", ["costs.view"]);
    assert.deepEqual([p.has(P.issue), p.has(P.request), p.has(P.receipt)], [true, true, true]);
    assert.equal(perms("maintenance_manager", [], true).has(P.issue), false);
    assert.equal(perms("store_keeper", []).has(P.issue), false);
  });
  it("receipt price: only a verified, unchanged request price needs no right", () => {
    const d = (over: Partial<Parameters<typeof decideReceiptPrice>[0]>) => decideReceiptPrice({ requestPrice: 8.888, state: "verified", posted: undefined, mayEdit: false, maySee: true, ...over });
    assert.deepEqual([requestPriceState(null, null), requestPriceState(0, 0), requestPriceState(2, null), requestPriceState(2, 3)], ["none", "verified", "unverified", "unverified"]);
    assert.deepEqual(d({}), { ok: true, price: 8.888, source: "request" });
    assert.equal(d({ posted: 8.888 }).ok, true);
    assert.equal(d({ posted: 8.888, maySee: false }).ok, false);
    assert.equal(d({ posted: 8.889 }).ok, false);
    for (const over of [{}, { posted: 8.888 }, { posted: 8.888, mayEdit: true }]) assert.deepEqual(d({ state: "unverified", ...over }), { ok: false, reason: "verify_first" });
    assert.deepEqual(d({ posted: 0, mayEdit: true }), { ok: true, price: 0, source: "receiver" });
    assert.deepEqual(d({ requestPrice: null, state: "none" }), { ok: true, price: null, source: "none" });
    assert.deepEqual(d({ requestPrice: null, state: "none", posted: 3 }), { ok: false, reason: "not_allowed" });
  });
  it("Verify Price: Super Admin and Maintenance Manager only, with cost access and the receiving right", () => {
    assert.equal(canVerifyRequestPrices(ctx("maintenance_manager", [P.receipt], true)), true);
    assert.equal(canVerifyRequestPrices(ctx("maintenance_manager", [P.receipt])), false);
    assert.equal(canVerifyRequestPrices(ctx("maintenance_manager", [], true)), false);
    assert.equal(canVerifyRequestPrices(ctx("super_admin", [])), true);
    for (const slug of ["maintenance_data_entry", "store_keeper", "purchase_manager"] as const) assert.equal(canVerifyRequestPrices(ctx(slug, [P.receipt, "costs.view"], true)), false);
    assert.equal(pricePerStockUnitOf(25, 200), 0.125);
    assert.equal(pricePerStockUnitOf(8.888, null), 8.888);
  });
});

describe("Default Job Card Price rules", () => {
  it("blank is unknown, zero is a price, comparison is exact to 3 decimals", () => {
    assert.equal(samePrice(null, 0), false);
    assert.equal(samePrice(null, null), true);
    assert.equal(samePrice(0.1 + 0.2, 0.3), true);
    assert.equal(samePrice(2.5, 2.501), false);
    assert.equal(priceInputText(0), "0.000");
    assert.equal(priceInputText(null), "");
    assert.equal(parseExpectedDefault(""), null);
    assert.equal(parseExpectedDefault("2.500"), 2.5);
    assert.equal(parseExpectedDefault("abc"), null);
  });
  it("a conflict names the latest price", () => {
    assert.match(defaultPriceConflictMessage([{ key: "k", name: "Oil Filter", unit: "Nos", latest: 3 }]), /"Oil Filter" is now 3\.000 KWD per Nos/);
    assert.match(defaultPriceConflictMessage([{ key: "k", name: "Oil Filter", unit: "Nos", latest: null }]), /no default price/);
  });
});
