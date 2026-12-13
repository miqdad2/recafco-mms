# Full MMS release preparation

December 13, 2026, Kuwait. These commands are for a future approved maintenance window.

## Release selection

Use the full application from the reviewed candidate commit. Include the new login layout, anniversary and security components, and the existing tracked factory photo and RECAFCO logo. Carry forward Employee ID authentication, user administration, optional password changes, Opening Stock import and held row verification, manual Job Card materials and outside services, and the existing monitoring, permissions and business workflows.

Include the shared file selector, independent upload API and queue, per file progress, cancellation and retry, private storage, and protected downloads. Review all nine workflows together. They cover Job Card creation, existing Job Cards, Materials Request creation, existing Materials Requests, closure evidence, technician evidence, material receipts, asset documents and purchase documents. Review the store and Job Card action changes with their corresponding components and repositories.

The local branch is `integration/opening-stock-import-20261125`. The complete candidate is committed on top of `851e33e9e445ff3fe1ef43f60d3fe44a805a2575` as `ea24f0d` (login redesign), `b7d5e80` (upload infrastructure and migration `20261213010000_independent_uploads`), `26b998b` (attachment UI), `b96975c` (upload verifier and browser specs) and the documentation commit that adds this file. The proposed release SHA is that documentation commit, the branch tip. Confirm it with `git rev-parse HEAD`. It is not pushed. Use the commands below during source review to generate a manifest. Record the deployed full SHA and corresponding build ID from production deployment records or the server during the future window. The locally recorded `origin/main` is only an audit reference.

```powershell
git rev-parse HEAD
git log --reverse --oneline origin/main..HEAD
git diff --name-status origin/main HEAD
git -c core.safecrlf=false diff --name-status
git diff --cached --name-status
git ls-files --others --exclude-standard
git status --short --ignored
# Once the production SHA is independently confirmed and present locally
git log --oneline "${DeployedSha}..HEAD"
git diff --name-status $DeployedSha HEAD
```

Keep QA scripts, docs and tests available in the source repository for review. Transfer an application allowlist. Exclude the tracked `backups/pre_cleanup_backup_20260727_130202.dump`, all environment files, uploads, browser caches and reports, `.next`, `node_modules`, local agent settings, test data and `tsconfig.tsbuildinfo`. Treat the development change in `next-env.d.ts` as generated. Clean builds regenerate it. Preserve the committed lockfile. There is no package manifest or lockfile delta against the locally recorded `origin/main`.

## Production target and configuration

MMS runs from `C:\RECAFCO_MMS\app\recafco-mms` as PM2 process `recafco-mms`. Public to the internal network at `http://192.168.1.17:81`, upstream at port `3100`, database `recafco_maintenance`. Confirm the active PM2 owner and daemon, exactly one MMS process, its executable, script path, arguments, working directory, interpreter version and environment precedence. Verify Caddy's active site, request body and timeouts, and backup schedule using the read only checks in [Unit 6A](upload-unit-6a.md). Use the diagnostics and backup portions of that report. The full release scope here supersedes its attachment specific scope.

