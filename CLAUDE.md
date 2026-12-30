# RECAFCO Maintenance Management System — Development Context

## Required Reading Order

Before implementing or making an architectural decision, read:

1. `context/project-overview.md`
2. `context/architecture.md`
3. `context/ui-context.md`
4. `context/code-standards.md`
5. `context/ai-workflow-rules.md`
6. `context/progress-tracker.md`

Update `context/progress-tracker.md` after every meaningful implementation or database-state change. Update the relevant context file whenever architecture, scope, standards, UI conventions, feature flags, or deployment assumptions change.

## Project Identity

- Application: RECAFCO Maintenance Management System
- Company: RECAFCO
- Region: Kuwait
- Currency: KWD
- Purpose: Internal enterprise maintenance, store, purchase, finance, asset, and work-order management
- Model: Single-tenant internal application
- Public access: Out of scope

## Current Verified Stack

| Area | Technology |
|---|---|
| Framework | Next.js 15 App Router |
| Language | TypeScript strict mode |
| UI | React + Tailwind CSS v4 |
| Components | Custom shared components |
| Icons | `lucide-react` |
| Database | PostgreSQL |
| ORM | Prisma 6 |
| Authentication | Custom local authentication |
| Password hashing | `bcryptjs`, cost factor 12 |
| Sessions | Database-backed, HTTP-only cookie |
| File storage | Local filesystem under `uploads/` |
| Notifications | In-app database notifications |
| Realtime | SSE notification stream |
| Validation | Zod |
| Excel export | `exceljs` |
| QR codes | `qrcode` |
| Package manager | npm |

Do not assume Supabase Auth, Supabase Storage, shadcn/ui, Radix UI, Recharts, React Hook Form, TanStack Table, next-pwa, Socket.IO, MinIO, Redis, Valkey, or NestJS are active.

## Current Database State

The previous local PostgreSQL operational database was not recovered. The codebase and migration history were recovered from Git. A fresh PostgreSQL database was created and all 31 SQL migrations were applied (31st: `estimated_work_hours_unit10g13`, additive nullable `estimated_labor_hours` column on `work_orders` and `estimated_hours` column on `work_order_worker_assignments`).

Verified baseline:

- 17 roles
- 55 permissions
- 276 role-permission assignments
- 7 departments
- 15 assets
- 25 spare parts
- 20 seeded work orders
- 2 active users: Super Admin and Maintenance Data Entry
- 0 technician assignments
- 0 parts requests
- 0 purchase requests
- 0 purchase orders
- 0 inventory movements
- 0 workflow instances
- Inventory check implemented but disabled: `inventory_check_enabled = false`

Do not claim that the previous live operational data was recovered.

Local dev DB state since 2026-10-31 09:43: all demo Job Cards, Materials Requests, General Requests and inventory materials were removed by two administrator-approved one-time cleanups (0 materials, 0 Job Cards, 0 requests; 171 assets, 2 worker profiles, 11 users kept). Import batch MATERIAL-IMPORT-20261031-084634-QRT6 still shows 1,523 imported; those materials were removed afterwards (audit `offline_inventory.material_import_removed`). Details and backup location are in `context/progress-tracker.md`. The hard delete of those Job Cards was a one-off exception; the rule below still applies. Checked 2026-11-25: the local dev DB again holds the 1,523 materials (batch MATERIAL-IMPORT-20261031-105957-UOZR, "LIST - Copy.xlsx") plus 3 received / 3 issued test movements.

