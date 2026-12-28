# RECAFCO MMS - which folder PM2 runs now, and which one it would start after a
# restart of the server (READ ONLY). Changes nothing and prints no secrets:
# only the fields named below are read out of PM2.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\release\combined-pricing\pm2-check-readonly.ps1
#
# Run as the Windows account that owns PM2.
param([string]$ProcessName = 'recafco-mms', [int]$Port = 3100)
$ErrorActionPreference = 'Stop'
try {
  $pm2Home = if ($env:PM2_HOME) { $env:PM2_HOME } else { Join-Path $env:USERPROFILE '.pm2' }
  Write-Host "PM2 home: $pm2Home"
  # pm2 starts a new daemon when none is running for this account, so check first.
  $pidFile = Join-Path $pm2Home 'pm2.pid'
  if (-not (Test-Path -LiteralPath $pidFile)) { throw 'no PM2 daemon for this account. Use the Windows account that owns PM2.' }
  $daemon = Get-Process -Id ([int](Get-Content -LiteralPath $pidFile -Raw)) -ErrorAction SilentlyContinue
  if (-not $daemon -or $daemon.ProcessName -ne 'node') { throw 'the PM2 daemon of this account is not running.' }
  $pm2 = (Get-Command pm2.cmd -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $pm2) { throw 'pm2.cmd not found.' }

  # node keeps only these fields: the PM2 list and dump also contain passwords.
  $pick = 'let s=[];process.stdin.on(''data'',d=>s.push(d)).on(''end'',()=>{s=Buffer.concat(s).toString();const a=JSON.parse(s.slice(Math.max(0,s.search(/\[(\{|\])/))));' +
          'for(const p of a){const e=p.pm2_env||p;if((p.name||e.name)!==process.argv[1])continue;console.log(JSON.stringify({pid:p.pid||0,status:e.status||'''',cwd:e.pm_cwd||'''',script:e.pm_exec_path||'''',args:[].concat(e.args||[]).join('' '')}))}})'
  function Get-Entries($Lines) {
    $out = $Lines | & node -e $pick $ProcessName
    if ($LASTEXITCODE -ne 0) { throw 'the PM2 data could not be read.' }
    @($out | Where-Object { $_ } | ForEach-Object { $_ | ConvertFrom-Json })
  }
  function Show-Entry($Title, $e) {
    Write-Host "`n== $Title" -ForegroundColor Cyan
    Write-Host "Folder:  $($e.cwd)  (exists: $(Test-Path -LiteralPath $e.cwd))"
    Write-Host "Script:  $($e.script)`nOptions: $($e.args)"
  }

  $live = @(Get-Entries (& $pm2 jlist))
  if ($live.Count -ne 1) { throw "expected one running PM2 process named $ProcessName, found $($live.Count)." }
  Show-Entry '1. Running now' $live[0]
  Write-Host "Status:  $($live[0].status), process $($live[0].pid)"
  $owner = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
  Write-Host "Port $Port is served by process: $(if ($owner.Count) { $owner -join ', ' } else { 'none' })"

  $dump = Join-Path $pm2Home 'dump.pm2'
  if (-not (Test-Path -LiteralPath $dump)) { throw 'there is no saved PM2 list (dump.pm2). MMS would not start from PM2 after a restart.' }
  $saved = @(Get-Entries (Get-Content -LiteralPath $dump -Encoding UTF8))
  if ($saved.Count -ne 1) { throw "expected one saved entry named $ProcessName, found $($saved.Count)." }
  Show-Entry "2. Saved for the next restart (written $((Get-Item -LiteralPath $dump).LastWriteTime))" $saved[0]

  $different = @('cwd', 'script', 'args' | Where-Object { "$($live[0].$_)".TrimEnd('\') -ine "$($saved[0].$_)".TrimEnd('\') })
  if ($different.Count) { throw "the saved entry differs from the running one ($($different -join ', ')). After a restart PM2 would start something else." }
  Write-Host "`nSAME: the saved entry matches the running one. Nothing was changed." -ForegroundColor Green
} catch {
  Write-Host "`nSTOPPED: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Nothing was changed.' -ForegroundColor Red
  exit 1
}
