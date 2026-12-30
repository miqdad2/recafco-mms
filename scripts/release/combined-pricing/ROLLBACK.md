# Going back after the combined pricing release

| Problem | Use |
|---|---|
| Only entering costs fails (Correct Unit Cost, Add Cost, purchase cost on Add New Material) | 1. Corrections-off build |
| The release as a whole fails | 2. Patched previous build (`519f4c4`) |
| Neither build can run | 3. SQL rollback, only with separate approval |

**Not suitable for routine recovery:** plain `0618d53` (or `cf457ef`), and the SQL rollback. The plain builds do not read the correction history: once a unit cost has been corrected, closed Job Card totals change.

Builds 1 and 2 change no data and need no script, before or after. In tests on disposable databases, closed totals, Issued Value, Received Value, stock values, stock quantities and correction history were identical to the release, including corrections saved without a reason (last tested 2026-12-28 on `1a16ff4` with all seven migrations, upgraded from the `0618d53` database; both patches were updated for this release). Tested again on 2026-12-30 with release `19e78e3`: the printed figures of 21 closed Job Cards were the same on the release and both builds, and stayed the same after work was saved on build 2 and the release was started again.

Tested on 2026-12-30 with the release blocker fixes (`bec7faf`), on a database copy with 78 migrations: the printed figures of 40 closed Job Cards (417 figures) were the same on the release, on build 1, on plain `9783356` and on the release again. Build 1 refuses cost corrections and keeps the three fixes (Add & Issue for unlisted materials, no stock on finished Job Cards, one record per form) and the shortage approval. Plain `9783356` starts and works on the same data, but it has none of the three fixes. While it runs, tell staff not to submit a stock form twice, not to issue a material that is not on the Job Card, and not to use a finished Job Card.

## Prepare before the release

Prepare builds 1 and 2, each in its own folder with its own `.env`:

1. Start from a clean copy of the source: this release for build 1, `519f4c4` for build 2. That is `0618d53` with the Next.js security update; do not build plain `0618d53`, which has the older Next.js.
2. `git apply --check <patch>`, then `git apply <patch>`.
3. `npm ci`, `npx prisma generate`, `npm run build`.

To go back, switch MMS to that folder. Keep the database as it is: do not undo migrations or restore a backup. To return, switch MMS to the release folder.

## 1. Corrections-off build (first choice for a correction-only failure)

This release with `fallback-corrections-off.patch`.

- Nobody can correct or add a unit cost or an estimate, Super Admin included. Add New Material shows no Unit price and Total amount; registering at zero and Save & Receive with a quantity still work.
- Inventory Control still shows Inventory Unit Cost, Stock Value and estimates already entered, without Add Cost.
- A form that is already open cannot save (see the staff instruction below).
- Correct Inventory (Super Admin) stays available. Its Correct Opening Stock can still change an opening unit cost: tell the Super Admin not to use that field while this build runs.
- Everything else stays: price switches, Default Job Card Price, Verify Price, and corrections already made.
- Material Details does not show the Inventory Unit Cost card, so the cost history is temporarily hidden, not deleted. Every correction stays in the database and in effect, and the history shows again when the release is back.
- Admin Settings still shows the "Correct inventory unit costs" switch, but it has no effect.

### Staff instruction: open cost forms

Give this to the Manager, Data Entry and Super Admin right after switching to this build:

> **Refresh any page that was open.** If a Correct Unit Cost or Add Missing Cost form shows a message, do what that message needs:
>
> - **"Cost corrections are temporarily unavailable. Refresh this page."** Write down the material, receipt and typed amount, then select **Refresh Page**. Do not retry the old form. After refreshing, check whether corrections are available before entering the amount again. If Correct Unit Cost and Add Missing Cost are not shown, wait until the normal version is back.
> - **"The connection was lost" after Save Cost.** The cost may already be saved. Write down the material, receipt and amount. Once connected, open the material in a new tab and check its current cost and cost history before retrying. If they are not shown, wait until the normal version is back and check then.
> - **A message about your permission or a changed record.** Follow the message on the screen.

Do not tell staff that nothing was saved unless the current cost and history confirm it. The "temporarily unavailable" message does not show whether an earlier Save Cost succeeded.

