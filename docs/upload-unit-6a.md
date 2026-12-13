# RECAFCO MMS • Unit 6A deployment and recovery plan

13 December 2026 • Windows VM • Preparation only • **NO-GO pending approval and evidence**

No production connection or deployment action occurred. No service, database, setting, upload or release artifact was changed. All examples below are for a future authorized operator. No code block is an automatic deployment. Use a secure administrative console, avoid transcription of secrets, and record only filtered output. Do not access other applications’ data. Keep Caddy, PostgreSQL, PM2 itself and all other VM applications running.

**Release boundary.** Local branch `integration/opening-stock-import-20261125`, HEAD `851e33e` includes Unit 2 only of the upload implementation. Later units include uncommitted and untracked files. This is neither a release tag nor a known production SHA. Identify the actual deployed SHA, artifact digest and local production deviations before constructing a clean MMS release from the approved baseline. Do not ship a working tree, that whole branch, or HEAD alone. Require an independent diff against production and a new build of the isolated candidate. The login redesign has no inclusion approval and is **excluded by default**. See the exact inventory below. Keep prior approved authentication behavior intact.

[Unit 5 evidence](upload-unit-5.md) documents nine workflows, 366 unit passes, 139 integration passes with two counted skips after fixture preparation, four upload browser passes, scoped accessibility checks, migration rehearsals, type checking, lint and standard Turbopack builds. These are prior local results on the combined tree with a simulated scanner. Repeat on the exact release candidate, including the unchanged login experience. No real VM sizing, Caddy test, antivirus qualification or production restore is inferred.

## 1. What changes

| Area | Operational behavior |
|---|---|
| Transport | New authenticated Node route `POST /api/attachments`, one raw file per request, known positive Content-Length, no Content-Encoding, percent-encoded JSON in `X-Attachment` under 12,000 characters. Require trusted host forwarding. The route rejects mismatched Origin when supplied and checks the current session. Only this path avoids Next proxy body cloning. Global proxy and Server Action ceilings stay at 60 MB. Do not raise global limits. |
| User interface | Shared selector, RecordUpload, UploadQueue and UploadRecovery. Parent-first Job Card and Materials Request creation, receipt after stock posting, single purchase slots and receipt proof, independent detail uploads and separate closure decision. Current-tab unresolved files gate related controls. This is not a cross-employee lock. Real XHR progress, server-confirmed success, manual full-file retry. Refresh may require reselecting the original file. No background or byte-range resume. |
| Authorization | Destination checked before staging and again in the transaction. Existing record permissions and visibility remain. Creation exceptions require the creator, matching submission or received movement, parent and current permission within 30 minutes. After expiry use authorized detail access or escalate. No role grants. Protected downloads retain bucket and entity checks. |
| Limits | Effective maximum is the lowest of the admin setting, scanner ceiling and 100 MiB. Settings fallback 10 MiB. Up to 20 files and 500 MiB per batch. UI labels MiB as MB. PDF, JPEG, PNG, WEBP, XLS, XLSX, DOC and DOCX. Excel data imports remain 10 MiB. Legacy upload storage refuses files above 25 MiB. |
| Process limits | Two ordinary transfers per tab and per authenticated profile. A file over 25 MiB uses both profile slots. Four total requests in progress per Node process, at most two large. Fixed window of 60 attempts per profile per minute, HTTP 429 on excess. Counters reset on process restart. Require one MMS instance unless shared limiting is engineered and revalidated. Other routes and downloads do not share this admission control. |
| Storage | Absolute root resolves from `process.cwd()/uploads`. Keep one persistent root across both releases. Private buckets are `work-order-files`, `asset-files` and `purchase-files`. Temporary `.staging/<uuid>.part` files are exclusively created, hashed while streamed, validated, flushed and scanned. Same-volume hard links atomically publish random final names without overwriting. Incoming uploads trigger at most hourly cleanup of recognized staging files over one hour old. No automatic purge of superseded purchase files or receipts. |
| Persistence | Transaction locks serialize ID and batch checks. A receipt binds ID to actor, parent, batch, kind and metadata/content fingerprint. Replays check live links and file presence. On ambiguous commit the server rechecks before removing its own uncommitted path. Database loss or a crash can leave unlinked bytes. Reconcile, never mass-delete. A hard link and PostgreSQL transaction do not constitute one atomic filesystem/database commit. |
| Compatibility | Historical rows keep NULL identifiers. No file move or renaming. Existing `GET /api/files/[bucket]/[...path]` streams a file handle with private no-store and nosniff headers. Current purchase slots only, so old replacement URLs intentionally return 404. These are authorized proxy URLs without enforced cryptographic expiry. Test legacy links and access denials. |
| Dependencies | No package or lockfile delta from the local pre-upload baseline. Existing Next 16.2.7, Prisma and client 6.19.3, ExcelJS 4.4.0. Test runner uses Playwright 1.62.1 and installed axe-core 4.12.0. Confirm the latter resolves on clean CI. New runtime service dependency for large files is a qualified local clamd. Build with the pinned lockfile in a clean Windows-compatible build environment, generate the matching Prisma client, use `npm run build`. Unit 5 used Node 24.17.0. Never replace a running Windows Prisma DLL in place. |

## 2. Scanner contract and capacity gates

The source of truth is [upload-scan.ts](../lib/files/upload-scan.ts) and [settings.ts](../lib/files/settings.ts). No example port or presumed production scanner is supplied.

