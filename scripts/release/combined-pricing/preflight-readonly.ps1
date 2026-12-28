# RECAFCO MMS - production preflight for the COMBINED pricing release (READ ONLY):
# material prices, Verify Price, Correct Unit Cost, purchase costs and estimates.
# Live must be 0618d53, or 519f4c4 (0618d53 with the Next.js security update).
#
# It is part of the release. Run it from the downloaded release folder, never
# from the live folder:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\release\combined-pricing\preflight-readonly.ps1
#
# Run as the Windows account that owns PM2. It reads PM2, files, network
# connections and the database (read-only session). It never starts, stops or
# changes a program, file or database, and never prints a password.
# It stops at the first thing that is not as expected.
param(
  [string]$ProcessName = 'recafco-mms',
  [int]$Port = 3100,
  [string]$Database = 'recafco_maintenance'
)
$ErrorActionPreference = 'Stop'
$LiveSha = '0618d53c83b910df1678908f10bcd25ab85eaf07'
$ExpectedPending = @(
  '20261227000000_material_price_permissions',
  '20261228000000_material_price_issue_request_receipt',
  '20261229000000_request_price_verification_guard',
  '20261230000000_inventory_unit_cost_corrections',
  '20261231000000_data_entry_inventory_cost_default',
  '20270101000000_unit_cost_correction_reason_optional',
  '20270102000000_purchase_costs_and_estimates')
# 519f4c4 differs from 0618d53 in these two files only.
$SecuritySha = '519f4c4'
$SecurityFiles = @{
  'package.json'      = '623421a1b61b8b0e48b1e5f22b4eaa39d9448840ba887916b7902b6f0b19dd14'
  'package-lock.json' = '225c42d5ef998c629cd6f7dd3ecaeca78b404c27ae915234f7f3e29b5a2147a2' }
$SqlDir = [IO.Path]::GetFullPath("$PSScriptRoot\..\..\sql")
$SqlFiles = 'priced-requests-awaiting-receipt.sql', 'verify-price-manager-access.sql', 'unit-cost-corrections-preflight.sql'
function Stop-Check([string]$Why) { throw "STOPPED: $Why" }
function Write-Step([string]$Text) { Write-Host "`n== $Text" -ForegroundColor Cyan }

