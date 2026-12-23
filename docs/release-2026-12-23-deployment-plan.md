# MMS release 2026-12-23 — deployment plan (not executed)

Prepared locally. Nothing has been committed, pushed or deployed for this release, and the production VM has not been accessed. This plan extends [full-release-preparation.md](full-release-preparation.md) (13 December), which remains the detailed runbook for host checks, staging, ClamAV and uploads. Where the two differ, this file wins for migrations and scope.

## 1. Release content

Base: `60995d3` (branch `integration/opening-stock-import-20261125`, 13 commits after the last recorded production release `e9882b9`). The release is that base plus the uncommitted work of two local development sessions:

- **Work-time session (other session):** Manager Add / Edit Hours, Data Entry manual hours without remarks, Manager "Needs Review" / Mark Reviewed (migration `20261222010000`), Supervisor time tracking, Worker Profiles layout, Job Card tabs, labor totals audit, "h min" durations, Supervisor → Technician → Helper ordering.
- **Estimate / cost session (this session):** Job Card wording, derived Total Estimated Worker Hours, worker-time labor and inventory material in Cost Reports / exports / Finance / Job Cards list / High Cost / asset history, Worker Workload applied rate, optional issue unit price stored on the issue (migration `20261223000000`), print-popup fix, cost-field leak fixes.

### Commit plan (to run after the other session's user has reviewed its round)

The two sessions edited several of the same files (print page, Closure Review action, cost summary, Job Card detail, Daily Activity, work-time tracking, schema, tracker), so the work cannot be split exactly by session without hunk editing. Proposed commits, in order; only the tip is the release SHA:

1. `feat(work-time): manager hours review, supervisor time and labor totals` — files changed only by the work-time session, plus migration `20261222010000`.
2. `feat(job-cards): derived estimated hours and Job Card total cost in reports` — files changed only by this session for estimates and reports.
3. `feat(inventory): optional unit price stored on stock issues` — issue-price files, migration `20261223000000`.
4. `feat(mms): shared Job Card, closure, print and schema updates` — the files both sessions edited (listed in section 6).
5. `docs(release): 2026-12-23 deployment plan, CLAUDE.md and progress tracker`.

Before committing: `git status` must show nothing else; no `.env*`, `uploads/`, `.next/`, `playwright/`, `next-env.d.ts` changes or scratch files. After committing: `git rev-parse HEAD` is the release SHA; record it with the build ID.

## 2. Migrations

Production is recorded at release `e9882b9`, which applied up to `20261127000000_opening_stock_register_different`. **Confirm with a read-only `prisma migrate status` on the server before the window;** if production differs, stop and re-plan. Expected pending, applied in this order by one `prisma migrate deploy` while MMS writes are frozen:

| # | Migration | Effect (all additive) | Gate |
|---|---|---|---|
| 1 | `20261128000000_job_card_manual_requirements` | `work_order_required_parts.entry_type` default 'inventory' + checks | — |
| 2 | `20261207000000_profiles_employee_number_unique` | unique Employee ID index | `scripts/sql/employee-id-login-preflight.sql` queries 1–3 empty |
| 3 | `20261213000000_attachment_client_upload_id` | nullable upload IDs + unique indexes | — |
| 4 | `20261213010000_independent_uploads` | attachment receipts table, submission IDs | ClamAV gate in the 13 Dec runbook |
| 5 | `20261221000000_service_contract_warranty_attachments` | `record_type`, `client_submission_id`, attachments table | — |
| 6 | `20261221010000_service_contracts_manage_permission` | permission `service_contracts.manage` for 5 roles | — |
| 7 | `20261222000000_manager_work_hours_adjustment` | `duration_source`, correction kind `manager_adjustment` | — |
| 8 | `20261222010000_worker_hours_manager_review` | `review_required`, `manager_reviewed_at/by` | — |
| 9 | `20261223000000_issue_unit_cost_source` | `offline_inventory_movements.unit_cost_source` | — |

Use only `prisma migrate deploy` (never `migrate dev` / `db push` — `schema.prisma` does not mirror every production constraint). The new code requires all nine; the previous build runs unchanged on the migrated schema. Read-only checks to run on production before the window: `scripts/sql/employee-id-login-preflight.sql`, `scripts/sql/job-card-estimate-drift-report.sql` (estimate differences, double-counted workers, mis-stored labor amounts, 0-rate workers).

