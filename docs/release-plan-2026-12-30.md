# Deployment plan: MMS release candidate, 2026-12-30

**Not executed. Every production step below needs the owner's approval first.** The commands are in [full-release-preparation.md](full-release-preparation.md); this page gives the order, the checks for this release and the points where to stop.

## Which version is live? Settle this first

The starting point is not confirmed, and it decides the migrations and the way back:

| | Case A | Case B |
|---|---|---|
| Live version | `0618d53` or `519f4c4` | `9783356` |
| Migrations applied | 71 | 78 |
| Pending | The seven in section 3 | None: skip `migrate deploy` |
| Going back after the release | The patched previous build | Plain `9783356`, unpatched |

Case B comes from the 28 December deployment conversation. No report was saved, so it is history, not a checked state. `preflight-readonly.ps1` reports the real state, expects case B and stops on any difference. `scripts/sql/release-pending-migrations.sql` gives only the migrations: seven rows "pending" (A) or "applied" (B). In case B never go back to `519f4c4`: it is older than the live version.

## 1. What is released

Branch `release/mms-candidate-20261230`. It contains everything in [release-2026-12-30-combined.md](release-2026-12-30-combined.md), plus:

| Change | Commit |
|---|---|
| Edit Materials while a Materials Request is open | 6a8353e |
| One shortage and approval rule for every Job Card request | a629ad2 |
| General-stock deliveries while a Job Card waits for the same material | 794ec72 |
| A returned request whose materials are already in stock is approved without a reason | 1942c7d |
| Add & Issue; no stock or requests on a finished Job Card; an Issue or Receive form is saved once | `fix/release-blockers-20261230` |
| Asset Repair History: current site, the Job Card's own charges, amounts not included, print | `feature/asset-history-report` |

The corrections need no migration. The other commits change only tests, documents and read-only checks.

**Not included:** Cancel Request and its migration `20270103000000_materials_request_cancelled`, Return Unused Material, Correct Mistaken Issue, Cancel Remaining Quantity, Adjust Stock, Add / Edit Asset for Data Entry, the Inter font and the architecture review.

## 2. What staff will notice

- **Materials Requests ask only for what stock does not cover.** A Job Card fully covered by stock has no request; use Process Materials.
- **The Manager approves before a Job Card shortage can be received.**
- **While an open Job Card is short of a material and its request is not approved,** Data Entry, Store Keepers and anyone else without `parts_requests.approve` cannot record a general delivery of that material. They can today. The message names the Job Card and says what to do. The Maintenance Manager or a Super Admin can record it; the Job Card then asks only for what is still missing.
- **Older open requests made for the full quantity** wait until the Manager checks "Still to receive".

## 3. The seven migrations

78 in the release. In case A production has 71 and these seven are pending. None deletes a row or changes an existing quantity, price or status.

| Migration | What it changes |
|---|---|
| `20261227000000_material_price_permissions` | Price permissions for Default Price, Job Card and closure, given to roles; a default price per material; a history table for default prices |
| `20261228000000_material_price_issue_request_receipt` | Price permissions for issue, request and receipt; who authorized a request price and when. Priced requests already waiting must be verified before receipt |
| `20261229000000_request_price_verification_guard` | A trigger that clears a price verification when the price, unit or conversion changes later |
| `20261230000000_inventory_unit_cost_corrections` | A history table for unit cost corrections; the permission to correct, for Super Admin and Maintenance Manager |
| `20261231000000_data_entry_inventory_cost_default` | Gives Data Entry that permission, unless the switch was already used |
| `20270101000000_unit_cost_correction_reason_optional` | The reason for a correction may be empty |
| `20270102000000_purchase_costs_and_estimates` | Estimates table, printed invoice total, protection against saving a request twice. Estimated Job Card prices keep 6 decimals instead of 3; this rewrites `work_order_required_parts` once under a lock |

## 4. Before the day (nothing changes)