Migrations added 2026-10-26 (48 total): `20261026000000_job_card_submission_idempotency` (nullable unique `work_orders.client_submission_id`, idempotent New Job Card creation) and `20261027000000_job_card_deletion_and_time_corrections` (`job_card_deletion_requests`, `work_session_time_corrections`, three nullable `original_*` columns on `work_order_work_sessions`). Both are applied to the local dev DB (13:15:58 via `prisma migrate deploy`); the code requires both. Any other database (production): back up, then `npx prisma migrate deploy` BEFORE the new code starts. Use only `migrate deploy` — `schema.prisma` does not mirror every DB foreign key/default (pre-existing drift), so `migrate dev` / `db push` would try to drop real constraints. Third migration 2026-10-27: `20261027010000_manual_work_time_entries` (`work_session_time_corrections.entry_kind` correction|manual_entry, `worker_assignment_id`, session/original_* nullable for manual entries only — enforced by `work_session_time_corrections_shape_check`). Applied to the local dev DB 2026-10-27 after a pg_dump backup; required by the code; production needs all three, in order, via `migrate deploy`. The next migration's folder name must sort after `20261027010000` (the 20261027* ones are future-dated relative to their creation and already applied, so do not rename them). `20261027020000_job_card_start_end_dates` (nullable `work_orders.job_card_start_date` / `job_card_end_date` date + check constraint) is applied to the local dev DB (2026-10-27 12:00:15) and required by the Job Card Start/End Date code; other databases need it via `migrate deploy` after a backup. `20261027030000_worker_time_single_closure_approval` (applied to the local dev DB 2026-10-27 14:22:11 — `_prisma_migrations` row recorded) (additive: `work_order_work_sessions.start_time_known` / `end_time_known` / `period_is_span`; `work_session_time_corrections.client_submission_id` (unique) + status `Recorded` + shape check extended; approvals status `Closure Returned`; seeds notification event `job_card.closure_returned`). The worker-time code requires it — every Job Card page reads the new session columns — so apply it (backup first, `migrate deploy`) before running this code anywhere. `20261028000000_job_card_requirement_confirmations` (additive: new table `job_card_requirement_confirmations` — "No Workers / No Materials Required", one active row per Job Card + requirement via partial unique index, superseded never deleted) is REQUIRED by the closure-requirements code (Daily Activity, Dashboard, Job Cards list, Job Card detail, Closure Review and requestJobCardClosure all read it) and is applied to the local dev DB (`_prisma_migrations` finished_at 2026-10-28 13:50:54); any other database needs it (backup first, `migrate deploy`) before running this code. Next migration must sort after `20261028000000`. `20261029000000_inventory_item_code_import_archive` (additive: `inventory_material_settings.item_code` + case-insensitive partial unique index, `archived_at`/`archived_by`/`archive_reason`; new table `inventory_material_import_batches`) is REQUIRED by the Inventory Control code (every balance read selects the new columns) and is applied to the local dev DB (`_prisma_migrations` finished_at 2026-10-29 15:09:20); any other database needs it (backup first, `migrate deploy`) before running this code. `20261031000000_material_master_edit_fields` (additive: nullable `inventory_material_settings.category` / `part_number` / `ss_rec_code` / `location`, master values that take priority over the movement-derived display values) is REQUIRED by the Inventory Control code and is applied to the local dev DB (`_prisma_migrations` finished_at 2026-10-31 09:28:33); any other database needs it (backup first, `migrate deploy`) before running this code. `20261101000000_job_card_time_details` and `20261101000001_job_card_opened_at_needs_date` (additive: nullable `work_orders.job_card_opened_at` / `work_completed_at` plus a Kuwait-day check) are REQUIRED by the Job Card pages, closure review and print (rules in `lib/work-orders/job-card-timing.ts`) and are applied to the local dev DB; any other database needs them (backup first, `migrate deploy`) before running this code. Next migration must sort after `20261101000001`. `20261125000000_opening_stock_import_batches` (additive: new tables `opening_stock_import_batches` — unique submission id, file SHA-256 and row-content SHA-256 — and `opening_stock_import_rows`, one record per source row) is REQUIRED by the Import Opening Stock code and is NOT yet applied to the local dev DB or production (only to the disposable `recafco_osi_test`); any database needs it (backup first, `migrate deploy`) before running this code. Next migration must sort after `20261125000000`. `20261126000000_opening_stock_verification` (additive: verification / correction columns and `row_version` on `opening_stock_import_rows`, table `opening_stock_row_events`, trigger protecting the original `source_*` values) is REQUIRED by the Needs Verification code (`/store/offline-inventory/needs-verification`, and the Inventory Control page reads its count); per the user (2026-11-28) it is applied in production with release e9882b9, NOT to the local dev DB; apply after `20261125000000` (backup first, `migrate deploy`). Next migration must sort after `20261126000000`. `20261127000000_opening_stock_register_different` (additive: `opening_stock_import_rows.different_material_proposed` / `different_material_reason`; events action `registered_different`) is REQUIRED by the Register as Different Material code; per the user (2026-11-28) applied in production with release e9882b9, NOT to the local dev DB; apply after `20261126000000` (backup first, `migrate deploy`). Next migration must sort after `20261127000000`. `20261128000000_job_card_manual_requirements` (additive: `work_order_required_parts.entry_type` NOT NULL DEFAULT 'inventory' with a check, plus a shape check for 'manual' rows) is REQUIRED by the Job Card manual materials / outside services code (every Job Card page and the material fulfillment read it) and is the only migration pending for the next release; NOT applied to the local dev DB or production; apply after `20261127000000` (backup first, `migrate deploy`). Next migration must sort after `20261128000000`. 20261125–20261128 were applied to the local dev DB (`recafco_maintenance`) on 2026-12-03 via `migrate deploy` after a pg_dump backup (`recafco_maintenance-before-migrations-20261125-28-*.dump` in Documents\recafco-backups); row counts unchanged. `20261207000000_profiles_employee_number_unique` (additive: unique expression index `profiles_employee_number_normalized_key` on `upper(regexp_replace(btrim(employee_number), '\s+', '', 'g'))` for non-deleted, non-empty values; stops listing duplicates if any exist) backs Email or Employee ID sign-in. Applied to the local dev DB 2026-12-07 (backup `recafco_maintenance-before-migrations-20261207-08-*.dump`), NOT to production; sign-in works without it (it only enforces uniqueness). Before applying: backup, run `scripts/sql/employee-id-login-preflight.sql` (read-only, queries 1–3 must be empty), then `migrate deploy`. `20261208000000_auth_temporary_password_expiry` was withdrawn (applied only to the local dev DB, rolled back there 2026-12-07 after a backup; never in production) — do not recreate it. Next migration must sort after `20261207000000`. `20261221000000_service_contract_warranty_attachments` (additive: `service_contracts.record_type` default `service_contract` + check, nullable unique `client_submission_id`, new table `service_contract_attachments`) and `20261221010000_service_contracts_manage_permission` (permission `service_contracts.manage` for Super Admin, Maintenance Manager, Supervisor, Data Entry, Purchase Manager — checked by `canManageServiceContracts`; `assets.view` alone is read-only) are REQUIRED by the Service Contracts & Warranty code; applied to the disposable `*_test` DBs and the local dev DB (2026-12-21, with the pending 20261213* upload migrations; backup `recafco_maintenance-before-migrations-20261213-21-*.dump`), NOT to production (backup first, `migrate deploy`). Next migration must sort after `20261221010000`. `20261222000000_manager_work_hours_adjustment` (additive: `work_order_work_sessions.duration_source` default 'recorded'; correction `entry_kind` 'manager_adjustment' — Manager Working Hours, `lib/backend/work-orders/manager-work-hours.ts`) is REQUIRED by the Job Card work-time code (every session read selects the column); applied to the disposable `*_test` DBs and to the local dev DB (2026-12-22, backup `recafco_maintenance-before-migration-20261222-*.dump`), NOT to production (backup first, `migrate deploy`). Next migration must sort after `20261222000000`. `20261222010000_worker_hours_manager_review` (additive: `work_session_time_corrections.review_required` default false, `manager_reviewed_at`, `manager_reviewed_by` + check + partial index — Worker Hours Manager Review, `markWorkerHoursReviewed` in `work-time-corrections.ts`) is REQUIRED by the work-time code (every correction read selects the columns); applied to the disposable `*_test` DBs and to the local dev DB (2026-12-23 07:50, backup `recafco_maintenance-before-migration-20261222010000-20261223-075000.dump`), NOT to production (backup first, `migrate deploy`). Next migration must sort after `20261222010000`. `20261223000000_issue_unit_cost_source` (additive: nullable `offline_inventory_movements.unit_cost_source` 'manual' | 'automatic' + check) backs the optional issue unit price (`lib/store/issue-price.ts`, `lib/backend/store/issue-pricing.ts`): a new ISSUED movement stores `unit_cost` / `total_cost` — typed by a cost-permitted user, else the last known receipt / opening-stock cost, else NULL (unknown, never 0); earlier issues keep NULL and are priced by the last known cost, never rewritten; "last unit cost" reads exclude ISSUED rows. REQUIRED by the code (the generated client selects the column). Applied to the local dev DB 2026-12-23 11:05 (backup `recafco_maintenance-before-migration-20261223000000-20261223-110520.dump`) and the disposable `*_test` DBs, NOT to production (backup first, `migrate deploy`). Next migration must sort after `20261223000000`. `20261224000000_job_card_material_costs` (additive: nullable `work_order_required_parts.estimated_unit_cost` / `confirmed_unit_cost` / `cost_confirmed_by` / `cost_confirmed_at` + checks — confirmed cost only on 'manual' rows; new append-only table `job_card_material_cost_changes`) backs Job Card material pricing (`lib/work-orders/material-cost-rules.ts`, `lib/backend/work-orders/material-cost-review.ts`): Data Entry types an optional ESTIMATED unit cost on the New Job Card (`canEnterMaterialRequestPrice`, never a stock price shown to them; NULL = not entered, 0 = real zero); since 2026-12-24 (business decision: RECAFCO keeps no unit price for most stock) the Data Entry price is a real price — price order (`lib/work-orders/material-cost-rules.ts` resolveIssuePrice / resolveManualLinePrice, used by `priceJobCardMaterials` for Closure Review, print, Job Card page and every report): price saved on purpose on the issue (unit_cost_source <> 'automatic') or the manual line's confirmed cost, else the Job Card price (estimated_unit_cost), else the inventory price (automatic at issue, else latest stock price), else unknown. For a CLOSED Job Card the "latest stock price" is the stock price as of its closure approval (latest `approvals` row status Closed; only priced non-ISSUED movements with `created_at` at or before it, not deleted by then — `lib/work-orders/closed-card-stock-price.ts`, `getStockPriceMapsForWorkOrders` in `job-card-cost-summary.ts`); later or backdated receipts never change a closed card, no price at closure stays unknown, a closed card with no closure record has an unknown stock fallback. Closure approval (`approveJobCardClosure` / `closeWorkOrder` → `applyMaterialPricesInTx` with confirmShown) saves the Manager's edits and the shown price on every issue / manual line without one, in the closing transaction, so closed Job Cards keep their prices; only `canEditJobCardMaterialCosts` (Manager / Super Admin with cost permission) sets or corrects them in Closure Review ("Save Material Prices"), under `lockJobCardActivity`, with previous/new/reason/who/when in the change table — quantities and stock never change and no movement is created for a manual line. `getWorkTimeFingerprint` now also covers issue prices and manual confirmed costs, so a stale review can neither save prices nor approve closure; a Job Card with no materials keeps its old fingerprint value. Missing prices only warn ("Some material costs are missing. The grand total is incomplete."), never block closure. REQUIRED by the code (every Job Card page, closure review, print and cost report reads the columns). Applied to the local dev DB 2026-12-24 08:28 (backup `recafco_maintenance-before-migration-20261224000000-20261224-082802.dump`) and the disposable `recafco_pricing_test`, NOT to production (backup first, `migrate deploy`, after `20261223000000`). Next migration must sort after `20261224000000`. `20261225000000_asset_document_renewals` (additive: asset_documents details / versioning columns + checks + one-current partial unique indexes; table `asset_expiry_reminders`; permission `asset_documents.manage` for Maintenance Manager; events `asset.registration_expiry` / `asset.insurance_expiry` / `asset.document_expiry`) backs Asset Document Renewal (`lib/backend/assets/documents.ts`, reminders `lib/backend/assets/expiry-reminders.ts` started from `instrumentation.ts`). `assets.registration_expiry_date` / `insurance_expiry_date` stay authoritative; a current Daftar / insurance document sets them in the upload transaction; Edit Asset may not change a document-managed date. REQUIRED by the code (the generated client selects the new columns). Applied to the disposable `recafco_assetdocs_test` and to the local dev DB (2026-12-24, backup `recafco_maintenance-before-migration-20261225000000-20261224-125322.dump`), NOT to production (backup first, `migrate deploy`, after `20261224000000`). Reminders: failed deliveries are status `failed` and retried (≤ 5 attempts). Next migration must sort after `20261225000000`. Sign-in rules: `lib/auth/login-identifier.ts` (normal form; must equal the index expression) and `lib/auth/login-lookup.ts` (exactly one account or refused; "@" means email only); every sign-in failure shows one generic message; the per-account limit `checkLoginAccountRateLimit` stops identifier switching. Never rewrite stored Employee IDs automatically. New users and administrator resets get the default password `123` (`lib/auth/default-password.ts`, business decision 2026-12-07) and `must_reset_password = true`, but since 2026-12-08 (IT Manager: "Keep 123 for all for now. Upon request we can change for them.") that flag is stored only, NOT enforced: no redirect to /change-password, no API 403; `requireUser()` takes no options. Changing a password is optional (`/change-password`, open to every signed-in user, still refuses 123 via `lib/auth/password-policy.ts`); administrators reset to 123 on request. The password is never logged. Only a System Administrator may reset or edit another System Administrator. A cookie whose session is gone is cleared via `/api/auth/session-ended` (requireUser). Opening stock rules: `lib/store/opening-stock-matching.ts` — stock for an existing material is posted with its exact stored name and unit, units are never converted (PCS = Nos only for a confirmed material), clear rows post at import, uncertain rows are held (no stock) and resolved later from the same batch; since 2026-12-28 every way to post opening stock (Add New Material, Add Opening Stock, Excel import, Needs Verification) is Super Admin only, with the role read again inside the transaction, never a duplicate identity (same name or exact part number), one un-reversed posted import row per material (unique index on `opening_stock_import_rows` only — `offline_inventory_movements` gets no new constraint; an approved reversal soft-deletes the movement and sets `reversed_at/by/note` in one transaction), new materials get AMSOS Item Codes never reused. Inventory Control materials are ledger identities, not a master table: archived materials (zero balance) are excluded inside `getOfflineInventoryBalance()` / `searchOfflineInventoryMaterials()`; Item Code import, delete/archive/restore are Super Admin only (`lib/backend/store/material-master.ts`).