| Input | Required handling |
|---|---|
| `DATABASE_URL` | Existing protected connection to the verified MMS database and public schema. Keep the runtime account least-privileged. Inject migration credentials separately into the authorized operator session. Never display a connection string. |
| `MMS_CLAMD_PORT` | New MMS-process variable. Integer 1–65535 matching the certified TCP listener on `127.0.0.1`. Do not expose the listener to the LAN. |
| `MMS_VERIFIED_SCAN_MB` | New positive integer. Operator attestation of the demonstrated end-to-end coverage in MiB, capped in code at 100. It does not configure or query the engine. A 100 MiB qualification requires at least 104,857,600 exact input bytes plus tested expanded content coverage. |
| `MMS_UPLOAD_TEST_DIR`, `MMS_LARGE_FIXTURE`, `E2E_BASE_URL` | Test-only inputs. Keep absent in the production runtime. Do not run the isolated verifier on production. |
| `app_settings.max_upload_size_mb` | Existing database setting. Record the live value, expected 10, before deployment. No automatic uplift. An unexpectedly high stored setting could activate larger uploads immediately when the code ceiling changes. Stop and resolve before switching. |

**Protocol.** A Windows-compatible ClamAV clamd service and maintained signatures are required for the planned release. The app connects over IPv4 loopback TCP, sends NUL-terminated `zINSTREAM` with big-endian length-prefixed chunks and a zero-length terminator. Only the exact NUL-terminated clean reply `stream: OK` succeeds. A detection returns 422. Unavailable, incomplete, unexpected or limit/error replies and the 90-second scanner deadline fail the independent request with 503. Invalid or partial nonempty configuration makes the effective ceiling zero. **Both variables absent or empty allow unscanned uploads up to 25 MiB subject to the admin setting.** This is existing fallback behavior, not a rollback or a scanning guarantee. Treat missing variables as a failed release gate. Windows Defender alone and a standalone command-line file scan do not implement this protocol. See [ClamAV Windows services](https://docs.clamav.net/manual/Usage/Services.html) and [INSTREAM framing and limits](https://docs.clamav.net/manual/Usage/ClamdProtocol.html).

**Qualification.** Security must identify the installed build, listener owner, service identity, signature updater and update age. Check the active service configuration including StreamMaxLength, MaxFileSize, MaxScanSize, archive recursion, entry limits, encryption, scan deadlines and behavior when limits are exceeded. Require rejection or unambiguous failure for insufficient coverage. A silent skip reported as clean is a blocker. Use approved harmless scanner validation fixtures on staging, every supported type, 100 MiB, over-limit, encrypted and complex Office samples, service unavailable, stale definitions and signature reload under load. Do not disrupt a shared scanner. Keep scanner and temporary directories private. No real antivirus test was performed here.

**Capacity.** Earlier local test RSS for Next rose from 167 to 269 MiB during a 500 MiB batch plus a concurrent 80 MiB transfer. No real scan cost was included. Expect additional scanner RAM for signature databases and parallel reloads, CPU for parsing and hashing, temporary disk for decompression, plus read/write traffic. [ClamAV's memory guidance](https://docs.clamav.net/manual/Installing/Docker.html) describes multi-GiB engine sizing and transient reload peaks for containers. It is not a Windows VM allocation. Measure Windows peak working sets, paging, latency, queue depth and free space during two large scans, other normal VM demand, backup and signature reload. Get capacity-owner approval against baseline and defined service thresholds. No VM-wide tuning.

Admission rejects below 5,520 MiB available on the staging volume (5 GiB plus four 100 MiB files), HTTP 507. That is a floor, not adequate sizing by itself. Reserve additional space for peak growth, archives, scan scratch, logs, PostgreSQL and backup staging. With B full batches/day and D days, allow at least `B × D × 500 / 1024` GiB additional live storage before replacements and backups. Ten per day for 30 days adds about 146.5 GiB. Size full backup copies and restore workspace independently, assuming no compression gains. A storage or CPU budget that relies on taking capacity from another application is a no-go.

## 3. Future read-only inspection • PowerShell on Windows

**Do not run during 6A.** A later authorized operator must confirm host, service owner, approved MMS URL and paths from the deployment record. Run fragments individually. Cancel on discrepancies. Never upload raw Caddy configuration, command lines, PM2 JSON, scheduled task arguments, environment files or dumps to a ticket. Use the approved console only. The commands below do not request a restart, reload or configuration write.

### Caddy and effective routing

```powershell
Get-CimInstance Win32_Service |
  Where-Object { $_.Name -match 'caddy|clamd|freshclam' -or $_.DisplayName -match 'Caddy|ClamAV' } |
  Select-Object Name, State, StartMode, StartName, ProcessId
Get-Process -Name caddy -ErrorAction SilentlyContinue | Select-Object Id, Path, StartTime
$caddyFile = Read-Host 'Verified absolute active Caddyfile path from service owner'
Get-Item -LiteralPath $caddyFile | Select-Object FullName, LastWriteTimeUtc, Length
Get-FileHash -LiteralPath $caddyFile -Algorithm SHA256
$directives = '^\s*(import|request_body|max_size|request_buffers|response_buffers|timeouts|read_body|read_header|read_timeout|write_timeout|write|idle|dial_timeout|response_header_timeout|flush_interval|transport|reverse_proxy)\b'
Select-String -LiteralPath $caddyFile -Pattern $directives |
  Select-Object LineNumber, @{Name='Directive';Expression={$_.Matches[0].Value.Trim()}}
```

Verify the actual service wrapper, startup file, imports and any API-based resume configuration with its owner. A file hash alone cannot establish what is live. Review values for the applicable site in a secure viewer. If the admin API is already enabled and approved, use an owner-supplied **loopback URL for the exact MMS server or matching route subtree**. Do not enable the API or retrieve the whole VM configuration. For shared listeners, ask the Caddy owner to supply scoped effective values and inherited server deadlines. The following prints only limit fields.

```powershell
$scope = [uri](Read-Host 'Approved loopback Caddy admin GET URL for the MMS HTTP server or route')
if (!$scope.IsLoopback -or $scope.Scheme -notin @('http','https') -or $scope.UserInfo -or
    $scope.Query -or $scope.AbsolutePath -notmatch '^/config/apps/http/servers/[^/]+(/.*)?$') { throw 'Wrong scope' }
function Show-MmsTransportLimits($Item, [string]$Location) {
  if ($null -eq $Item) { return }
  if ($Item -is [array]) {
    for ($i=0; $i -lt $Item.Count; $i++) { Show-MmsTransportLimits $Item[$i] "$Location/$i" }
  } elseif ($Item -is [pscustomobject]) {
    foreach ($property in $Item.PSObject.Properties) {
      $next = "$Location/$($property.Name)"
      if ($property.Name -match '^(max_size|max_header_bytes|request_buffers|response_buffers|.*timeout|flush_interval)$' -and
          [string]$property.Value -match '^-?[0-9.]+[a-zA-Zµ]*$') {
        [pscustomobject]@{Field=$next; Value=$property.Value}
      }
      Show-MmsTransportLimits $property.Value $next
    }
  }
}
$effective = Invoke-RestMethod -Method Get -Uri $scope -MaximumRedirection 0 -TimeoutSec 10 -ErrorAction Stop
Show-MmsTransportLimits $effective 'MMS'
$effective = $null
```

Missing output means **unknown**, not unlimited. Resolve defaults for the installed version, route order, host match, any upstream gateways and request buffering. Check the actual MMS route accepts 104,857,600 raw bytes with Content-Length and sufficient header space for cookies and metadata. A decimal 100,000,000 byte cap is too small. Compare body-read, upstream response and client deadlines to 270 s application body read, 90 s scanning, transaction time and 390 s XHR. Verify Node's actual runtime timeout and trusted host forwarding. Do not widen other sites. See [Caddy configuration GET](https://caddyserver.com/docs/api) and [request body limits](https://caddyserver.com/docs/caddyfile/directives/request_body).

### Existing PM2 daemon and MMS identity

Use only the established PM2 owner's session and verified PM2_HOME. PM2 CLI tools can start a daemon if none is running. **Skip CLI inspection if daemon identity or availability is uncertain**, including during a service transition. Use the owner's already-connected read-only view instead. Do not run a raw environment dump. The [PM2 process list](https://pm2.keymetrics.io/docs/usage/process-management/) is for identification. The JSON below is filtered in memory.

```powershell
if (!$env:PM2_HOME) { throw 'Confirm PM2 owner and active home first' }
$daemonId = [int](Get-Content -LiteralPath (Join-Path $env:PM2_HOME 'pm2.pid') -Raw -ErrorAction Stop)
$daemon = Get-CimInstance Win32_Process -Filter "ProcessId=$daemonId"
if (!$daemon -or $daemon.CommandLine -notmatch '(?i)pm2.*daemon') { throw 'Use existing PM2 console only' }
$apps = @(pm2 jlist | ConvertFrom-Json | ForEach-Object { $_ })
if ($LASTEXITCODE -ne 0) { throw 'PM2 listing failed' }
$apps | Select-Object name, pm_id, pid, @{Name='Status';Expression={$_.pm2_env.status}}
$mmsName = Read-Host 'Exact approved MMS process name'
$mms = @($apps | Where-Object { $_.name -ceq $mmsName })
if ($mms.Count -ne 1 -or $mms[0].pm2_env.status -ne 'online') { throw 'Confirm single live MMS process' }
$mmsEnv = $mms[0].pm2_env
$mmsEnv | Select-Object pm_cwd, pm_exec_path, exec_interpreter, exec_mode, instances, node_version,
  restart_time, max_memory_restart, kill_timeout, watch, autorestart
$mmsEnv | Select-Object MMS_CLAMD_PORT, MMS_VERIFIED_SCAN_MB,
  @{Name='TestRootSet';Expression={[bool]$_.MMS_UPLOAD_TEST_DIR}}
Get-Process -Id $mms[0].pid | Select-Object Id, Path, StartTime, CPU, WorkingSet64, PrivateMemorySize64
Get-Command node | Select-Object Source
node --version
$apps = $null
$mms = $null
$mmsEnv = $null
```

Confirm the actual Node child, interpreter version, process ID, executable, build ID, arguments, working directory and injected settings against the owner’s record. Shell Node may differ from PM2 Node. PM2 fields alone do not prove effective dotenv values. Check watch patterns cannot restart MMS on writes to uploads, backups or staged release files. A missing PM2 field is not proof of absence.

### Host and upload volume

```powershell
Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version,
  @{Name='RAMGiB';Expression={[math]::Round($_.TotalVisibleMemorySize/1MB,2)}},
  @{Name='FreeGiB';Expression={[math]::Round($_.FreePhysicalMemory/1MB,2)}}
Get-CimInstance Win32_Processor | Select-Object Name, NumberOfCores, NumberOfLogicalProcessors, LoadPercentage
Get-CimInstance Win32_PerfFormattedData_PerfDisk_LogicalDisk |
  Select-Object Name, CurrentDiskQueueLength, DiskBytesPersec
$cwd = Read-Host 'Confirmed absolute MMS runtime working directory'
$upload = Join-Path $cwd 'uploads'
Get-Item -LiteralPath $upload -Force -ErrorAction Stop | Select-Object FullName, Attributes, LinkType, Target
Get-Acl -LiteralPath $upload | Select-Object Owner, AccessToString
Get-ChildItem -LiteralPath $upload -Directory -Force | Select-Object Name, Attributes, LinkType, Target
$physical = Read-Host 'Verified physical path after resolving junctions and volume mounts'
Get-Volume -FilePath $physical -ErrorAction Stop | Select-Object DriveLetter, FileSystem, HealthStatus, Size, SizeRemaining
Get-Acl -LiteralPath $physical | Select-Object Owner, AccessToString
Get-Process -Name clamd,freshclam -ErrorAction SilentlyContinue | Select-Object Name, Id, CPU, WorkingSet64, PrivateMemorySize64
```

Resolve all reparse points first. Verify each bucket and staging path reside on the same volume. If directory lookup is unsupported, use Get-Volume against a known existing file in each physical folder or obtain mount mapping from the storage owner. Check inherited and explicit ACLs for the actual MMS identity, backup identity and any unexpected readers or writers. Require creation, read, link and cleanup rights inside the private root only. Verify actual operations in staging. No broad grants.

Optional size walk only off-peak when approved. Prefer backup inventory on busy systems. Stop at unexpected links or inaccessible paths. Logical bytes may double-count hard links.

```powershell
function Measure-MmsTree([string]$Folder) {
  foreach ($entry in Get-ChildItem -LiteralPath $Folder -Force -ErrorAction Stop) {
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unreviewed link in storage' }
    if ($entry.PSIsContainer) { Measure-MmsTree $entry.FullName } else { $entry.Length }
  }
}
Measure-MmsTree $physical | Measure-Object -Sum | Select-Object Count, Sum
```

### Scheduled backup evidence and health

```powershell
Get-ScheduledTask | Where-Object { $_.TaskName -match '(?i)(recafco|mms|postgres|backup)' } |
  ForEach-Object {
    $info = Get-ScheduledTaskInfo -InputObject $_
    [pscustomobject]@{Task=$_.TaskName; State=$_.State; Last=$info.LastRunTime; Result=$info.LastTaskResult; Next=$info.NextRunTime}
  }
$base = [uri](Read-Host 'Approved MMS origin including scheme and port')
if (!$base.IsAbsoluteUri -or $base.UserInfo -or $base.Scheme -notin @('http','https')) { throw 'Invalid MMS origin' }
$uri = [uri]::new($base, '/api/health')
$result = Invoke-WebRequest -Uri $uri -UseBasicParsing -Method Get -MaximumRedirection 0 -TimeoutSec 10 -ErrorAction Stop
$health = $result.Content | ConvertFrom-Json
$health | Select-Object status, database, responseTimeMs, timestamp
if ($result.StatusCode -ne 200 -or $health.status -ne 'ok' -or $health.database -ne 'connected') { throw 'MMS unhealthy' }
```

Check the backup owner's schedule, last successful off-host copy, retention and restore log separately. Scheduled Tasks may omit external backup agents. HTTP 503 or any exception fails the health gate. Compare Caddy and approved direct MMS loopback health if permitted. This route executes a database probe only. Its static version field is not release evidence.

## 4. PostgreSQL review and read-only verification

Apply in this exact order, only after the later release gates pass.

1. `prisma/migrations/20261213000000_attachment_client_upload_id/migration.sql` — SHA-256 `decfa72c458e74c191e30170a1ba8a4f845210137e4e96e54daa70fc6039a8d3`. Adds nullable UUID `client_upload_id` to public.work_order_attachments and public.parts_request_attachments, with separate unique B-tree indexes `work_order_attachments_client_upload_id_key` and `parts_request_attachments_client_upload_id_key`. Uses IF NOT EXISTS, no explicit transaction in the file. A preexisting name does not prove an equivalent definition.
2. `prisma/migrations/20261213010000_independent_uploads/migration.sql` — SHA-256 `a650213235389b267899229f1954c411babb3d1b879d26c82cc273b632bd38e3`. Explicit BEGIN/COMMIT. Adds nullable unique UUID `parts_requests.client_submission_id` and `asset_documents.client_upload_id`. Expected unique indexes `parts_requests_client_submission_id_key` and `asset_documents_client_upload_id_key`. Creates `public.attachment_uploads` with UUID primary key id, UUID batch_id, actor_id referencing profiles(id), parent_id, text kind/fingerprint/file_path, positive integer file_size and timestamptz created_at default now(). All ledger fields are non-null. Index `attachment_uploads_batch_id_idx` is nonunique. Parent is polymorphic and validated in code. Do not rerun manually.

Hashes are for the reviewed LF files. Compare the approved artifact and Prisma history, investigate any line-ending or checksum difference. Neither migration rewrites old IDs, paths, inventory or numbering. Multiple NULLs are legal in the new unique indexes. Index builds and ALTER TABLE can block access, consume space and generate WAL. Time the freeze on a representative clone. Abort before starting if locks, space, replication lag or the window are unacceptable.

**Compatibility.** The previous Prisma application should tolerate added nullable fields and the extra table when it uses named fields. Verify the exact prior artifact, any positional inserts, external reporting and both old and new file reads on a restored clone. Older code can omit IDs, but cannot enforce the new ledger, matching retry or scanning semantics. The Unit 2 SQL comment about no Prisma dependency is historical. Current code and generated client require **both migrations** before serving any traffic. A healthy SELECT 1 does not prove schema compatibility.

### Operator queries for later approval

Use a named PostgreSQL service entry preconfigured by the DBA with a read-only role, secure authentication, explicit MMS database and verified host. Do not put credentials on the command line. Check the first result against the signed target record before any other checks. Use an approved psql binary. No dump, DDL or migration command is included in this block.

```powershell
$service = Read-Host 'DBA-approved read-only MMS service alias'
if ($service -notmatch '^[A-Za-z0-9_-]+$') { throw 'Invalid service alias' }
function Read-MmsCatalog([string]$Sql) {
  $query = "BEGIN READ ONLY; SET LOCAL statement_timeout='15s'; SET LOCAL lock_timeout='2s'; $Sql COMMIT;"
  & psql -X -w -v ON_ERROR_STOP=1 -P pager=off -d "service=$service" -c $query
  if ($LASTEXITCODE -ne 0) { throw 'Read-only database check failed' }
}
Read-MmsCatalog 'SELECT current_database(), current_user, inet_server_addr(), inet_server_port(), current_setting(''server_version'') AS server_version, pg_is_in_recovery();'
```

Before and after, compare all successful migration names and checksums with the reviewed history. Check all four original tables and profiles exist. Save baseline counts during the write freeze. Large counts can cause I/O, so schedule them within the approved window.

```powershell
Read-MmsCatalog @'
SELECT migration_name,checksum,started_at,finished_at,rolled_back_at
FROM public._prisma_migrations ORDER BY started_at;
SELECT max_upload_size_mb,inventory_check_enabled FROM public.app_settings
WHERE id='00000000-0000-0000-0000-000000000001';
SELECT to_regclass('public.attachment_uploads') AS ledger, to_regclass('public.profiles') AS actors;
SELECT table_name,column_name,data_type,is_nullable,column_default
FROM information_schema.columns WHERE table_schema='public' AND
((table_name IN ('work_order_attachments','parts_request_attachments','asset_documents')
AND column_name='client_upload_id') OR
(table_name='parts_requests' AND column_name='client_submission_id') OR table_name='attachment_uploads')
ORDER BY table_name,ordinal_position;
SELECT t.relname, i.relname AS index_name, x.indisunique,x.indisvalid,x.indisready,pg_get_indexdef(i.oid)
FROM pg_index x JOIN pg_class t ON t.oid=x.indrelid JOIN pg_class i ON i.oid=x.indexrelid
WHERE t.relnamespace='public'::regnamespace AND
(t.relname='attachment_uploads' OR i.relname IN ('work_order_attachments_client_upload_id_key',
'parts_request_attachments_client_upload_id_key','parts_requests_client_submission_id_key',
'asset_documents_client_upload_id_key')) ORDER BY 1,2;
SELECT conname,pg_get_constraintdef(oid) FROM pg_constraint
WHERE conrelid=to_regclass('public.attachment_uploads');
SELECT (SELECT count(*) FROM public.work_order_attachments) AS job_files,
(SELECT count(*) FROM public.parts_request_attachments) AS material_files,
(SELECT count(*) FROM public.asset_documents) AS asset_files,
(SELECT count(*) FROM public.parts_requests) AS material_requests,
(SELECT count(*) FROM public.work_orders) AS jobs,
(SELECT count(*) FROM public.inventory_movements) AS stock_moves,
(SELECT count(*) FROM public.offline_inventory_movements) AS offline_moves;
'@
```

On a clean baseline expect only the two reviewed migrations pending and their new objects absent. If Unit 2 already exists, accept only a verified complete matching state and plan just the remainder. If both match, omit migration execution. Failed or unexplained rolled-back history, unrelated pending migrations, direct schema drift or partial objects require a DBA review. The previous local total of 63 migration files is a reference, never sufficient proof. After migration require completed rows, matching hashes, four nullable UUID columns, six valid ready indexes including the ledger primary key, correct foreign key and size check, unchanged counts and settings. Run this extra check only after both migrations.

```powershell
Read-MmsCatalog @'
SELECT (SELECT count(client_upload_id) FROM public.work_order_attachments) AS job_ids,
(SELECT count(client_upload_id) FROM public.parts_request_attachments) AS request_file_ids,
(SELECT count(client_upload_id) FROM public.asset_documents) AS asset_ids,
(SELECT count(client_submission_id) FROM public.parts_requests) AS request_ids,
(SELECT count(*) FROM public.attachment_uploads) AS receipts;
'@
```

For a first installation from the original schema with writes still frozen, all five values should be zero. Preserve prior values on a previously migrated installation. Confirm runtime permissions for the new table under the application identity in staging. Migration ownership alone does not grant the runtime role access.

## 5. Backup and recovery set

**Future authorized work only.** Agree RPO, RTO, stop time, approvers and support contacts before scheduling. A database-only backup is insufficient. [Repository backup instructions](BACKUP_AND_RESTORE.md) and `scripts/backup-db.ps1` require a separate physical file copy.

1. Preflight off-VM encrypted capacity, throughput and restore workspace. Capture the release SHA and artifact digest, complete currently running MMS build, static assets, runtime dependencies, generated client, Node path, lockfile, production variations, working directory and junction map. Preserve only MMS PM2 launch details, account, interpreter, watch rules, service startup and secret references in the restricted vault. Request the relevant Caddy routing and scanner configuration snapshots from their owners. Never replace shared configuration wholesale.
2. Rehearse on an isolated Windows host and isolated PostgreSQL target. Before the freeze, pre-copy large immutable content to a **new versioned backup set** with a validated backup tool. During the freeze wait for active transfers, scans, transactions and background writers to drain. Capture a final synchronized database and storage recovery point before DDL. Retain a manifest distinguishing active paths and historical versions. No mirror or purge operations on live paths.
3. DBA captures the single MMS database with an approved compatible pg_dump client, custom format, explicit host/database and protected credential service, for example `pg_dump --format=custom --file=<new-unique-secure-path> --dbname=service=<approved-mms-backup-service>`. This is a template, not a command to run now. Verify target, exit code, warnings, SHA-256 and `pg_restore --list`. Preserve database owner, ACL, extension and role prerequisites in the secure recovery record. Check WAL/PITR coverage separately. [PostgreSQL dump guidance](https://www.postgresql.org/docs/current/app-pgdump.html) describes consistency within a database, which does not synchronize the files.
4. Snapshot the verified physical uploads root including all three buckets, older paths and retained versions. Preserve NTFS ACLs, timestamps and path relationships. Inventory stranded staging separately as untrusted, never restore it as completed attachments. Avoid following unexpected reparse points. Compare counts, bytes and checksums, protect the manifest, encrypt off-host and retain per approved policy. Record start/end times, snapshot IDs, last confirmed attachment receipt and any outstanding writes.
5. Restore the dump into a fresh isolated database using pg_restore with exit-on-error and an approved owner/role mapping. Restore the matching file snapshot to a separate private volume location, reapply restricted ACLs and re-establish the verified root. Keep restored sessions and application endpoints isolated. Test the old build first, both migrations, then the new build and a return to the old build. Reconcile all live attachment links, slots, IDs, file lengths and hashes, historical reads, permissions, stock and Job Card numbers. A receipt without a live link can represent an intentional deletion or replacement. Do not resurrect it. Record actual time and sign-off. A catalog listing alone is insufficient.

## 6. Later phased deployment • manual approval required

The following is a decision sequence, not a script. Assign a release lead, Windows/PM2 owner, Caddy owner, DBA, security owner and business verifier. Record before/after evidence, approvals and the last safe rollback time. If any gate fails, stay frozen or return to the last verified state.

1. **Inspect.** Obtain explicit change approval and record the exact host, Caddy site and upstream, MMS-only maintenance mechanism, application owner, single PM2 ID, current artifact, persistent working directory, PostgreSQL endpoint and schema. Compare baseline health, logs, normal latency and error rates. Do not execute unrelated changes discovered during inspection.
2. **Verify scanner.** Meet section 2 on a staging equivalent, including definition freshness and failure cases. Confirm the production listener and approved MMS environment through its owner. Never use the protocol fixture in production.
3. **Verify capacity.** Establish host and service thresholds, load envelope, monitoring and abort criteria. Validate the exact release artifact under the actual proxy settings in staging, with a working small-file limit and large-file tests. Require the reviewed clean build and old-build rollback rehearsal.
4. **Review backups.** Complete section 5 rehearsal, prepare the final recovery set and verify space. Confirm operators can retrieve the old artifact and credentials without a rebuild.
5. **Freeze MMS writes.** Announce the window. Use the existing approved MMS-only maintenance isolation, restrict direct access and isolate other MMS writers including jobs. Permit only authorized probes. No global Caddy changes or PM2-wide commands. If this isolation cannot be demonstrated, defer. Wait for active uploads, scans, transactions and SSE clients to drain or reach the approved cutoff. Ask employees to retain original files and saved parent numbers. Finish the synchronized backup and frozen baselines. Do not proceed without verification.
6. **Apply only reviewed migrations.** From the approved artifact with pinned Prisma 6 and the verified target, review `.\node_modules\.bin\prisma.cmd migrate status` and the read-only queries. A nonzero status can indicate pending work or failure, so inspect it. With DBA approval only, the planned command is `.\node_modules\.bin\prisma.cmd migrate deploy`. [Prisma deploy semantics](https://www.prisma.io/docs/orm/reference/prisma-cli-reference#migrate-deploy) apply **all** pending migrations. Never run with unrelated pending files, an absent database or an ambiguous destination. Do not use db push, migrate dev/reset, manual history edits or automatic retries. Repeat status, object, grant and count checks before launch.
7. **Switch MMS code only.** Use a prebuilt versioned artifact and the approved MMS-specific release switch. Keep private files and secrets outside replacement directories. Both release paths must resolve the same persistent uploads tree and trusted scanner. Recheck hashes, ACLs, settings and environment. No package installation, rebuild or dependency override on the shared live tree.
8. **Activate if necessary.** Only the verified MMS application process may be restarted by its owner under the later authorization. Confirm the current ID still matches name, working directory and executable immediately beforehand. Use the approved per-process environment injection method and verify it took effect. No daemon restart, global environment update, restart-all, shared process save, OS reboot or simultaneous old and new writers.
9. **Health.** While access remains limited, check the PM2 process identity, new build ID, direct and proxied health, database status, logs and restart counters. Check the VM owner's shared-service health indicators without exercising other applications.
10. **Business verification.** Use designated accounts to check unchanged login, logout, permission denials, historical Job Cards, Materials Requests, assets, purchases and stock. Compare frozen counts and representative balances. Verify historical protected downloads. Separate approved test writes from read-only checks. Never trigger a real approval, stock receipt or closure as a smoke test.
11. **Small canary.** With permission, use an isolated non-operational MMS record, approved benign file below the current limit, a single upload, retry of the same ID, confirmed link, protected download and hash comparison. Verify scan evidence and unauthorized denial. Retain the test record per policy. Stop on silent scan bypass, duplicate rows, missing files or unrelated changes.
12. **Large canary only with separate explicit authorization.** A 10 MiB global setting cannot admit an 80 or 100 MiB file. Prefer a staging equivalent. There is no per-record limit override. If live proof is mandatory, keep all other MMS writers blocked, secure separate approval for a time-boxed temporary admin increase and the isolated record, verify the scanner ceiling, test through Caddy and restore the recorded setting immediately even on failure. If isolation or temporary approval is absent, do not run a live large test or claim it passed. Never bypass server checks.
13. **Controlled enablement.** Only after evidence and owner sign-off, approve an explicit target no higher than tested capacity. Use the existing Admin Settings interface. Verify the effective limit after refresh, then reopen MMS access in stages. Without approval retain the original policy. Limit changes affect every eligible user.
14. **Monitor.** Assign a named owner for immediate, first-hour, peak-period and next-backup review. Track health latency, process restarts, RAM/paging, CPU, disk queue and free space, Caddy 413/5xx, 408, 422, 429, 503, 507, scan times, definition age, failed links and staging growth. Verify the next synchronized backup. Stop expansion on sustained deviation from agreed thresholds. Freeze and invoke rollback for unauthorized access, missing data, scanning gaps, repeated crashes or impact on other services.

## 7. Rollback and preservation

| Condition | Response |
|---|---|
| No schema change, candidate fails verification | Keep old code and original policy. Remove the candidate from traffic using only the MMS release switch. |
| DDL started, partial or uncertain history | Keep MMS frozen. Capture logs, locks, history and definitions. DBA determines a reviewed forward repair or confirmed safe use of the prior binary. Do not rerun blindly or modify migration history. |
| Both migrations complete, application regression only | Restore previous application artifact, original setting and MMS launch configuration. Keep additive columns, indexes, receipts and every new file. A database restore is ordinarily unnecessary. |
| Scanner or capacity incident | Stop new uploads using approved MMS isolation. Lower the limit to the recorded safe value if authorized. This alone cannot correct scanner failure. Keep writes restricted if the prior version cannot satisfy mandatory scanning or safe retrieval. |
| Missing or damaged bytes with intact database | Restore only verified missing versions from a matched backup to an isolated location. Match against current links, hashes and post-cutover changes before controlled recovery to an unused path or fresh volume. Never overwrite a newer valid file. No database restore for a file-only fault. |
| Confirmed database corruption or irreparable lost records | Incident approval and DBA-led recovery only. Preserve a fresh post-incident copy first. Restore into a **different** database with the matching separate file snapshot. For PITR use an isolated recovery cluster and extract MMS only. Never rewind a shared PostgreSQL cluster. Reconcile and preserve all later writes before switching MMS. If reconciliation is incomplete, stay isolated and escalate. |

**Execution order for application rollback**

1. Freeze only MMS, drain in-flight work, note the cutoff, save current database/file evidence and capture newly issued Job Card numbers, Materials Request IDs, purchase slot versions, stock movements and upload receipts. Preserve audit evidence and user recovery metadata. Do not blindly resubmit parent forms.
2. Restore the pre-release admin value through the authorized management path while available. Restore the known-good, hash-verified deployment package for the recorded previous production commit and matching generated client. Use the prior deployment pointer or approved release directory. Never reset a live repository or reconstruct it from the local branch. Preserve the exact physical storage root.
3. Leave both migrations in place. **Do not use the historical Unit 2 rollback SQL.** It discards retry columns and migration history. Do not delete, truncate or rewrite production data. Preserve old and new files, even if temporarily unreadable by the prior binary. If the previous app buffers large downloads, can expose superseded URLs or bypasses required scanning, keep affected access isolated and use a reviewed forward fix.
4. Activate only the identified MMS process if necessary. Confirm the prior build identity, environment, baseline health, login, historical and new attachment retrieval, permission denials, no duplicate Job Cards or number changes, correct Materials Request links, inventory stock, movement counts and closure status. Reconcile against the frozen baseline plus authorized writes. Verify backup continuity, get business sign-off and reopen only after all checks pass.

## 8. Final authorization checklist

**Every unchecked gate is a no-go for the affected release phase.** No production gate is signed here.

- [ ] Release manager approves the isolated MMS artifact, exact previous production SHA, login exclusion, release diff and independent test results.
- [ ] DBA confirms target identity, no unrelated pending migrations, measured lock window, grant plan and old-client compatibility.
- [ ] Security confirms real local scanner, verified limit, signature freshness, failure behavior and ACLs.
- [ ] Operations confirms the active private Caddy path, Node deadlines, process identity, persistent NTFS root, resource headroom and no adverse shared-host impact.
- [ ] Recovery owner verifies encrypted off-host database, physical attachment, configuration and application recovery sets, tested restoration and agreed RPO/RTO.
- [ ] Change owner approves MMS-only freeze, abort criteria, staffing and rollback rehearsal. No shared-service intervention is required.
- [ ] Separate authorization exists for production smoke writes, any large canary, any temporary global uplift and eventual permanent policy change.
- [ ] During the later window, health, authorization, small and approved large canaries, stock, numbering, monitoring and next backup are verified before final acceptance.

## 9. Local change inventory

Union of tracked differences from `3736cf7` (parent of the Unit 2 commit) and untracked source files at inspection, plus this report. This is a review inventory, not a production manifest. Unit 1 findings were inspection context. Unit 2 is committed locally. Later work still needs a separately approved release. Do not deploy tests, backup utilities or the rollback SQL as executable rollout steps. The shared tracker contains unrelated history and needs hunk-level review.

### Login redesign • preserve separately and exclude

- `app/(auth)/layout.tsx`
- `app/(auth)/login/page.tsx`
- `components/auth/anniversary-emblem.tsx`
- `components/auth/connection-security-note.tsx`
- `components/auth/login-submit-button.tsx`
- `components/auth/password-input.tsx`
- `lib/brand/company-anniversary.ts`
- `tests/unit/company-anniversary.test.ts`

### Application source

- `app/(dashboard)/admin/settings/page.tsx`
- `app/(dashboard)/assets/[id]/page.tsx`
- `app/(dashboard)/maintenance/work-orders/[id]/page.tsx`
- `app/(dashboard)/purchase/requests/[id]/page.tsx`
- `app/(dashboard)/store/parts-requests/[id]/page.tsx`
- `app/(dashboard)/technician/jobs/[id]/page.tsx`
- `app/actions/admin.ts`
- `app/actions/asset-import.ts`
- `app/actions/files.ts`
- `app/actions/maintenance.ts`
- `app/actions/offline-inventory.ts`
- `app/actions/phase4.ts`
- `app/actions/workflow.ts`
- `app/api/attachments/route.ts`
- `app/api/files/[bucket]/[...path]/route.ts`
- `components/files/attachment-upload-fields.tsx`
- `components/files/private-file-panel.tsx`
- `components/files/record-upload.tsx`
- `components/files/upload-queue.tsx`
- `components/files/upload-recovery.tsx`
- `components/layout/app-layout.tsx`
- `components/purchase/purchase-workflow-panel.tsx`
- `components/store/parts-request-wizard.tsx`
- `components/store/receive-material-form.tsx`
- `components/work-orders/daily-activity-closure-modal.tsx`
- `components/work-orders/job-card-created-success-dialog.tsx`
- `components/work-orders/review-approve-closure-button.tsx`
- `components/work-orders/work-order-form.tsx`
- `components/work-orders/work-order-wizard.tsx`
- `lib/backend/parts-requests/repository.ts`
- `lib/backend/parts-requests/service.ts`
- `lib/backend/purchase-requests/service.ts`
- `lib/backend/purchase-requests/validators.ts`
- `lib/backend/store/material-master.ts`
- `lib/backend/store/opening-stock-import.ts`
- `lib/backend/work-orders/job-card-creation.ts`
- `lib/backend/work-orders/service.ts`
- `lib/backend/work-orders/validators.ts`
- `lib/files/attachment-constants.ts`
- `lib/files/attachment-form.ts`
- `lib/files/attachment-selection.ts`
- `lib/files/independent-upload.ts`
- `lib/files/local-storage.ts`
- `lib/files/settings.ts`
- `lib/files/upload-access.ts`
- `lib/files/upload-client.ts`
- `lib/files/upload-contract.ts`
- `lib/files/upload-policy.ts`
- `lib/files/upload-scan.ts`
- `lib/files/upload-stage.ts`
- `lib/files/validation.ts`
- `lib/work-orders/job-card-form.ts`
- `proxy.ts`

### Documentation, test and support files

- `context/architecture.md`
- `context/progress-tracker.md`
- `context/ui-context.md`
- `docs/upload-large-files.md`
- `docs/upload-unit-3.md`
- `docs/upload-unit-4.md`
- `docs/upload-unit-5.md`
- `docs/upload-unit-6a.md`
- `scripts/sql/rollback-20261213000000_attachment_client_upload_id.sql`
- `scripts/upload-memory.cjs`
- `scripts/verify-independent-uploads.mjs`
- `tests/e2e/attachment-selection.spec.ts`
- `tests/unit/attachment-selection.test.ts`
- `tests/unit/upload-policy.test.ts`
- `tests/unit/upload-queue.test.ts`

### Generated framework file • exclude from intentional edits

- `next-env.d.ts`

### Schema and migrations

- `prisma/migrations/20261213000000_attachment_client_upload_id/migration.sql`
- `prisma/migrations/20261213010000_independent_uploads/migration.sql`
- `prisma/schema.prisma`
