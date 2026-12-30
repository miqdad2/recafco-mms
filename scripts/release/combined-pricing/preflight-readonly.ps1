# RECAFCO MMS - what production runs now, before a release (READ ONLY).
#
# Reports, from the server itself: the folder PM2 runs, the folder it would
# start after a restart, the version in that folder, the database the running
# app uses and its migration history. Nothing is taken for granted. It stops if
#  - PM2 would restart another folder than the one running,
#  - the folder is not exactly one known version (known-versions.txt), or not
#    the version or migration count expected below,
#  - the running app uses another database than .env names,
#  - the migration history is unfinished, was changed, or does not fit the live
#    version or this release.
#
# Run it from the downloaded release folder, never from the live folder, as the
# Windows account that owns PM2:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\release\combined-pricing\preflight-readonly.ps1
#
# It never starts, stops or changes a program, file or database, and never
# prints a password. The expected 9783356 with 78 applied migrations comes from
# the 28 December deployment conversation and is not a verified state. If
# production has changed since, find out why first; only then name the new
# values with -ReportedVersion and -ReportedMigrations.
param(
  [string]$ProcessName = 'recafco-mms',
  [int]$Port = 3100,
  [string]$Database = 'recafco_maintenance',
  [string]$ReportedVersion = '9783356',
  [int]$ReportedMigrations = 78
)
$ErrorActionPreference = 'Stop'
$ReleaseRoot = [IO.Path]::GetFullPath("$PSScriptRoot\..\..\..")
$SqlDir = [IO.Path]::GetFullPath("$PSScriptRoot\..\..\sql")
$SqlFiles = 'priced-requests-awaiting-receipt.sql', 'verify-price-manager-access.sql', 'unit-cost-corrections-preflight.sql', 'unlisted-issues-readonly.sql'
$Problems = New-Object Collections.Generic.List[string]
function Stop-Check([string]$Why) { throw "STOPPED: $Why" }
function Add-Problem([string]$Why) { $Problems.Add($Why); Write-Host "  MISMATCH: $Why" -ForegroundColor Red }
function Write-Step([string]$Text) { Write-Host "`n== $Text" -ForegroundColor Cyan }