`20261226000000_supervisor_involvement` (additive: nullable `work_order_worker_assignments.supervisor_involvement` 'supervision_only' | 'worked', check: only on Supervisor rows) backs Supervisor's Involvement (`lib/work-orders/supervisor-involvement.ts`): NULL = not stated (older assignments keep the old overseeing rule, never inferred from zero hours); Supervision Only records no time (timer / manual / Manager Add Hours refused) and never blocks closure; Worked is a normal worker (no time blocks closure); Step 3 time goes through `recordManualWorkTime` / `setWorkerHoursByManager` with a per-Job-Card seeded submission id. REQUIRED by the code (every assignment read selects it). Applied to the local dev DB 2026-12-24 13:5x (backup `recafco_maintenance-before-migration-20261226000000-20261224-134919.dump`) and disposable `recafco_supv*_test`, NOT to production (backup first, `migrate deploy`, after `20261225000000`). Next migration must sort after `20261226000000`.

`20261227000000_material_price_permissions` (additive: permissions `material_prices.edit_default` / `edit_job_card` / `edit_closure` with role grants; nullable `inventory_material_settings.default_job_card_price` + check; append-only table `inventory_default_price_changes`) backs Material Prices (`lib/permissions/material-prices.ts`, `lib/backend/material-prices/`). Super Admin switches the rights per role in Admin → Settings → Material Prices; Data Entry can never get closure pricing. Every price write calls `hasPriceRightNow()` inside its transaction (rights re-read from the database, lock shared with the switch) and refuses the whole save with `PRICE_PERMISSION_CHANGED_MESSAGE`; never trust the session's or the client's copy. The Default Job Card Price is only a suggestion COPIED to a new line: it is never read by closure, reports or stock valuation, never filled from receipt costs, and changes only through Inventory Control or an explicit "Use this price for future Job Cards" tick. With Job Card price editing off, the server supplies the default for a new line and keeps saved prices. With closure price editing off, approval still works but saves no prices. REQUIRED by the code (the generated client selects the column). Applied to the local dev DB 2026-12-26 08:3x (backup `recafco_maintenance-before-migration-20261227000000-20261226-083634.dump`) and disposable `recafco_matprice_test`, NOT to production (backup first, `migrate deploy`, after `20261226000000`). Next migration must sort after `20261227000000`.

