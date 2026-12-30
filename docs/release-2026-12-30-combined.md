# Combined MMS release, 2026-12-30

Local branch only. Not pushed, not deployed, no production data changed.

## Included

| Change | Commit |
|---|---|
| Receiving: only the exact item, a delivery is recorded once | 0e9cc45, af92ded |
| Job Card corrections: Return for Correction, Submit for Closure Again, Return Request for Correction | in 7f3e6ea |
| Add Materials opens Edit Job Card, Materials tab | 36a0f94 |
| Shortage approval: Process Materials issues only stock on hand; no receipt without approval | 93cc810 |
| Edit Job Card, Materials tab layout; "Not shown" for prices the user may not see | c102464, 328eda20 |
| Correct Inventory, required reason for delete and archive | 6513cdc |

## Not included

| Change | Why |
|---|---|
| Data Entry Add / Edit Asset and "+ Add New Asset Type" (`feature/asset-form`) | Not committed; waiting for review and approval |
| Inter font | Preview only |
| Adjust Stock, Correct a mistaken issue | Do not exist (below) |

## Test results (disposable databases only)

| Check | Result |
|---|---|
| Unit | 505 of 505 |
| Typecheck, lint, database connection check, production build | Clean |
| Server tests, 43 files | All pass, 2 skipped (they need outside workbooks). Three groups first failed on missing test data, the wrong database or a slow computer, and passed when rerun |
| Super Admin walkthrough and the REFLECTING LIGHT case | 8 of 8 |
| Other browser suites | Every test that was run passes on the final build or, for inventory import, units, editing and request rows, on 6513cdc. 3 upload tests need their own runner and were not run |
| Occasional test failure | `receive-delivery-once`, "a page kept from before the receipt": failed once in 5 runs because the test could not read the request it was watching. The screen refused the old form and stock had one receipt. Passed 3 of 3 afterwards |

The full server tests ran on 6513cdc. The merge after it changed only the Materials tab screen, its wording and tests, so only the inventory and shortage server tests were repeated (43 of 43).

REFLECTING LIGHT, with one of the two receipts undone, the unit corrected and the records combined: 15 L received, 15 L issued, zero balance, zero stock value, 105.000 KWD on the Job Card. The request stays Issued. This does not show which production receipt was wrong; the delivery note decides that.

Sign-in allows 30 attempts in 15 minutes from one network address, for everyone together (existing rule). If all staff share one address, ask them not to sign in at the same moment after the release.

## Open decisions about price visibility

Neither shows an amount, and neither was changed:

- The live event `offline_inventory.unit_cost_corrected` goes to every signed-in user (material name and id).
- Users without cost access can tell that an outside company's agreed amount exists (`hasAgreedAmount`).

## Migrations

78 in total, latest `20270102000000_purchase_costs_and_estimates`. This work adds none. On 28 December production was said to be at `9783356` with all 78 applied (no saved report, not verified since), so none should be pending. The preflight script reports the actual state and stops on any difference.

## Read-only checks for production, before deployment

Run in this order. None changes data, and none has been run on production.

1. `scripts/release/combined-pricing/preflight-readonly.ps1`: running and restart folders, live version, database, migration history, and stock issued off the Job Card list.
2. `scripts/sql/release-permission-check.sql`: the role permissions this build relies on, and personal overrides.
3. `scripts/sql/verify-price-manager-access.sql` and `scripts/sql/priced-requests-awaiting-receipt.sql`.
4. `scripts/check-duplicate-material-readonly.ps1`: the REFLECTING LIGHT records. SHA-256 `424335b9f43ec9c456c90b53b24137206825533336533e6fa1350fe5854cbab6` as committed (LF line endings). A Windows checkout with CRLF gives `78e1eaa66e44743eae2a0bbf3fc4e1138446a1a861153dc81a026bbf7bbee054`.

If the asset change is released later, Data Entry also needs `assets.view` and `assets.manage`.

## Super Admin: what the build can do

| Need | On this build |
|---|---|
| Edit Material | Yes: name, Item Code, category, part number, SS Rec. Code, location, notes, minimum stock, reorder quantity. Name and unit are locked once there is history |
| Undo a mistaken receipt | Yes |
| Correct a unit | Yes. The quantities' meaning must be chosen |
| Correct opening stock, Excel imports included | Yes. The value in the original file is kept |
| Combine duplicates | Yes |
| Add Missing Cost / Correct Unit Cost | Yes, in Material Details. No reason is asked (decision of 2026-12-27) |
| Adjust Stock after a physical count | **Missing** |
| Correct or undo a mistaken issue | **Missing** |
| Delete, archive, restore | Yes. A reason is now required for delete and archive |

A correction needs a before-and-after check, a reason and Super Admin on the server at the moment of saving. The same form is saved once, and old figures are refused. A change to a closed Job Card's material cost is refused.

## The two missing features

Neither has a screen, an action or a service. The movement table has a text type and an unused `adjustment_reason` column, and its original comments mention RETURNED and ADJUSTMENT, but no code writes them and every balance ignores them.

### Adjust Stock

- **Build:** screen, server action, and the adjustment in every place that adds up stock (Inventory Control, material fulfilment, Correct Inventory, delete and archive, opening-stock import, unit cost, receiving, reports, FMP feed). Missing one would show two different balances.
- **Migration:** the table can store it now. A small additive one is advisable, for the counted quantity, recorded balance and a unique submission id.
- **Closed Job Cards:** not affected, if an adjustment never carries a unit cost that becomes the latest stock price.
- **Reports:** current stock value changes from the day of the adjustment. It must stay out of Received Value and Issued Value and have its own line.

### Correct a mistaken issue

- **Build:** screen and server action, for a whole or part quantity, with the linked Job Card, request and stock in one transaction.
- **Migration:** none if the issue is marked undone, as a receipt is now. One is needed to keep a separate, linked return record.
- **Open Job Cards:** the material becomes outstanding again and its cost drops, so closure is blocked until it is issued again or removed.
- **Closed Job Cards:** the historical cost would change. It should be refused, or the Job Card reopened first; there is no general reopen action.
- **Reports:** undoing an issue from an earlier month changes that month's Issued Value. A return record dated today would not.

Decision needed: whether either must be in this release. Without them nothing existing gets worse; staff must note such cases and must not enter a false receipt or issue. The screen says so.