try {
  foreach ($f in @("$PSScriptRoot\known-versions.txt", "$PSScriptRoot\release-migrations.txt") + @($SqlFiles | ForEach-Object { "$SqlDir\$_" })) {
    if (-not (Test-Path -LiteralPath $f)) { Stop-Check "$f is missing. Run this script from the complete release folder." }
  }
  $release = @([IO.File]::ReadAllLines("$PSScriptRoot\release-migrations.txt") | Where-Object { $_ })
  $here = @(Get-ChildItem -LiteralPath "$ReleaseRoot\prisma\migrations" -Directory | Select-Object -ExpandProperty Name) -join '|'
  if ($here -cne ($release -join '|')) { Stop-Check 'the migrations in this release folder are not the expected list.' }

  Write-Step '1. PM2: running now'
  # pm2 starts a new daemon when none is running for this account, so check first.
  $pm2Home = if ($env:PM2_HOME) { $env:PM2_HOME } else { Join-Path $env:USERPROFILE '.pm2' }
  $pidFile = Join-Path $pm2Home 'pm2.pid'
  if (-not (Test-Path -LiteralPath $pidFile)) { Stop-Check "no PM2 daemon in $pm2Home. Use the Windows account that owns PM2." }
  $daemonId = [int](Get-Content -LiteralPath $pidFile -Raw)
  $daemon = Get-Process -Id $daemonId -ErrorAction SilentlyContinue
  if (-not $daemon -or $daemon.ProcessName -ne 'node') { Stop-Check "the PM2 daemon in $pm2Home is not running." }
  $pm2 = (Get-Command pm2.cmd -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $pm2) { Stop-Check 'pm2.cmd not found.' }
  # The PM2 list and dump contain secrets: node keeps only the fields named here.
  $pick = 'let s=[];process.stdin.on(''data'',d=>s.push(d)).on(''end'',()=>{s=Buffer.concat(s).toString();const a=JSON.parse(s.slice(Math.max(0,s.search(/\[(\{|\])/))));' +
          'for(const p of a){const e=p.pm2_env||p;if((p.name||e.name)!==process.argv[1])continue;console.log(JSON.stringify({pid:p.pid||0,status:e.status||'''',cwd:e.pm_cwd||'''',script:e.pm_exec_path||'''',args:[].concat(e.args||[]).join('' ''),mode:e.exec_mode||'''',hasDb:!!(e.DATABASE_URL||(e.env||{}).DATABASE_URL)}))}})'
  function Get-Entries($Lines) {
    $out = $Lines | & node -e $pick $ProcessName
    if ($LASTEXITCODE -ne 0) { Stop-Check 'the PM2 data could not be read.' }
    @($out | Where-Object { $_ } | ForEach-Object { $_ | ConvertFrom-Json })
  }
  $live = @(Get-Entries (& $pm2 jlist))
  if ($live.Count -ne 1) { Stop-Check "expected one PM2 process named $ProcessName, found $($live.Count)." }
  $mms = $live[0]
  if ($mms.status -ne 'online') { Stop-Check "$ProcessName is $($mms.status), not online." }
  if (-not (Test-Path -LiteralPath $mms.cwd)) { Stop-Check "its working directory does not exist: $($mms.cwd)" }
  $App = (Resolve-Path -LiteralPath $mms.cwd).ProviderPath
  $started = (Get-Process -Id $mms.pid).StartTime
  Write-Host "Folder:  $App`nScript:  $($mms.script)`nOptions: $($mms.args)`nProcess $($mms.pid), started $started"

  $all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId)
  $tree = @([int]$mms.pid)
  for ($i = 0; $i -lt $tree.Count; $i++) {
    foreach ($p in $all) { if ($p.ParentProcessId -eq $tree[$i] -and $tree -notcontains [int]$p.ProcessId) { $tree += [int]$p.ProcessId } }
  }
  $owners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
  $okOwners = $tree; if ($mms.mode -eq 'cluster_mode') { $okOwners += $daemonId }
  if ($owners.Count -eq 0 -or @($owners | Where-Object { $okOwners -notcontains [int]$_ }).Count) { Stop-Check "port $Port is not served by $ProcessName." }
  Write-Host "Port $Port is served by this process."

  Write-Step '2. PM2: saved for the next restart of the server'
  $dump = Join-Path $pm2Home 'dump.pm2'
  if (-not (Test-Path -LiteralPath $dump)) { Add-Problem 'there is no saved PM2 list (dump.pm2). MMS would not start from PM2 after a restart.' }
  else {
    $saved = @(Get-Entries (Get-Content -LiteralPath $dump -Encoding UTF8))
    if ($saved.Count -ne 1) { Add-Problem "expected one saved entry named $ProcessName, found $($saved.Count)." }
    else {
      Write-Host "Folder:  $($saved[0].cwd)  (exists: $(Test-Path -LiteralPath $saved[0].cwd))`nScript:  $($saved[0].script)`nOptions: $($saved[0].args)`nWritten $((Get-Item -LiteralPath $dump).LastWriteTime)"
      $different = @('cwd', 'script', 'args' | Where-Object { "$($mms.$_)".TrimEnd('\') -ine "$($saved[0].$_)".TrimEnd('\') })
      if ($different.Count) { Add-Problem "after a restart PM2 would start something else than what runs now ($($different -join ', '))." } else { Write-Host 'Same as running now.' }
    }
  }

  Write-Step '3. Version in the running folder'
  $latin = [Text.Encoding]::GetEncoding(28591)
  $sha = [Security.Cryptography.SHA256]::Create()
  function Get-TextHash([string]$Path, [string]$Eol = '') {
    $text = $latin.GetString([IO.File]::ReadAllBytes($Path)).Replace("`r", '')
    if ($Eol) { $text = $text.Replace("`n", $Eol) }
    [BitConverter]::ToString($sha.ComputeHash($latin.GetBytes($text))).Replace('-', '').ToLower()
  }
  $commits = @{}; $rows = New-Object 'Collections.Generic.Dictionary[string,object]' ([StringComparer]::Ordinal)
  foreach ($row in [IO.File]::ReadAllLines("$PSScriptRoot\known-versions.txt")) {
    if ($row.StartsWith('# ')) { $commits[$row.Substring(2, 1)] = $row.Substring(4); continue }
    $want, $digits, $rel = $row.Split(' ', 3)
    if (-not $rows.ContainsKey($rel)) { $rows[$rel] = @{} }
    $rows[$rel][$want] = $digits
  }
  $names = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
  foreach ($rel in $rows.Keys) { if ([IO.File]::Exists([IO.Path]::Combine($App, $rel.Replace('/', '\')))) { [void]$names.Add($rel) } }
  foreach ($dir in 'app', 'components', 'hooks', 'lib', 'types', 'prisma\migrations') {
    if (-not [IO.Directory]::Exists("$App\$dir")) { continue }
    foreach ($file in [IO.Directory]::GetFiles("$App\$dir", '*', 'AllDirectories')) { [void]$names.Add($file.Substring($App.TrimEnd('\').Length + 1).Replace('\', '/')) }
  }
  $diff = @{}; foreach ($v in $commits.Keys) { $diff[$v] = New-Object Collections.Generic.List[string] }
  $sameAsRelease = $true
  foreach ($rel in $names) {
    $got = Get-TextHash ([IO.Path]::Combine($App, $rel.Replace('/', '\')))
    $digits = if ($rows.ContainsKey($rel) -and $rows[$rel].ContainsKey($got)) { $rows[$rel][$got] } else { '' }
    foreach ($v in $commits.Keys) { if ($digits.IndexOf($v) -lt 0) { $diff[$v].Add("different or extra  $rel") } }
    if ($sameAsRelease) {
      $mine = [IO.Path]::Combine($ReleaseRoot, $rel.Replace('/', '\'))
      $sameAsRelease = [IO.File]::Exists($mine) -and (Get-TextHash $mine) -eq $got
    }
  }
  foreach ($rel in $rows.Keys) { if (-not $names.Contains($rel)) { $all4 = -join $rows[$rel].Values; foreach ($v in $commits.Keys) { if ($all4.IndexOf($v) -ge 0) { $diff[$v].Add("missing  $rel") } } } }
  $exact = @($commits.Keys | Where-Object { $diff[$_].Count -eq 0 })
  $LiveVersion = $null
  if ($exact.Count -eq 1) {
    $LiveVersion = $commits[$exact[0]]
    Write-Host "Version: $LiveVersion ($($names.Count) files compared, all equal)"
    if (-not $LiveVersion.StartsWith($ReportedVersion)) { Add-Problem "$ReportedVersion was expected, but $($LiveVersion.Substring(0,7)) is running." }
  } elseif ($sameAsRelease) { Add-Problem 'this release is already running.' }
  else {
    $near = @($commits.Keys | Sort-Object { $diff[$_].Count })[0]
    Write-Host "Nearest known version: $($commits[$near]), $($diff[$near].Count) file(s) not equal:"
    $diff[$near] | Sort-Object | Select-Object -First 30 | ForEach-Object { Write-Host "  $_" }
    Add-Problem 'the running folder is not a known version.'
  }
  if (Test-Path -LiteralPath "$App\.git") {
    $head = & git -C $App rev-parse HEAD 2>$null
    if ($head) { Write-Host "Git in that folder names $head"; if ($LiveVersion -and $head -ne $LiveVersion) { Write-Warning 'Git names another commit than the files. The files decide what runs.' } }
  }
  $build = Get-Item -LiteralPath "$App\.next\BUILD_ID" -ErrorAction SilentlyContinue
  if (-not $build) { Add-Problem 'no .next\BUILD_ID in the running folder.' }
  else {
    Write-Host "Build $((Get-Content -LiteralPath $build.FullName -Raw).Trim()), written $($build.LastWriteTime)"
    if ($build.LastWriteTime -gt $started) { Add-Problem 'the build is newer than the running process, so another build is running.' }
    $newest = $names | ForEach-Object { [IO.File]::GetLastWriteTime([IO.Path]::Combine($App, $_.Replace('/', '\'))) } | Sort-Object | Select-Object -Last 1
    if ($newest -gt $build.LastWriteTime) { Write-Warning "A source file was written after the build ($newest). Confirm that the build was made from these files." }
  }
  if (Test-Path -LiteralPath "$App\backups") { Write-Warning 'This folder has a backups folder. Check it for the old database dump; do not copy it to the new release.' }

  Write-Step '4. Database server the running process uses'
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

  Write-Step '5. Database target in .env'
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

  Write-Step '6. Migration history'
  $unfinished = @(Get-Rows 'select migration_name from _prisma_migrations where finished_at is null and rolled_back_at is null')
  $history = @(Get-Rows "select migration_name || '|' || checksum || '|' || to_char(max(finished_at), 'YYYY-MM-DD HH24:MI') from _prisma_migrations where finished_at is not null and rolled_back_at is null group by migration_name, checksum order by 1")
  $applied = @($history | ForEach-Object { $_.Split('|')[0] } | Select-Object -Unique)
  $liveNames = @(Get-ChildItem -LiteralPath "$App\prisma\migrations" -Directory | Select-Object -ExpandProperty Name)
  $pending = @($release | Where-Object { $applied -cnotcontains $_ })
  Write-Host "Applied: $($applied.Count). In the running version: $($liveNames.Count). In this release: $($release.Count)."
  Write-Host 'Last three applied:'; $history | Select-Object -Last 3 | ForEach-Object { $n, $x, $at = $_.Split('|'); Write-Host "  $n  ($at)" }
  if ($applied.Count -ne $ReportedMigrations) { Add-Problem "$ReportedMigrations applied migrations were expected, the database has $($applied.Count)." }
  $unfinished | ForEach-Object { Add-Problem "failed or unfinished migration: $_" }
  $applied | Where-Object { $release -cnotcontains $_ } | ForEach-Object { Add-Problem "applied but not in this release: $_" }
  $applied | Where-Object { $liveNames -cnotcontains $_ } | ForEach-Object { Add-Problem "applied but not in the running version: $_" }
  $liveNames | Where-Object { $applied -cnotcontains $_ } | ForEach-Object { Add-Problem "in the running version but not applied: $_" }
  foreach ($h in $history) {
    $n, $sum, $x = $h.Split('|')
    $sql = "$ReleaseRoot\prisma\migrations\$n\migration.sql"
    if ((Test-Path -LiteralPath $sql) -and $sum -ne (Get-TextHash $sql) -and $sum -ne (Get-TextHash $sql "`r`n")) { Add-Problem "the applied text of $n is not the one in this release." }
  }
  if ($pending.Count) { Write-Host "This release would apply $($pending.Count) migration(s), in this order:"; $pending | ForEach-Object { Write-Host "  pending  $_" } }
  else { Write-Host 'This release needs no migration on this database.' }

  foreach ($f in $SqlFiles) {
    Write-Step $f
    & $Psql @conn -f "$SqlDir\$f"
    if ($LASTEXITCODE -ne 0) { Add-Problem "$f failed." }
  }
  if ($Problems.Count) { throw "STOPPED: $($Problems.Count) mismatch(es):`n - $($Problems -join "`n - ")" }
  Write-Host "`nPREFLIGHT PASSED. Running and restart folder: $App. Version: $LiveVersion. Database: $Database, $($applied.Count) migrations applied, $($pending.Count) pending. Nothing was changed." -ForegroundColor Green
} catch {
  Write-Host "`n$($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Nothing was changed. Do not deploy until this is explained.' -ForegroundColor Red
  exit 1
} finally {
  Remove-Item Env:PGPASSWORD, Env:PGOPTIONS, Env:PGCLIENTENCODING -ErrorAction SilentlyContinue
  $secret = $null; $line = $null; $uri = $null
}