`20261228000000_material_price_issue_request_receipt` (additive: permissions `material_prices.edit_issue` / `edit_request` / `edit_receipt` with role grants — Data Entry request only, Manager all three; nullable `general_inventory_request_items.authorized_unit_price` / `price_authorized_by` / `price_authorized_at` + check, no backfill) completes the price switches. Prerequisites stay: issue and receipt prices also need cost visibility, request prices need `canEnterMaterialRequestPrice`; a switch never grants more. A price typed on an issue linked to a Job Card (Issue form, Process Materials) needs BOTH `edit_issue` and `edit_job_card` (`assertMayTypeIssuePrice`; lock order Job Card → price permission → material). At receipt (`lib/materials/receipt-price.ts`) a receiver without `edit_receipt` may only use the unchanged request price stamped in `authorized_*`; a request price without a matching stamp (every priced request from before this migration) is "not verified" and blocks the receipt for everyone until Verify Price (below). Unauthorized prices are refused, never dropped silently. REQUIRED by the code (every standalone request read selects the columns). Applied to the local dev DB 2026-12-26 09:12 (backup `recafco_maintenance-before-migration-20261228000000-20261226-091206.dump`) and disposable `recafco_matprice_test`, NOT to production (backup first, run `scripts/sql/priced-requests-awaiting-receipt.sql`, `migrate deploy`, after `20261227000000`). Not covered by a switch: opening-stock unit cost in Add New Material (cost permission).