1. The owner approves the exact commit hash. Build the archive from it, add `scripts` to the folder list in the runbook, and record its SHA-256.
2. Run `scripts/release/combined-pricing/preflight-readonly.ps1` on the server. It reports the folder PM2 runs and the one it would start after a restart, the live version, the database, the migration history and the pending migrations, and stops on any mismatch. It expects case B. For case A, stop, find out why, and only then run it again with `-ReportedVersion 519f4c4` (or `0618d53`) `-ReportedMigrations 71`. It also lists stock that was issued to a Job Card without being on its list.
3. Run `scripts/sql/release-permission-check.sql`.
4. Prepare the release and both fallback builds, each in its own folder ([ROLLBACK.md](../scripts/release/combined-pricing/ROLLBACK.md)). Do not start them.
5. Check free disk space for the dump, the uploads copy, a test restore and three builds.

**Stop if** the live version and the migration list do not both match case A or both match case B, or a migration is failed or unknown.

## 5. Cutover

1. Tell staff to save and sign out. Record every PM2 process and its restart count.
2. Stop only `recafco-mms`. MMS stays closed until step 9.
3. **Back up PostgreSQL** with `pg_dump --format=custom`; record its SHA-256.
4. **Back up uploads** with robocopy, then compare path, size and SHA-256 of every file.
5. Copy both off the server and compare again.
6. **Restore check:** restore the dump into a new, empty database, never over the live one. Compare the row count of every table with production, and check that it shows the same number of migrations. Copy the uploads backup to an empty folder and compare every hash. **Stop if anything differs.**
7. Case B: `prisma migrate status` must say nothing is pending; go to step 8. Case A: run `prisma migrate status` (exactly seven pending), `prisma migrate deploy`, then `release-pending-migrations.sql` (seven applied, 78, 0 failed). If a migration fails, keep MMS stopped and do not start any version until the state is understood.
8. Switch the folder, keeping the live `.env` and `uploads`, and run `pm2 restart recafco-mms`. Never use `pm2 restart all`, and do not restart PostgreSQL, Caddy or another application.
9. Check before opening to staff:
   - `/api/health` on port 3100 and on the public address.
   - Sign in as Manager, Data Entry and Store Keeper.
   - Dashboard, Job Cards, Inventory Control, Reports, and one old attachment.
   - The printed total of three closed Job Cards, compared with prints made before the cutover.
   - All other PM2 processes have the same restart count as in step 1.
10. Open MMS. Watch the log for the first hour.

## 6. Going back

Keep the upgraded database. Do not undo migrations and do not restore the backup: that would lose work saved since the cutover.

1. Only cost entry fails: the corrections-off build.
2. The release fails. Case A: the patched previous build, `519f4c4` with `fallback-0618d53.patch`. Case B: the retained live folder, `9783356`.

Stop `recafco-mms`, switch the folder with `.env` and the **current** `uploads`, restart `recafco-mms`, repeat step 9. **In case A do not run the plain previous version:** it ignores unit cost corrections, so closed Job Card totals can change. Restoring the database is a separate decision, only for damaged data.

## 7. Rehearsed on disposable data, 2026-12-30

| Rehearsal | Result |
|---|---|
| Restore of a local backup with 71 migrations, dumped and restored again | Every table identical |
| Upgrade 71 to 78 | Exactly the seven pending; 6 seconds. Every earlier value unchanged; only new columns, 7 permissions, 18 role grants and 25 audit rows were added |
| Release, corrections-off and patched previous build on the same upgraded database | 78 page openings each as Manager and Data Entry, no error. The 168 figures printed on 21 closed Job Cards are the same on all three. The data had 12 cost corrections and 17 estimates |
| Work saved on the patched previous build, then back to the release | Job Cards were created, received and issued there; the release then opened every page, and all 21 closed cards were unchanged |
| Plain `9783356` and the release side by side on the upgraded database | 78 page openings each, no error; the same 168 figures. Materials were received and issued on `9783356`; the closed totals on the release stayed the same |
| Uploads: 36 files, 75 MB, copied and restored | Path, size and SHA-256 identical; a deliberately changed file was detected |

Production data is larger, so its times will be longer. The folder switch, PM2 and the off-server copy were not rehearsed.