- Retain the production `DATABASE_URL` and application account. Check all production dotenv files and PM2 overrides in a restricted session without emitting their contents. Do not set `MMS_UPLOAD_TEST_DIR`.
- Confirm `NEXT_PUBLIC_APP_URL` before building. Preserve `MMS_PUBLIC_BASE_URL`, `FMP_INTEGRATION_KEY` and `FMP_INTEGRATION_INCLUDE_COSTS` where configured. Validate the production cookie setting against the actual employee origin. On the provided HTTP origin, a secure-only cookie can prevent login. The redesign omits the SSL claim on HTTP.
- The private attachment code resolves storage from `process.cwd()\uploads`. Verify the physical directory or existing junction target, service identity, ACL, disk headroom and backup copy. Preserve the production `UPLOADS_DIR` value for existing consumers. It does not relocate the new private attachment root.
- Keep the existing administrator upload limit during rollout. Set `MMS_CLAMD_PORT` to the tested loopback listener port and `MMS_VERIFIED_SCAN_MB` to the tested scan ceiling only after validation. Do not copy development settings. Use one MMS instance so process local admission limits apply across MMS traffic.
- The attachment POST streams one file and bypasses Next.js proxy buffering. Caddy must also admit the exact file length at the MMS route, with sufficient time for transfer and the 90 second application scan deadline. Verify the effective route. Avoid shared Caddy changes. Any required MMS route change needs a separate coordinated config review. [Caddy request body](https://caddyserver.com/docs/caddyfile/directives/request_body) and [proxy transport](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy).

## Antivirus behavior and qualification

Windows Defender does not implement the ClamAV interface MMS uses. MMS opens IPv4 loopback TCP, sends a ClamAV `zINSTREAM` request and accepts the exact `stream: OK` response. The process can boot and health checks, login, protected downloads and ordinary nonupload operations have no scanner dependency. An upload is a separate operation from creating its parent.

| Scanner state | Upload behavior |
|---|---|
| Both scanner variables absent or empty | The effective cap is the lower of the admin setting and 25 MiB. Valid uploads within that cap pass ordinary validation and save without application antivirus scanning. Oversize files receive 413 from the backend. This fallback does not meet the release requirement for real scanning. |
| Partial or invalid scanner configuration | Effective cap becomes zero. New uploads are refused. |
| Configured but unavailable, timeout, or an unexpected response | Eligible uploads fail with 503. The staged file is cleaned up and there is no confirmed attachment or receipt. |
| Configured, clean verdict | Upload can be committed after file validation and scanning, within the effective admin, scanner and application limits. |
| Configured, detection | The backend returns 422 and does not confirm the attachment. |

For Windows qualification, take a security approved supported ClamAV release and current signature database. Follow the vendor's Windows service and configuration documentation. Bind only to `127.0.0.1`, choose a free port, restrict configuration and signature directory ACLs, and configure signature updates and logs. Keep Defender enabled. Set and test `StreamMaxLength`, `MaxFileSize`, total expanded archive limits, scanner time and concurrency for the supported files. Enable `AlertExceedsMax` and verify that engine limits do not return a clean result for a test file that exceeds scan coverage. Avoid copying test-only signature rules to production. [Windows service setup](https://docs.clamav.net/manual/Usage/Services.html), [ClamAV configuration](https://docs.clamav.net/manual/Usage/Configuration.html) and [INSTREAM protocol](https://docs.clamav.net/manual/Usage/ClamdProtocol.html).

Verify PING and VERSION and record the engine version and signature date. Use a disposable Windows staging environment to test clean 80 and 100 MiB PDFs, representative large Office files and archives, a safe detection fixture, exact 100 MiB acceptance, rejection at 100 MiB plus one byte, and scanner loss and recovery. Verify matching download digests and inspect for orphan files or receipts. Test the same Caddy route and Windows service identity planned for production, including two concurrent large transfers, signature reload, and the impact on the other VM workloads. Record CPU, RAM, paging, disk and scan latency. Set the verified ceiling only after those checks have passed. A port check or a scanner simulator alone cannot qualify the production service.

## Database order and compatibility

Compare successful production Prisma history and checksums against the reviewed migration tree. If production is older, account for all missing migrations. For example, a baseline at `31eabc4` also needs `20261125000000_opening_stock_import_batches`, `20261126000000_opening_stock_verification`, `20261127000000_opening_stock_register_different`, and `20261128000000_job_card_manual_requirements`. Rehearse against a representative copy of the actual baseline if any of these are pending.

| Order | Migration directory, each containing migration.sql | Effect |
|---|---|---|
| 1 | `20261207000000_profiles_employee_number_unique` | Partial unique expression index on normalized, nonempty Employee IDs for nondeleted profiles. Existing duplicates stop deployment. Resolve through an approved data correction. |
| 2 | `20261213000000_attachment_client_upload_id` | Nullable UUID columns and unique indexes on work order and parts request attachments. Historical rows retain NULL. |
| 3 | `20261213010000_independent_uploads` | Nullable unique Materials Request submission ID and asset document upload ID. Creates the attachment receipt table, actor foreign key and batch index in a transaction. |

Old queries can continue after the three additive migrations. The Employee ID index can reject writes that previously introduced duplicate IDs. Candidate writes and Prisma queries depending on the new fields require the migrations first. Index and table creation can block traffic. Apply while MMS writes are frozen. Use `prisma migrate deploy` with the approved history and target. Keep the additive schema on application rollback.

## Build and stage

After approval, identify the new full SHA. The eventual release must be a reviewed commit containing the working tree implementation, with no unresolved changes in its release manifest. Package it on a trusted machine. Transfer the ZIP and its independently recorded SHA-256 with the release manifest.

```powershell
$ReleaseSha = '<approved full candidate SHA>'
git show --no-patch --format='%H %s' $ReleaseSha
git archive --format=zip --output="recafco-mms-$ReleaseSha.zip" $ReleaseSha app components hooks lib prisma public types proxy.ts next.config.ts package.json package-lock.json postcss.config.mjs tsconfig.json scripts/sql/employee-id-login-preflight.sql
if ($LASTEXITCODE -ne 0) { throw 'Git archive failed' }
Get-FileHash -Algorithm SHA256 -LiteralPath "recafco-mms-$ReleaseSha.zip"
```

Build in a sibling staging directory on the same verified volume. Use the existing production Node and npm versions only after checking compatibility against the candidate and lockfile. Place the original production environment files in the stage securely for the build, using the same ACL and an independent hash check. The example assumes the production setup has only `.env`. Account for further dotenv inputs and PM2 overrides before using it. The stage must be empty and outside all watch paths before extraction.

```powershell
$ErrorActionPreference = 'Stop'
$App = 'C:\RECAFCO_MMS\app\recafco-mms'
$Parent = Split-Path -Parent $App
$Stage = Join-Path $Parent "mms-stage-$ReleaseSha"
$Old = Join-Path $Parent "mms-previous-$ReleaseSha"
$Zip = '<approved transferred ZIP>'
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Zip).Hash -ne '<recorded hash>') { throw 'Archive hash mismatch' }
if ((Test-Path -LiteralPath $Stage) -or (Test-Path -LiteralPath $Old)) { throw 'Stage or rollback path already exists' }
New-Item -ItemType Directory -Path $Stage
# Apply the approved staging ACL before copying any secret-bearing files.
Expand-Archive -LiteralPath $Zip -DestinationPath $Stage
Copy-Item -LiteralPath (Join-Path $App '.env') -Destination (Join-Path $Stage '.env')
if ((Get-FileHash -LiteralPath (Join-Path $App '.env')).Hash -ne (Get-FileHash -LiteralPath (Join-Path $Stage '.env')).Hash) { throw 'Environment hash mismatch' }
Set-Location -LiteralPath $Stage
npm ci --include=dev
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed' }
& .\node_modules\.bin\prisma.cmd generate
if ($LASTEXITCODE -ne 0) { throw 'Prisma generate failed' }
npm run build
if ($LASTEXITCODE -ne 0) { throw 'Production build failed' }
Get-Content -LiteralPath '.next\BUILD_ID'
```

Use approved build tooling and network access. Test the committed artifact with isolated database and storage first. Verify its route inventory and application configuration. Avoid saving an unfiltered PM2 dump to a shared location.

## Freeze, fresh backup and cutover

The operator reported a verified December 13 backup containing one database dump and 180 attachments, with 181 matching SHA-256 hashes. Take a fresh synchronized backup. Freeze MMS writes at the approved maintenance boundary, drain in flight transfers and background writers, and stop only the verified MMS process. Keep the MMS write freeze during backup, migrations and initial verification. A maintenance boundary must also cover API integrations or jobs that write directly. If any writer cannot be accounted for, stop the cutover.

Use a protected PostgreSQL service entry and password mechanism under the DBA identity. Precheck the service points at the right database and cluster. Back up into a new access-controlled directory with off-host verified transfer. Resolve the physical uploads path and confirm whether it is a junction before copying. The example copies ordinary directories and excludes junction traversal. Compare an inventory of actual readable file paths, digests, sizes and ACLs after copying. Preserve existing retained files and identify stranded staging separately.

```powershell
Set-Location -LiteralPath $Parent
pm2 stop recafco-mms
if ($LASTEXITCODE -ne 0) { throw 'MMS stop failed' }

$Backup = '<new secured backup directory>'
$UploadsPhysical = '<verified physical uploads root>'
$PgDump = '<verified full path to pg_dump.exe>'
$PgRestore = '<verified full path to pg_restore.exe>'
$Psql = '<verified full path to psql.exe>'
New-Item -ItemType Directory -Path $Backup
& $Psql -X 'service=mms_production_backup' -v ON_ERROR_STOP=1 -c "SELECT current_database(), inet_server_addr(), inet_server_port();"
# Compare to the approved host and database before continuing.
$DumpPath = Join-Path $Backup 'recafco_maintenance.dump'
& $PgDump --format=custom "--file=$DumpPath" --dbname='service=mms_production_backup'
if ($LASTEXITCODE -ne 0) { throw 'Database dump failed' }
& $PgRestore --list (Join-Path $Backup 'recafco_maintenance.dump') | Set-Content -LiteralPath (Join-Path $Backup 'restore-list.txt')
if ($LASTEXITCODE -ne 0) { throw 'Dump archive unreadable' }
robocopy.exe $UploadsPhysical (Join-Path $Backup 'uploads') /E /COPY:DATS /DCOPY:DAT /XJ /R:2 /W:2
if ($LASTEXITCODE -ge 8) { throw 'Upload copy failed' }
Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Backup 'recafco_maintenance.dump')
```

After resolving reparse points and verifying each tree, compare attachment hashes and transfer the secured backup to the approved off-host destination. This compares each relative path, length and SHA-256, including the database dump in the off-host comparison.

```powershell
function Get-MmsBackupInventory([string]$Root) {
  $Base = (Resolve-Path -LiteralPath $Root).Path.TrimEnd('\')
  Get-ChildItem -LiteralPath $Base -File -Recurse -Force -ErrorAction Stop |
    ForEach-Object {
      [pscustomobject]@{
        Path = $_.FullName.Substring($Base.Length + 1)
        Bytes = $_.Length
        SHA256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
      }
    } | Sort-Object Path
}
$BackupUploads = Join-Path $Backup 'uploads'
$Differences = Compare-Object @(Get-MmsBackupInventory $UploadsPhysical) @(Get-MmsBackupInventory $BackupUploads) -Property Path,Bytes,SHA256
if ($Differences) { throw 'Attachment backup inventory mismatch' }
$OffHostBackup = '<new verified access-controlled off-host destination>'
robocopy.exe $Backup $OffHostBackup /E /COPY:DATS /DCOPY:DAT /XJ /R:2 /W:2
if ($LASTEXITCODE -ge 8) { throw 'Off-host transfer failed' }
$Differences = Compare-Object @(Get-MmsBackupInventory $Backup) @(Get-MmsBackupInventory $OffHostBackup) -Property Path,Bytes,SHA256
if ($Differences) { throw 'Off-host backup inventory mismatch' }
```

Preserve the previous build, approved environment files, deployment instructions, MMS launch configuration and relevant Caddy site configuration in the recovery record. Restrict access. Record the pre-cutover upload policy and schema history. Verify attachment hashes by relative path, counts and ACLs, including the off-host copy. Verify the fresh dump by restoring into a separate isolated database. For larger volumes, stage an initial copy or storage snapshot before the freeze and validate the final frozen recovery point. Reserve extra capacity for DB WAL, backup staging, file growth and restore verification.

```powershell
# DBA first provisions an empty, isolated rehearsal database and confirms the target.
& $Psql -X 'service=mms_restore_rehearsal' -v ON_ERROR_STOP=1 -c "SELECT current_database(), inet_server_addr(), inet_server_port();"
# Confirm the host and database are the isolated rehearsal target before running this.
& $PgRestore --exit-on-error --dbname='service=mms_restore_rehearsal' $DumpPath
if ($LASTEXITCODE -ne 0) { throw 'Restore rehearsal failed' }
```

```powershell
Set-Location -LiteralPath $Stage
# Before deploy, use the verified production connection and review the output.
& .\node_modules\.bin\prisma.cmd migrate status
& $Psql -X 'service=mms_production_backup' -v ON_ERROR_STOP=1 -c 'SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY started_at;'
# If the Employee ID migration is pending, run the reviewed read-only preflight in a restricted console.
& $Psql -X 'service=mms_production_backup' -v ON_ERROR_STOP=1 -f '.\scripts\sql\employee-id-login-preflight.sql'
if ($LASTEXITCODE -ne 0) { throw 'Employee ID preflight failed' }
# Stop on duplicates, failed migration records, unexpected pending SQL or checksum drift.
& .\node_modules\.bin\prisma.cmd migrate deploy
if ($LASTEXITCODE -ne 0) { throw 'Migration failed. Keep MMS frozen.' }
& .\node_modules\.bin\prisma.cmd migrate status
if ($LASTEXITCODE -ne 0) { throw 'Unexpected schema after deploy' }
Set-Location -LiteralPath $Parent
# Verify resolved absolute paths, no unexpected reparse points, destinations absent,
# and same-volume NTFS moves. Assumes PM2 points at the unchanged canonical path.
Move-Item -LiteralPath $App -Destination $Old
Move-Item -LiteralPath $Stage -Destination $App
Move-Item -LiteralPath (Join-Path $Old 'uploads') -Destination (Join-Path $App 'uploads')
pm2 restart recafco-mms
if ($LASTEXITCODE -ne 0) { throw 'MMS restart failed' }
Invoke-RestMethod 'http://127.0.0.1:3100/api/health'
Invoke-RestMethod 'http://192.168.1.17:81/api/health'
```

If a move fails, keep MMS stopped and resolve the actual path state before the next move. A junction deployment needs its rehearsed junction procedure. Before reopening writes, confirm build ID, PM2 status, RBAC on admin and regular users, existing attachment downloads, Job Card numbers, approvals, inventory checks and reports. With designated test records and authorization, exercise a small upload/download, retry and access denial. Reopen MMS writes after smoke checks and monitor 413, 422, 429, 503 and 507 responses, disk, scanner timings, restarts and other applications' latency. Test larger sizes during an approved window before raising the admin limit.

## Rollback

Freeze and drain MMS writes again. Preserve a fresh rollback time database and file recovery point with all activity since cutover and revoke pending retries where appropriate through supported operations. Restore the previous admin setting through its normal workflow. Keep the migrated schema, current attachments and receipts. Use the retained previous build. After asserting that production paths resolve under the expected parent, destinations are absent, and MMS alone is stopped, reverse the switch.

```powershell
Set-Location -LiteralPath $Parent
$Failed = Join-Path $Parent "mms-rolled-back-$ReleaseSha"
if (Test-Path -LiteralPath $Failed) { throw 'Rollback destination already exists' }
pm2 stop recafco-mms
if ($LASTEXITCODE -ne 0) { throw 'Could not stop MMS for rollback' }
Move-Item -LiteralPath $App -Destination $Failed
Move-Item -LiteralPath $Old -Destination $App
Move-Item -LiteralPath (Join-Path $Failed 'uploads') -Destination (Join-Path $App 'uploads')
pm2 restart recafco-mms
if ($LASTEXITCODE -ne 0) { throw 'MMS rollback restart failed' }
Invoke-RestMethod 'http://127.0.0.1:3100/api/health'
Invoke-RestMethod 'http://192.168.1.17:81/api/health'
```

Verify old and newly created attachment links and file digests, inventory, approvals, login and Job Card numbering. Test the retained build's ability to serve files created during the candidate rollout before approving release. Missing files can be restored selectively to their original authorized paths after comparing the database linkage and hash. Keep every version pending reconciliation. A whole database restore is a separate recovery decision for corruption or unrecoverable migration damage. Restore side by side, reconcile or replay changes since backup using the rollback time recovery point or PITR, and plan the coordinated database and file switch with the DBA.

## Local verification

The working tree passed the standard Next.js 16.2.7 Turbopack build on Node 24.17.0, generating 78 of 78 pages. The unit suite passed 366 of 366. TypeScript, ESLint and Prisma schema validation passed.

The initial integration run had 136 passing, 3 failing and 2 skipped. All three failures were in Material Master fixtures. The restored copy needed an existing Filter 5 receipt and a separate material with matched receipt and issue history and zero balance. With those fixtures, the unchanged integration suite passed 139, with 2 skipped and 0 failures. The skipped tests require the external LIST workbook and the final Opening Stock workbook. Two other opt-in suites for the final 275-row reconciliation and 13 held-row cases were disabled at suite level.

The build served the redesigned login in desktop and iPhone-sized Chromium viewports. Desktop email and mobile Employee ID sign-in both reached the dashboard. Verified the invalid credentials message, password visibility switch, HTTP-only cookie and corresponding hashed session, route access based on role, logout revocation and return to login when revisiting a protected route. The first browser script expected a bare login URL after revisiting a protected route. Its corrected assertion allowed the application to retain the intended destination in the query. The logo loaded at both sizes. Desktop showed the factory photo and the 50-year anniversary. Mobile showed the form without horizontal scrolling. Anniversary unit tests cover turnover at midnight in Kuwait.

All nine attachment workflow checks and the simulated scanner and recovery scenarios passed through the 500 MiB batch check. A tail assertion of the combined runner got 400 when it expected 429 on its 61st request. A fresh isolated test kept the entire burst inside one second and observed 429 on request 61. The upload browser reruns passed all four cases, including 101 MiB refusal and 100 MiB retry and progress. The browser run without the large fixture skipped that case, which passed in its separate run. Five Chromium tests for Data Entry restrictions and desktop and mobile manual materials also passed.

Both December 13 upload migrations applied in order on two disposable restores. The restored baseline already had the Employee ID index. Four existing Job Cards were retained on each restore. The attachment harness tested historical NULLs and protected download compatibility using fixtures.

With both scanner variables empty, a production build started and returned HTTP 200 for health and the dashboard. It accepted a 10 MiB PDF and returned an identical digest on a protected download. The direct API returned 413 for 100 MiB with the 25 MiB safety cap. In the simulated-scanner run, an unavailable listener returned 503 with no attachment link or partial file.

Re-verified later on December 13 against the unchanged working tree: TypeScript, Prisma validate, lint, 366 of 366 unit tests and the production build (78 of 78 pages) passed. A third fresh restore applied both upload migrations in order and kept its four Job Cards. With the same two Material Master fixtures, the integration suite passed 139, with 2 skipped and 0 failures. The inventory import suites change their data, so each run needs a fresh restore. A rerun on a reused copy fails on leftover Item Codes and archived materials, not on the code.

## Release approval checklist

- [ ] Record the deployed revision and review its complete diff from the eventual committed candidate.
- [ ] Confirm required migrations, check Employee ID ambiguity and rehearse the actual baseline and old-build rollback with files created under the new build.
- [ ] Qualify the approved ClamAV configuration with the planned Windows identity, current definitions, capacity limits and actual MMS Caddy route.
- [ ] Verify the approved current backup, its off-host copy and the recovery rehearsal.
- [ ] Confirm the MMS-only freeze and restart, preserved storage, build ID, health, and business smoke checks.

The shared initial and reset password remains usable until an employee changes it because the current business policy makes password changes optional. The stated production URL is HTTP. Confirm how credentials and active sessions are protected on the actual employee network before release.


## Audited file inventory

These paths were present at the start of preparation. This report is a new documentation file. The index had no staged changes.

### Committed delta against the locally recorded origin/main

```text
M	CLAUDE.md
M	app/(auth)/change-password/page.tsx
M	app/(auth)/login/page.tsx
M	app/(dashboard)/admin/settings/page.tsx
M	app/(dashboard)/admin/users/[id]/page.tsx
M	app/(dashboard)/admin/users/page.tsx
M	app/actions/admin.ts
M	app/actions/asset-import.ts
M	app/actions/auth.ts
M	app/actions/files.ts
M	app/actions/maintenance.ts
M	app/actions/offline-inventory.ts
M	app/actions/phase4.ts
M	app/actions/workflow.ts
A	app/api/auth/session-ended/route.ts
M	app/api/job-cards/route.ts
M	app/api/job-cards/submissions/[submissionId]/route.ts
M	components/admin/create-user-drawer.tsx
A	components/admin/edit-profile-card.tsx
A	components/admin/reset-password-card.tsx
M	components/admin/users-directory.tsx
M	components/purchase/purchase-workflow-panel.tsx
M	components/work-orders/work-order-form.tsx
M	context/architecture.md
M	context/progress-tracker.md
M	lib/action-messages.ts
M	lib/auth/context.ts
A	lib/auth/default-password.ts
A	lib/auth/login-identifier.ts
A	lib/auth/login-lookup.ts
A	lib/auth/password-policy.ts
M	lib/backend/purchase-requests/service.ts
M	lib/backend/purchase-requests/validators.ts
M	lib/backend/store/material-master.ts
M	lib/backend/store/opening-stock-import.ts
M	lib/backend/work-orders/job-card-creation.ts
M	lib/backend/work-orders/service.ts
M	lib/backend/work-orders/validators.ts
M	lib/files/attachment-constants.ts
M	lib/files/attachment-form.ts
M	lib/files/local-storage.ts
M	lib/files/settings.ts
A	lib/files/upload-policy.ts
M	lib/files/validation.ts
M	lib/security/rate-limit.ts
A	lib/users/credential-state.ts
M	lib/work-orders/job-card-form.ts
A	prisma/migrations/20261207000000_profiles_employee_number_unique/migration.sql
A	prisma/migrations/20261213000000_attachment_client_upload_id/migration.sql
A	scripts/sql/employee-id-login-preflight.sql
A	scripts/sql/rollback-20261213000000_attachment_client_upload_id.sql
A	tests/integration/login-identifier.integration.test.ts
A	tests/integration/optional-password-change.integration.test.ts
A	tests/unit/login-identifier.test.ts
A	tests/unit/password-policy.test.ts
A	tests/unit/upload-policy.test.ts
```

### Tracked working tree delta against HEAD

```text
M	app/(auth)/layout.tsx
M	app/(auth)/login/page.tsx
M	app/(dashboard)/admin/settings/page.tsx
M	app/(dashboard)/assets/[id]/page.tsx
M	app/(dashboard)/maintenance/work-orders/[id]/page.tsx
M	app/(dashboard)/purchase/requests/[id]/page.tsx
M	app/(dashboard)/store/parts-requests/[id]/page.tsx
M	app/(dashboard)/technician/jobs/[id]/page.tsx
M	app/actions/files.ts
M	app/actions/offline-inventory.ts
M	app/actions/phase4.ts
M	app/api/files/[bucket]/[...path]/route.ts
M	components/auth/login-submit-button.tsx
M	components/auth/password-input.tsx
M	components/files/attachment-upload-fields.tsx
M	components/files/private-file-panel.tsx
M	components/layout/app-layout.tsx
M	components/store/parts-request-wizard.tsx
M	components/store/receive-material-form.tsx
M	components/work-orders/daily-activity-closure-modal.tsx
M	components/work-orders/job-card-created-success-dialog.tsx
M	components/work-orders/review-approve-closure-button.tsx
M	components/work-orders/work-order-wizard.tsx
M	context/architecture.md
M	context/progress-tracker.md
M	context/ui-context.md
M	lib/backend/parts-requests/repository.ts
M	lib/backend/parts-requests/service.ts
M	lib/backend/work-orders/job-card-creation.ts
M	lib/files/attachment-constants.ts
M	lib/files/local-storage.ts
M	lib/files/settings.ts
M	lib/files/upload-policy.ts
M	lib/files/validation.ts
M	next-env.d.ts
M	prisma/schema.prisma
M	proxy.ts
M	tests/unit/upload-policy.test.ts
```

### Untracked implementation, migration, QA and documentation files

```text
app/api/attachments/route.ts
components/auth/anniversary-emblem.tsx
components/auth/connection-security-note.tsx
components/files/record-upload.tsx
components/files/upload-queue.tsx
components/files/upload-recovery.tsx
docs/upload-large-files.md
docs/upload-unit-3.md
docs/upload-unit-4.md
docs/upload-unit-5.md
docs/upload-unit-6a.md
lib/brand/company-anniversary.ts
lib/files/attachment-selection.ts
lib/files/independent-upload.ts
lib/files/upload-access.ts
lib/files/upload-client.ts
lib/files/upload-contract.ts
lib/files/upload-scan.ts
lib/files/upload-stage.ts
prisma/migrations/20261213010000_independent_uploads/migration.sql
scripts/upload-memory.cjs
scripts/verify-independent-uploads.mjs
tests/e2e/attachment-selection.spec.ts
tests/unit/attachment-selection.test.ts
tests/unit/company-anniversary.test.ts
tests/unit/upload-queue.test.ts
```