`20261229000000_request_price_verification_guard` (additive: one function and trigger on `general_inventory_request_items`; no column) backs Verify Price (`lib/backend/general-inventory-requests/price-verification.ts`): Super Admin / Maintenance Manager with cost access and `edit_receipt` (`canVerifyRequestPrices`) confirm or correct the price of a pending standalone request; it writes only the price and its `authorized_*` stamp, never stock, quantity or status. Who / when / original / confirmed / conversion are in `audit_logs` (`general_inventory_request.price_verified`). The trigger clears the stamp when price, unit, stock unit or conversion changes without a new confirmation. Verify and receive both take the request row first (`lockGeneralInventoryRequest`), then the price permission lock. The code runs without this migration (no new column), but then a later unit change is not caught. Applied to the local dev DB 2026-12-26 10:02 (backup `recafco_maintenance-before-migration-20261229000000-20261226-100151.dump`) and disposable `recafco_matprice_test`, NOT to production (backup first, `migrate deploy`, after `20261228000000`). Known, not changed: a standalone request is completed on its first receipt even when less than requested arrived; the rest needs a new request. Next migration must sort after `20261229000000`.

`20261230000000_inventory_unit_cost_corrections` (additive: permission `material_prices.edit_inventory_cost` for Super Admin and Maintenance Manager; append-only table `inventory_unit_cost_corrections`) backs Correct Unit Cost / Add Missing Cost in Inventory Control → Material Details (`lib/backend/store/unit-cost-corrections.ts`). It changes only `unit_cost` / `total_cost` of one RECEIVED or OPENING_STOCK record, under the price permission lock then the material lock, and keeps the old values in the table; never quantities, issues, Issued Value, defaults, Job Card prices, request or import records. A closed Job Card uses the cost in force at its closure (`unitCostAt` in `lib/work-orders/closed-card-stock-price.ts`), so never read `unit_cost` of a stock record for a closed card without its corrections. Closure Review points out only an automatically saved price whose own receipt was corrected later (`correctedAutomaticPrice`); the Manager keeps or changes it. The closure fingerprint covers these costs. Any other code that changes a stock record's cost must write a correction row too. REQUIRED by the code. Applied ONLY to disposable `*_test` databases, NOT to the local dev DB or production (backup first, `migrate deploy`, after `20261229000000`). `20261231000000_data_entry_inventory_cost_default` (data only: one role grant) starts the switch on for Data Entry too, unless `audit_logs` shows an administrator already used that switch for Data Entry. Same status. **Rollback:** releases before this one do not read the corrections, so after any correction never start a plain older release (`0618d53`, `cf457ef`): closed Job Card totals would change. Use a fallback build (`scripts/release/combined-pricing/ROLLBACK.md`), which changes no data: the corrections-off build for a correction-only failure, else the patched `0618d53` (no price switches, Default Job Card Price or Verify Price while it runs). The SQL rollback / roll-forward scripts are a last resort, not for routine recovery: they keep the totals of cards already closed but change historical Received Value, Issued Value and stock value while the older release runs. Release preflight: `scripts/release/combined-pricing/preflight-readonly.ps1` (read-only). `prisma migrate deploy` alone cannot build an empty database (`0_init` fails, old problem): a new installation is a restored database, or the archived SQL baseline with the first three migrations marked applied. `20270101000000_unit_cost_correction_reason_optional` (additive: `inventory_unit_cost_corrections.reason` becomes nullable; recorded reasons stay) — staff no longer enter a reason; new corrections store NULL, never placeholder text. REQUIRED by the code (saving fails without it). Applied ONLY to disposable `*_test` databases (after `20261231000000`). In price wording Nos / PCS read as "piece" (`lib/store/stock-unit-label.ts`, display only). Next migration must sort after `20270101000000`.