try {
  foreach ($f in @("$PSScriptRoot\live-0618d53-files.txt", "$PSScriptRoot\release-migrations.txt") + @($SqlFiles | ForEach-Object { "$SqlDir\$_" })) {
    if (-not (Test-Path -LiteralPath $f)) { Stop-Check "$f is missing. Run this script from the complete release folder." }
  }
  $here = @(Get-ChildItem -LiteralPath "$PSScriptRoot\..\..\..\prisma\migrations" -Directory | Select-Object -ExpandProperty Name) -join '|'
  if ($here -cne (@([IO.File]::ReadAllLines("$PSScriptRoot\release-migrations.txt") | Where-Object { $_ }) -join '|')) { Stop-Check 'the migrations in this release folder are not the expected list.' }

  Write-Step '1. Active PM2 process'
  # pm2 starts a new daemon when none is running for this account, so check first.
  $pm2Home = if ($env:PM2_HOME) { $env:PM2_HOME } else { Join-Path $env:USERPROFILE '.pm2' }
  $pidFile = Join-Path $pm2Home 'pm2.pid'
  if (-not (Test-Path -LiteralPath $pidFile)) { Stop-Check "no PM2 daemon in $pm2Home. Use the Windows account that owns PM2." }
  $daemonId = [int](Get-Content -LiteralPath $pidFile -Raw)
  $daemon = Get-Process -Id $daemonId -ErrorAction SilentlyContinue
  if (-not $daemon -or $daemon.ProcessName -ne 'node') { Stop-Check "the PM2 daemon in $pm2Home is not running." }
  $pm2 = (Get-Command pm2.cmd -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $pm2) { Stop-Check 'pm2.cmd not found.' }
  # pm2 jlist contains secrets: node keeps only the fields named here.
  $pick = 'let s=[];process.stdin.on(''data'',d=>s.push(d)).on(''end'',()=>{s=Buffer.concat(s).toString();const a=JSON.parse(s.slice(Math.max(0,s.search(/\[(\{|\])/))));' +
          'console.log(JSON.stringify(a.filter(p=>p.name===process.argv[1]).map(p=>({pid:p.pid,status:p.pm2_env.status,cwd:p.pm2_env.pm_cwd,mode:p.pm2_env.exec_mode,hasDb:!!(p.pm2_env.DATABASE_URL||(p.pm2_env.env||{}).DATABASE_URL)}))))})'
  $picked = & $pm2 jlist | & node -e $pick $ProcessName
  if ($LASTEXITCODE -ne 0 -or -not $picked) { Stop-Check 'the PM2 list could not be read.' }
  $found = @($picked | ConvertFrom-Json | ForEach-Object { $_ })
  if ($found.Count -ne 1) { Stop-Check "expected one PM2 process named $ProcessName, found $($found.Count)." }
  $mms = $found[0]
  if ($mms.status -ne 'online') { Stop-Check "$ProcessName is $($mms.status), not online." }
  if (-not (Test-Path -LiteralPath $mms.cwd)) { Stop-Check "its working directory does not exist: $($mms.cwd)" }
  $App = (Resolve-Path -LiteralPath $mms.cwd).ProviderPath
  $started = (Get-Process -Id $mms.pid).StartTime
  Write-Host "Working directory: $App`nProcess $($mms.pid), started $started"

  $all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId)
  $tree = @([int]$mms.pid)
  for ($i = 0; $i -lt $tree.Count; $i++) {
    foreach ($p in $all) { if ($p.ParentProcessId -eq $tree[$i] -and $tree -notcontains [int]$p.ProcessId) { $tree += [int]$p.ProcessId } }
  }
  $owners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
  $okOwners = $tree; if ($mms.mode -eq 'cluster_mode') { $okOwners += $daemonId }
  if ($owners.Count -eq 0 -or @($owners | Where-Object { $okOwners -notcontains [int]$_ }).Count) { Stop-Check "port $Port is not served by $ProcessName." }
  Write-Host "Port $Port is served by this process."

  Write-Step "2. Release in that directory (expected $($LiveSha.Substring(0,7)) or $SecuritySha)"
  $latin = [Text.Encoding]::GetEncoding(28591)
  $sha = [Security.Cryptography.SHA256]::Create()
  $bad = @(); $known = @{}; $updated = @()
  foreach ($row in [IO.File]::ReadAllLines("$PSScriptRoot\live-0618d53-files.txt")) {
    if (-not $row) { continue }
    $want = $row.Substring(0, 64); $rel = $row.Substring(66); $known[$rel] = $true
    $path = [IO.Path]::Combine($App, $rel.Replace('/', '\'))
    if (-not [IO.File]::Exists($path)) { $bad += "missing    $rel"; continue }
    $text = $latin.GetString([IO.File]::ReadAllBytes($path)).Replace("`r", '')
    $got = [BitConverter]::ToString($sha.ComputeHash($latin.GetBytes($text))).Replace('-', '').ToLower()
    if ($got -eq $want) { continue }
    if ($SecurityFiles[$rel] -eq $got) { $updated += $rel } else { $bad += "different  $rel" }
  }
  foreach ($dir in 'app', 'components', 'hooks', 'lib', 'types', 'prisma\migrations') {
    if (-not [IO.Directory]::Exists("$App\$dir")) { continue }
    foreach ($file in [IO.Directory]::GetFiles("$App\$dir", '*', 'AllDirectories')) {
      $rel = $file.Substring($App.TrimEnd('\').Length + 1).Replace('\', '/')
      if (-not $known.ContainsKey($rel)) { $bad += "extra      $rel" }
    }
  }
  if ($updated.Count -eq 1) { $bad += "only one of package.json and package-lock.json is from $SecuritySha ($updated)" }
  if ($bad.Count) { $bad | Select-Object -First 30 | ForEach-Object { Write-Host "  $_" }; Stop-Check "$($bad.Count) file(s) differ from $($LiveSha.Substring(0,7))." }
  Write-Host "$($known.Count) release files match $(if ($updated.Count) { $SecuritySha } else { $LiveSha })."
  if (-not $updated.Count) { Write-Warning "The live version still has the older Next.js. Build both fallbacks as ROLLBACK.md says, on $SecuritySha." }
  $build = Get-Item -LiteralPath "$App\.next\BUILD_ID" -ErrorAction SilentlyContinue
  if (-not $build) { Stop-Check 'no .next\BUILD_ID in the working directory.' }
  if ($build.LastWriteTime -gt $started) { Stop-Check "the build ($($build.LastWriteTime)) is newer than the running process, so another build is running." }
  Write-Host "Build $((Get-Content -LiteralPath $build.FullName -Raw).Trim()), written $($build.LastWriteTime), before the process started."
  if (Test-Path -LiteralPath "$App\backups") { Write-Warning 'This directory has a backups folder. Check it for the old database dump; do not copy it to the new release.' }

  Write-Step '3. Database server the running process uses'
  function Get-DbConnection {
    Invoke-RestMethod "http://localhost:$Port/api/health" -TimeoutSec 15 | Out-Null   # makes the app use its connection
    $pg = @(Get-Process postgres -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    $pgPorts = @(Get-NetTCPConnection -State Listen | Where-Object { $pg -contains [int]$_.OwningProcess } | Select-Object -ExpandProperty LocalPort -Unique)
    Get-NetTCPConnection -State Established | Where-Object { $tree -contains [int]$_.OwningProcess -and
      ($_.RemotePort -eq 5432 -or ($pgPorts -contains $_.RemotePort -and $_.RemoteAddress -in '127.0.0.1', '::1', $_.LocalAddress)) }
  }
  $server = @(Get-DbConnection | ForEach-Object { "$($_.RemoteAddress)|$($_.RemotePort)" } | Select-Object -Unique)
  if ($server.Count -ne 1) { Stop-Check "expected one PostgreSQL server in use, found $($server.Count): $($server -join ', ')" }
  $dbAddress, $dbPort = $server[0].Split('|')
  Write-Host "PostgreSQL at $dbAddress port $dbPort"
  if ($mms.hasDb) { Stop-Check 'PM2 itself supplies DATABASE_URL, so .env may not be what the app uses.' }
  foreach ($f in '.env.production.local', '.env.local', '.env.production') {
    if ((Test-Path -LiteralPath "$App\$f") -and (Select-String -LiteralPath "$App\$f" -Pattern '^\s*(export\s+)?DATABASE_URL\s*=' -Quiet)) { Stop-Check "$f also sets DATABASE_URL and overrides .env." }
  }

  Write-Step '4. Database target in .env'
  $line = @(Get-Content -LiteralPath "$App\.env" | Where-Object { $_ -match '^\s*DATABASE_URL\s*=' })
  if ($line.Count -ne 1) { Stop-Check "expected one DATABASE_URL line in .env, found $($line.Count)." }
  $uri = $null
  if (-not [uri]::TryCreate(($line[0] -replace '^\s*DATABASE_URL\s*=\s*', '').Trim().Trim('"', "'"), 'Absolute', [ref]$uri)) { Stop-Check 'DATABASE_URL could not be read.' }
  $envPort = if ($uri.Port -gt 0) { $uri.Port } else { 5432 }
  $envDb = $uri.AbsolutePath.Trim('/')
  Write-Host "Host $($uri.DnsSafeHost), port $envPort, database $envDb"
  if ($envDb -cne $Database) { Stop-Check "the database is not $Database." }
  if ($envPort -ne [int]$dbPort) { Stop-Check 'the port is not the one the running process uses.' }
  if (@([Net.Dns]::GetHostAddresses($uri.DnsSafeHost) | ForEach-Object { $_.IPAddressToString }) -notcontains $dbAddress) { Stop-Check 'the host is not the one the running process uses.' }

  $Psql = Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\psql.exe' -ErrorAction SilentlyContinue |
    Sort-Object { [int]($_.Directory.Parent.Name -replace '\D.*$', '') } | Select-Object -Last 1 -ExpandProperty FullName
  if (-not $Psql) { Stop-Check 'psql.exe not found under C:\Program Files\PostgreSQL.' }
  $user, $secret = $uri.UserInfo.Split(':', 2) | ForEach-Object { [uri]::UnescapeDataString($_) }
  $conn = @('-X', '-w', '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off', '-h', $uri.DnsSafeHost, '-p', $envPort, '-U', $user, '-d', $envDb)
  $env:PGPASSWORD = $secret
  $env:PGOPTIONS = '-c default_transaction_read_only=on'
  $env:PGCLIENTENCODING = 'UTF8'
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  function Get-Rows([string]$Sql) {
    $rows = & $Psql @conn -At -c $Sql
    if ($LASTEXITCODE -ne 0) { Stop-Check 'a database query failed.' }
    @($rows | Where-Object { $_ })
  }
  # The database server must see the running app's own connection in this database.
  $ports = @(Get-DbConnection | Select-Object -ExpandProperty LocalPort) -join ','
  if (-not $ports) { Stop-Check 'the app has no open database connection to compare.' }
  $check = @(Get-Rows "select current_database() || '|' || current_setting('transaction_read_only') || '|' || (select count(*) from pg_stat_activity where datname = current_database() and client_port in ($ports))")
  $name, $readOnly, $matches1 = $check[0].Split('|')
  if ($name -cne $Database -or $readOnly -ne 'on') { Stop-Check 'wrong database, or the session is not read-only.' }
  if ([int]$matches1 -lt 1) { Stop-Check "the running app is not connected to $Database on this server." }
  Write-Host "Confirmed: the running app is connected to $name. This session is read-only."

  Write-Step '5. Migrations'
  $release = @([IO.File]::ReadAllLines("$PSScriptRoot\release-migrations.txt") | Where-Object { $_ })
  $unfinished = @(Get-Rows 'select migration_name from _prisma_migrations where finished_at is null and rolled_back_at is null')
  $applied = @(Get-Rows 'select distinct migration_name from _prisma_migrations where finished_at is not null and rolled_back_at is null order by 1')
  $pending = @($release | Where-Object { $applied -cnotcontains $_ })
  $unknown = @($applied | Where-Object { $release -cnotcontains $_ })
  Write-Host "Applied: $($applied.Count) (expected 71). Release: $($release.Count). Pending: $($pending.Count)"
  $pending | ForEach-Object { Write-Host "  pending  $_" }
  $unknown | ForEach-Object { Write-Host "  applied but not in the release  $_" }
  $unfinished | ForEach-Object { Write-Host "  failed or unfinished  $_" }
  if ($unfinished.Count) { Stop-Check 'a migration is failed or unfinished.' }
  if ($unknown.Count) { Stop-Check 'the database has migrations this release does not contain.' }
  if (($pending -join '|') -cne ($ExpectedPending -join '|')) { Stop-Check "the pending list is not exactly the $($ExpectedPending.Count) expected migrations." }
  Write-Host "Exactly the $($ExpectedPending.Count) expected migrations are pending."

  foreach ($f in $SqlFiles) {
    Write-Step $f
    & $Psql @conn -f "$SqlDir\$f"
    if ($LASTEXITCODE -ne 0) { Stop-Check "$f failed." }
  }
  Write-Host "`nPREFLIGHT PASSED. Nothing was changed." -ForegroundColor Green
} catch {
  Write-Host "`n$($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Nothing was changed. Do not deploy until this is explained.' -ForegroundColor Red
  exit 1
} finally {
  Remove-Item Env:PGPASSWORD, Env:PGOPTIONS, Env:PGCLIENTENCODING -ErrorAction SilentlyContinue
  $secret = $null; $line = $null; $uri = $null
}
