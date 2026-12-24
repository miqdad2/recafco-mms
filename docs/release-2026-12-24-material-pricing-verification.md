# Release verification — Job Card material pricing (2026-12-24)

Status: **verified locally, NOT ready to deploy** — one open decision (section 3).
Nothing committed, pushed, deployed or run against production.

Branch `integration/opening-stock-import-20261125`, HEAD `abe0fbf`, 17 commits ahead of
`origin/main` (earlier release work, see `docs/release-2026-12-23-deployment-plan.md`),
plus the uncommitted changes listed in section 5.

## 1. Cost consistency (confirmed material costs)

Disposable `recafco_pricing_test`, local production build on 127.0.0.1:3100.
S1 = the approved example (inventory radiator, Data Entry price 3.500, issued with no
price; manual Oil Filter 2.500; labour 3.346). S2 = a 520.000 KWD outside job (High Cost).

| Surface | S1 (6.000 / 9.346) | S2 (520.000 / 523.346) |
|---|---|---|
| Manager Closure Review (before and after approval) | PASS | PASS |
| Job Card Detail (Material Cost) | PASS | PASS |
| A4 print (Total Material Cost, Grand Total) | PASS | PASS |
| Cost Reports page and report rows | PASS | PASS |
| Finance Reports (one maintenance total = sum of every Job Card total, 710.106) | PASS | PASS |
| Excel export `costs` | PASS | PASS |
| Excel export `work-orders` | PASS | PASS |
| Asset maintenance history print | PASS | PASS |
| CEO Job Cards list (active High-priority cards, CEO scope) | PASS (9.346) | PASS (523.346) |
| CEO High Cost filter (≥ 500 KWD) | low card excluded | high card included |

Closed Job Cards (modal) shows labour only — no material cost to compare.
The CEO list only shows active High / Urgent cards and cards waiting for purchase or CEO
approval (existing visibility rule), so it was checked with two active High-priority cards.
All surfaces use the same calculation (`priceJobCardMaterials` / `getJobCardCostTotalsBulk`).

## 2. Manager corrections are isolated — PASS

Correcting one issue price (4.000 → 6.000, with reason) then approving changed only that
issue. Unchanged: stock balance, quantities, number of movements, latest stock price, stock
value, material settings, and the other open Job Card using the same material (prices and
total). Store Keeper is refused. Inventory master prices are never written.

## 3. Historical cost protection — FAILS in two cases (open decision)

| Case | Result |
|---|---|
| Closed by a Manager with cost permission, all prices known | PASS — prices are saved at approval; a later receipt at 99.000 left the card at 6.000 |
| **S3** Closed with a material that had **no price at all**, later a priced receipt (7.500) is added | **FAIL** — card total 1.000 → 16.000; the line counted as unpriced before, priced after |
| **S4** Closed by a Manager **without cost permission** (approved decision 4: confirms no prices); the issue had no saved price and used the latest stock price 2.000; later receipt at 9.000 | **FAIL** — card total 9.000 → 23.000. The manual line's Job Card price (stored on the line) stayed. |

Cause: an issue with no saved price is priced by the material's **latest** stock price at
the moment a report runs (approved price order, step 3b). Nothing marks a closed card's
unknown price as final, and a no-cost closer saves nothing.

This also applies to **every existing closed Job Card in production**: issues made before the
2026-12-23 issue-price release have no saved price, so their reported material cost already
follows the latest stock price today (existing behaviour since that release).

Read-only query to size it on production (run on the server, changes nothing):

```sql
SELECT count(DISTINCT m.related_work_order_id) AS closed_cards_with_unpriced_issues,
       count(*)                                AS unpriced_issues
FROM offline_inventory_movements m
JOIN work_orders w ON w.id = m.related_work_order_id
WHERE w.status = 'Closed' AND w.deleted_at IS NULL
  AND m.movement_type = 'ISSUED' AND m.deleted_at IS NULL AND m.unit_cost IS NULL;
```

### Proposed fix (needs approval — changes how closed cards are priced; no migration)

For a **closed** Job Card, step 3b uses the latest stock price **as of the closure approval
time** (receipts after closure are ignored). Open cards keep using the latest price.

- Fixes S3 (no price existed at closure → stays unpriced) and S4 (frozen at the closure-time
  stock price) without changing decision 4 or any permission.
- Existing closed cards become stable from deployment on; a card whose material received a
  priced receipt **after** its closure would show a different (closure-time) figure than
  today. Size it with the query above first.
- Alternative for S4 only: let closure save the shown price even for a no-cost closer — this
  changes approved decision 4, so not proposed.

## 4. Earlier approved improvements — intact

| Check | Result |
|---|---|
| Wizard size: steps 1/2/3/5/6 94vw, max 1,480 px, ≤ 88% height; Step 4 96vw, max 1,680 px, ≤ 92% (1920–390 px) | PASS |
| No horizontal scroll at any tested width | PASS |
| Inventory search list placement (first / last of six lines, above / below, keyboard, mouse, last result) — 56 checks | PASS |
| Bordered material entry table, Data Entry prices, totals, add / remove, review wording — 19 checks | PASS |
| Date of Order = today in Kuwait; optional dates / time empty and saved NULL; history / draft / Back kept — 20 checks | PASS |
| A4 print layout (Job Card details, work team, labour, materials, final cost, signatures) | PASS |
| Worker hours and labour (integration suites: manager hours, worker hours review, labour totals, closure hours) | PASS |