`20270102000000_purchase_costs_and_estimates` (additive: append-only table `inventory_cost_estimates`; `general_inventory_requests.client_submission_id`; request item `printed_total` / `amount_choice`; wider `estimated_unit_cost`, 6 decimals) backs purchase cost entry (`lib/materials/purchase-cost.ts`, `lib/materials/receipt-amount.ts`, `lib/backend/store/cost-estimates.ts`). An estimate is never stock value, a receipt or a report figure. A new Job Card line takes the confirmed inventory cost, else a positive estimate, else stays blank (`lib/store/known-cost.ts`, `lib/backend/material-prices/known-costs.ts`); the Default Job Card Price is never applied silently; Data Entry cannot change a known cost. This replaces the older "server supplies the default" rule above. A partial receipt completes the request and puts the rest on a new Pending request unless `close_remaining`. Opening stock through any route is Super Admin only (`canAddOpeningStock`). REQUIRED by the code. Applied only to disposable `*_test` databases, NOT to the local dev DB or production (backup first, `migrate deploy`, after `20270101000000`). Next migration must sort after `20270102000000`.

Migration `20261027000000_job_card_deletion_and_time_corrections` (additive: `job_card_deletion_requests`, `work_session_time_corrections`, nullable `original_*` columns on `work_order_work_sessions`) is required by the Job Card deletion-request, Job Card dates and worker time-correction code. Both migrations are applied on the local DB (2026-10-26 13:15); any other database needs them before deploying this code.

Direct Issue / Receive (2026-12-30, no migration): a finished Job Card (Closed, Cancelled, Rejected) takes no stock, receipt or request; use `lockJobCardForStock` and check under the lock. Stock for a material that is not on the Job Card is issued only with Add & Issue, which writes the line in the same transaction (`lib/backend/store/job-card-added-material.ts`), so its charge is in the total. Each Issue / Receive form is saved once by its `submission_id` (`lib/backend/store/saved-once.ts`); that lock is taken first.