## 3. Backup (before migrations, MMS frozen)

Follow section "Freeze, fresh backup and cutover" of the 13 Dec runbook:

1. Freeze MMS writes; stop **only** MMS: `pm2 stop recafco-mms`.
2. `pg_dump -Fc` of `recafco_maintenance` into a new access-controlled folder; verify with `pg_restore -l` (table count) and copy off-host.
3. Copy the physical uploads root (resolve junctions first) with `robocopy ... /E /COPY:DATS /DCOPY:DAT /XJ`; compare file count, sizes and SHA-256 against the source.
4. Keep the previous build directory intact for rollback.

## 4. Build and MMS-only cutover

- Build from the release SHA in a sibling staging directory (`npm ci`, `npx prisma generate`, `npm run build`) with the production Node/npm versions and production env files placed securely (13 Dec runbook, "Build and stage").
- Apply migrations (section 2), then swap the build into `C:\RECAFCO_MMS\app\recafco-mms` and `pm2 restart recafco-mms`.
- **PM2 rules:** touch only `recafco-mms`. Never `pm2 restart all`, `pm2 reload all`, `pm2 kill`, `pm2 delete`, `pm2 resurrect`, `pm2 save` from a different list, or any `taskkill /IM node.exe`. The other 9 PM2 entries — including the intentionally **stopped** Factory Performance Dashboard, `recafco-3d-web`, AuditFlow, FMP and HRMS — must show the same status before and after (`pm2 jlist` snapshot of names + status only, no environment dump).
- Health: `Invoke-RestMethod http://127.0.0.1:3100/api/health` and `http://192.168.1.17:81/api/health`; then smoke: sign-in (Email and Employee ID), Dashboard, Daily Activity, one Job Card detail + A4 print, Closure Review, Cost Reports + Excel, Inventory Control issue form (Unit Price field visible for a cost user only), Worker Profiles, Service Contracts.
- Reopen writes only after smoke checks; watch PM2 restarts, errors and other applications' latency.

## 5. Rollback

All nine migrations are additive and the previous build ignores the new columns, so **rollback is code-only — keep the migrated schema**:

1. Freeze writes, `pm2 stop recafco-mms`, take a rollback-time `pg_dump` (keeps any data written since cutover).
2. Swap back the retained previous build; `pm2 restart recafco-mms`; same health checks.
3. Do not drop columns. Only if a migration itself must be removed, use the rollback SQL documented at the top of each migration file (and `scripts/sql/rollback-20261213000000_attachment_client_upload_id.sql`), after the previous build is running.
4. Full database restore from the pre-migration dump only as a last resort — it loses everything written after cutover.

## 6. Files both sessions edited (commit 4)

`app/(dashboard)/maintenance/work-orders/[id]/print/page.tsx`, `app/(dashboard)/maintenance/work-orders/[id]/page.tsx`, `app/(dashboard)/maintenance/daily-activity/page.tsx`, `app/actions/closure-requests.ts`, `components/dashboard/closure-review-modal.tsx`, `components/work-orders/work-time-tracking.tsx`, `components/work-orders/worker-session-row.tsx`, `components/workers/worker-activity-detail-modal.tsx`, `lib/reports/print-reports.ts`, `lib/work-orders/job-card-cost-summary.ts`, `prisma/schema.prisma`, `context/progress-tracker.md`, `CLAUDE.md`.

## 7. Gates before GO

- [ ] Other session's user has reviewed its round; its final test run is green.
- [ ] Commits created per section 1; release SHA recorded; clean-tree build of that SHA passes.
- [ ] Production `migrate status` matches section 2; Employee ID preflight empty.
- [ ] ClamAV / upload scanner gate from the 13 Dec runbook decided (or uploads cap accepted).
- [ ] Supervisors' hourly rates confirmed in production (a 0.000 rate makes their labor cost 0).
- [ ] Backup verified off-host; previous build retained.
- [ ] Maintenance window agreed; only `recafco-mms` is stopped.