Known wording issue (not fixed — waiting for approval of scope): the A4 print note under
materials still says manual lines' cost "is included only after the Manager confirms it";
since 2026-12-24 their Data Entry price counts before confirmation.

## 5. Release checks

| Check | Result |
|---|---|
| `npm run lint` | PASS |
| `npm run typecheck` | PASS |
| `npx prisma validate` | PASS |
| `npm run db:check` | PASS |
| Unit tests | 421 / 421 |
| Integration (fresh restore `recafco_release_20261224_test`, all migrations) | 230 passed, 3 failed, 2 skipped — the 3 are the known Material Master fixture dependency (needs "Filter 5" and a zero-balance material); 2 skipped need external workbooks |
| `npm run build` (Turbopack) | PASS (the earlier Inter font failure did not recur) |
| `next build --webpack` | PASS, 78 / 78 pages |
| E2E (Playwright specs) | not run — they target the dev server and dev DB; selectors updated |

### Uncommitted changes (35 paths)

New: `components/dashboard/closure-material-costs.tsx`, `lib/backend/work-orders/material-cost-review.ts`,
`lib/work-orders/material-cost-rules.ts`, `prisma/migrations/20261224000000_job_card_material_costs/`,
`tests/integration/job-card-material-costs.integration.test.ts`, this document.

Modified: `CLAUDE.md`, `context/progress-tracker.md`, `prisma/schema.prisma`,
`app/(dashboard)/maintenance/work-orders/[id]/page.tsx`, `app/(dashboard)/maintenance/work-orders/[id]/print/page.tsx`,
`app/(dashboard)/reports/costs/page.tsx`, `app/actions/closure-requests.ts`, `app/actions/daily-activity-materials.ts`,
`app/actions/maintenance.ts`, `app/actions/offline-inventory.ts`, `app/actions/workflow.ts`,
`components/dashboard/closure-review-modal.tsx`, `components/ui/large-form-modal.tsx`,
`components/work-orders/daily-activity-materials-modal.tsx`, `components/work-orders/work-order-wizard.tsx`,
`lib/backend/work-orders/job-card-creation.ts`, `lib/backend/work-orders/manager-work-hours.ts`,
`lib/backend/work-orders/service.ts`, `lib/reports/job-card-cost-columns.ts`, `lib/security/permissions.ts`,
`lib/work-orders/job-card-cost-summary.ts`, `lib/work-orders/job-card-form.ts`,
`tests/integration/closure-approval-hours.integration.test.ts`, `tests/integration/manager-work-hours.integration.test.ts`,
`tests/e2e/{inventory-custom-units,inventory-edit-material,inventory-flexible-import,maintenance-workflow,manual-requirements,mixed-materials}.spec.ts`.

### Migrations pending for production (per CLAUDE.md — confirm with `npx prisma migrate status` on the server)

In this order, after a backup, with `npx prisma migrate deploy` only:

1. `20261207000000_profiles_employee_number_unique` (run `scripts/sql/employee-id-login-preflight.sql` first)
2. `20261213000000_attachment_client_upload_id`
3. `20261213010000_independent_uploads`
4. `20261221000000_service_contract_warranty_attachments`
5. `20261221010000_service_contracts_manage_permission`
6. `20261222000000_manager_work_hours_adjustment`
7. `20261222010000_worker_hours_manager_review`
8. `20261223000000_issue_unit_cost_source`
9. **`20261224000000_job_card_material_costs`** (new — additive: four nullable columns on
   `work_order_required_parts`, new table `job_card_material_cost_changes`)

All are additive. The code requires every one of them. Local dev DB: all applied.

**Note (added after verification):** another session has since added
`20261225000000_asset_document_renewals` (asset document renewals — not part of this pricing
release) to the same working tree and regenerated the Prisma client. It is applied only to the
disposable `recafco_assetdocs_test` and — with the user's approval, after a backup — to the
local dev DB (`migrate status`: up to date). It is a separate release item and must be added to
the production migration list if it ships together with this work. The verification above
ran before that change; separate the two pieces of work before committing, and rerun the
checks on the final tree. The two disposable databases used here (`recafco_pricing_test`,
`recafco_release_20261224_test`) do not have it.

A further separate item from another session, `20261226000000_supervisor_involvement`
(nullable `work_order_worker_assignments.supervisor_involvement`; Supervision Only / Worked in
the print, Closure Review worker table and `closure-requests.ts`), is being applied to the local
dev DB after a backup. It also belongs on the production list if it ships with this release.

## 6. Known limitations

- Section 3 (historical cost of closed cards with unknown or stock-derived prices).
- Search results show at most 10 Inventory matches (existing limit).
- Phone keyboard behaviour of the wizard not tested on a real device.
- E2E specs not run (environment); Material Master integration suite needs fixtures.
- Test data remains in disposable databases only (`recafco_pricing_test`, `recafco_release_20261224_test`,
  including a "Release Check CEO (test)" account in `recafco_pricing_test`).

## 7. Deployment readiness

Not ready until the section 3 decision is made (approve the proposed fix, or accept the
behaviour). After that: commit, rerun the checks in section 5, back up production, confirm
pending migrations with `migrate status`, apply them in order, then deploy the build.