Database connection recovery (`lib/db/connection-recovery.ts`): the Prisma client adds `max_idle_connection_lifetime=10` to `DATABASE_URL` unless already set, and retries ONLY reads outside a transaction and `withBackendTransaction` calls whose operation has not started, after a lost connection (e.g. a PostgreSQL restart). Never retry a write whose outcome is uncertain. Uploads are checked against their real contents (`checkFileContent` in `lib/files/validation.ts`, enforced again in `savePrivateFile`); stored paths must resolve inside their bucket folder.

A Supervisor with no recorded work is overseeing, not a worker: use `countedWorkers` (`lib/work-orders/closure-readiness.ts`) for readiness and worker controls. A worker is on a Job Card's team while the assignment is `active` or `finished` — use `ON_TEAM_ASSIGNMENT_STATUSES` (`lib/backend/workers/constants.ts`) for "who is assigned"; only timer state needs `active`. Recipient lookups after a commit go through `resolveRecipientsSafely()` so a notification problem never turns a saved action into an error.

Job Card deletion is a Manager-approved soft delete (`work_orders.deleted_at`); never hard delete. Writes that add work, stock or requests to a Job Card take `lockJobCardActivity()` (`lib/backend/work-orders/repository.ts`) and must refuse deleted cards. An approved worker time correction rewrites the work period row and keeps the first recorded values in `original_*`.

Receiving a Job Card Materials Request (`lib/backend/parts-requests/receive-target.ts`): a line linked to an Inventory item is received into exactly that item in its stock unit, never by name match or a default unit; `quantity_requested` and received quantities are already stock units and are never converted again; an inconsistent link, unit or conversion stops the receipt. Any new receive path must use `resolveReceiveTargets()`.

Return Request for Correction (`lib/backend/parts-requests/correction.ts`): a Materials Request with nothing received, issued or purchased can be sent back by the Manager; "returned" is status Requested plus the `parts_request.returned_for_correction` audit row (no separate status, no migration; never delete those rows). Edit Job Card then corrects the same request and the Manager approves it again. Any new path that receives or issues stock for a Job Card must call `assertJobCardRequestNotReturned` / `assertRequestNotReturned` under the lock (Job Card first, then request row). Units are never converted there.

## Authentication Model

Active tables:

- `public.auth_users`
- `public.auth_sessions`
- `public.profiles`
- `public.roles`
- `public.permissions`
- `public.role_permissions`
- `public.user_permission_overrides`

The application does not use `auth.users` for active authentication.

Early migrations still reference Supabase-style compatibility objects: `auth.users`, `auth.uid()`, `anon`, `authenticated`, `service_role`, `storage.buckets`, and `storage.objects`. These are migration compatibility objects only.

### Session Flow

1. Login finds `public.auth_users` by normalized email.
2. Password is verified with bcrypt.
3. Account and profile active flags are checked.
4. Lockout state is checked.
5. A random token is created.
6. Only its SHA-256 hash is stored in `public.auth_sessions`.
7. Browser receives the `recafco_session` HTTP-only cookie.
8. The current-user context loads profile, department, role, permissions, and overrides.

### Permission Rules

- Super Admin bypasses normal permission checks.
- Deny overrides always win.
- Allow overrides add permissions.
- Super Admin is immune to overrides.
- `profiles.can_view_costs = true` grants cost visibility.
- Authorization must be enforced in both pages/routes and server actions/services.

## Mandatory Invariants

1. Every work-order query applies `getWorkOrderVisibilityFilter(context)`.
2. Notifications use `notifyByEvent()`, never direct inserts.
3. Notification failures never abort the main workflow.
4. Multi-step writes use `withBackendTransaction(actorId, operation)`.
5. Cost fields are gated through `canViewCosts(context)`.
6. File access uses bucket-specific and entity-specific authorization.
7. Super Admin bypass occurs before override evaluation.
8. Deny overrides win.
9. CEO pages are executive-only and non-operational.
10. Server-only modules use `import "server-only"`.
11. Soft-deletable records are not hard deleted.
12. Work-order transitions are backend validated.
13. The frontend never sets arbitrary workflow status.
14. Secrets and password hashes are never exposed.
15. App settings are read from the database.

## Work-Order Lifecycle

Statuses include Draft, Submitted, Pending Approval, Approved, Assigned, In Progress, Waiting for Parts, Waiting for Purchase, Parts Issued, Completed by Technician, Verified by Supervisor, Confirmed by Requester, Closed, Rejected, Cancelled, and Reopened.

Backend transitions must use `lib/workflows/status-rules.ts`.

### Implemented