## 2. Patched previous build (wider fallback)

`519f4c4` with `fallback-0618d53.patch`, so that it still reads the correction history and keeps opening stock Super Admin only. It needs the upgraded database. Use it only when build 1 cannot be used.

**It removes these features while it runs:**

- **The new price switches.** The previous version's rules apply, whatever was set in Admin Settings. The settings are kept for the return.
- **Default Job Card Price.** New Job Cards are not filled with it. Saved defaults are kept.
- **Verify Price.** A pending request can be received at a price nobody has verified.
- **Correct Unit Cost and Add Missing Cost.** Corrections already made stay in effect.
- **The simplified Add New Material form, estimates and Inventory Unit Cost for Data Entry.** Estimates are kept for the return.
- **The once-per-material check for typed opening stock.** Only a Super Admin can add opening stock here too (typed, Excel import and Needs Verification), but this version does not stop them from adding it twice for the same material.
- **Correct Inventory.** Corrections already made stay in effect. A blocked Delete says again to issue the stock first: do not do that.
- **The shortage approval and exact-item receiving safeguards.** Process Materials can again record a shortage as received.
- **The shortage rule and Edit Materials with an open request.** New Job Cards request the full quantity again, without the Manager's approval and without looking at stock. A general delivery is no longer refused while a Job Card waits for approval. After returning to the release, the Manager checks "Still to receive" on requests made meanwhile.
- **Order totals and the rest of a partial delivery.** The previous version uses quantity × unit price, not the confirmed printed total, and closes the request without a new one for the rest.
- **Prices with more than 3 decimals on open Job Cards.** An estimate such as 1.153846 shows as 1.154, and saving a price change in Edit Job Card can store 1.154. Closed cards are not affected.

### Staff instruction: pending priced requests

Give this to everyone who receives stock before switching to this build. It is for Materials Requests that are not for a Job Card and already have a price.

> **Verify Price is not available. Do not receive a pending request that has a price.** Keep the goods and the supplier invoice together and tell the Maintenance Manager. Receive it after the normal version is back and the price is verified.
>
> **If the goods cannot wait,** only the Maintenance Manager or a Super Admin who can see costs may receive it:
> 1. Compare the Unit Price with the supplier invoice. It is the price for one purchase unit (for example one box), not one piece.
> 2. Correct the Unit Price in the Receive form if it is different. Do not clear it: the request price is then used.
> 3. Check every item. All items on the request are received together, and it cannot be received again.
> 4. Write down the request number, price and invoice number.

A user without cost access is not shown the price, but it is still used. `scripts/sql/priced-requests-awaiting-receipt.sql` (read only) lists the requests this applies to.

After returning to the release:

- Check the written list against the invoices. Correct a wrong cost with Correct Unit Cost.
- Requests still pending need Verify Price before receipt, including priced requests created while this build was running.

## 3. SQL rollback (not for routine recovery)

`scripts/sql/rollback-unit-cost-corrections.sql`, and `rollforward-unit-cost-corrections.sql` to return. Only when a build that does not read the correction history must run. Both need `unit-cost-rollback-rules.sql` beside them and only list changes until run with `-v apply=yes`. Stop MMS, make a backup and get separate approval first.

The scripts keep the totals of Job Cards that are already closed, or stop without changing anything. They do not protect the following:

- **Historical reports change** while the older build runs. Received Value and stock value return to the uncorrected costs, past months included. Issued Value rises by the prices saved on closed Job Cards. The FMP dashboard receives the changed figures. Test example: December Received Value 4,415 became 155, Issued Value 82 became 314, stock value 4,760 became 230 KWD.
- **Job Cards closed meanwhile can keep an incorrect cost for good.** Open cards, new issues and closures use the uncorrected cost, and the roll-forward does not repair them. Test example: a card that should close at 21 KWD closed at 2 KWD. The roll-forward lists new issues that saved an uncorrected cost and closed cards whose closing price it saves for good. Check both lists.
- **An unknown price can block the return.** If a Job Card was closed meanwhile with an unknown material price, and returning the corrected cost would make that price known, the roll-forward stops and changes nothing. There is no automatic fix. Stay on a build that works with the rolled-back data and decide each listed card before trying again; do not edit the data to get past the check.