- Draft creation and update
- Submission
- Manager approval and rejection
- Clarification request and response
- Technician assignment
- Technician start and completion
- Supervisor verification
- Manager closure
- Manager closure return for correction (Closure Review "Return for Correction" → the active status before the request; `returnJobCardClosure`, `status-rules` `closureReturnTarget`)
- Closure requires workers and materials to be present, or explicitly confirmed "No Workers Required" (with reason) / "No Materials Required" (`lib/backend/work-orders/closure-requirements.ts`, rule `checkClosureRequirements` in `lib/work-orders/closure-readiness.ts`); an empty list is never treated as done. Adding workers / materials supersedes the confirmation (`supersedeRequirementConfirmation` in the write paths).
- Store issue
- Shortage handling
- Purchase request creation
- Finance approval
- CEO approval
- Purchase receipt and inventory update

### Partial or Incomplete

- Dedicated requester-confirmation action
- General reopen action
- Dedicated cancel action
- Formal purchase-order creation
- Production Manager approval UI/action
- Factory Manager approval UI/action
- Purchase Manager approval UI/action
- Construction Project Request application flow

Do not describe schema-only or workflow-definition-only features as implemented.

## Workflow Engine

Two mechanisms coexist:

1. Status-string transition system: primary operational mechanism.
2. Workflow engine tables: definitions, steps, instances, step instances, and clarification tracking.

Do not replace either system without an explicit architecture decision.

## Inventory Corrections

`lib/backend/store/inventory-corrections.ts` (rules `lib/store/inventory-correction-rules.ts`) is the only way to undo a receipt, change the unit of existing stock, correct opening stock or combine materials. Super Admin only, role re-read in the transaction. Never fix stock with a fake issue, a negative receipt or an untraced delete. An undone receipt keeps its row (`deleted_at`). Originals are in `audit_logs` (`offline_inventory.corrected`, id = submission id). A closed Job Card's material cost must not change. No migration.

## Inventory Check

- Route: `/store/inventory-check`
- Required parts: `work_order_required_parts`
- Store Keeper can classify availability.
- Confirmation does not deduct stock.
- Assignment can be blocked while items are unchecked.
- Gate applies only when `inventory_check_enabled = true`.
- Shortage-to-purchase is not fully automatic.

Do not enable the feature until a controlled end-to-end verification is completed.

## Purchase Workflow

Implemented: purchase requests, finance approval, CEO approval, configured threshold, receipt, inventory increase, and inventory movement creation.

Not fully implemented: formal purchase-order service/UI, Production Manager approval, Factory Manager approval, Purchase Manager approval, fully automatic shortage progression.

## Notifications

- Use `notifyByEvent()` only.
- In-app delivery only.
- SSE database poll: 15 seconds.
- SSE heartbeat: 25 seconds.
- External email, SMS, WhatsApp, and push are inactive.
- `realtime_events` has no active consumer.
- `system_map.viewed` is audit-only.
- Notification errors are isolated and logged.

## File Storage

Current provider: local filesystem.

Path:

```text
uploads/{bucket}/{entity-id}/{timestamp}-{safe-filename}
```

Buckets:

- `work-order-files`
- `asset-files`
- `purchase-files`

`createSignedFileUrl()` returns a protected proxy route, not a cryptographic expiring URL. `signed_url_expiry_seconds` is not enforced.

Local storage is not suitable for Vercel serverless or multi-instance deployment. MinIO/S3 remains a future decision.

## UI Rules

- Primary: `#ed1c24`
- Background: `#f5f6f8`
- Foreground: `#111827`
- Charcoal: `#2b2b2b`
- Border: `#e5e7eb`
- Tailwind CSS v4
- No shadcn/ui
- Lucide icons
- Minimum mobile target: 44px
- Mobile breakpoint: 640px
- Respect reduced motion
- CEO UI remains executive-only

## Development Workflow

Before coding:

1. Read context files.
2. Inspect current implementation.
3. Confirm current DB and feature flags.
4. Define one small unit.
5. Define verification.

After coding:

1. Run targeted checks.
2. Run `npm run db:check`, `npm run lint`, `npm run typecheck`, and `npm run build`.
3. Update `context/progress-tracker.md`.
4. Update other context files when needed.
5. Commit only intended files using Conventional Commits.

## Current Phase

Advanced codebase recovery and controlled multi-role workflow verification.

Immediate priorities:

1. Recreate missing role users.
2. Add repeatable idempotent seed tooling.
3. Run a controlled lifecycle from creation through closure.
4. Verify notifications, reports, and permissions.
5. Resolve incomplete workflow actions.
6. Decide whether workflow-only roles remain in scope.
7. Add automated tests before major refactoring.
