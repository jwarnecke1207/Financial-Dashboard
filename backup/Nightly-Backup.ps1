<#
  The nightly backup of the Bobcat dashboard. Set-Up-Nightly-Backup.ps1 copies this to %LOCALAPPDATA%\BobcatDashboardBackup
  and runs it every night. With the key kept on this PC it:
    1. downloads the database zip (the database and every table as a spreadsheet, without the uploaded files), checks it (a real
       zip, with the database, and the server's own database check said ok), keeps it, and deletes zips older than the days kept
       (always keeping the 3 newest)
    2. brings the Files folder up to date: only uploaded files (photos, videos, PDFs) that are new or changed come down. Files are
       never deleted here, so a file removed on the dashboard stays in this copy.
  Each run adds a line to backup-log.txt in the backup folder.
#>
param([string]$AppDir = "$env:LOCALAPPDATA\BobcatDashboardBackup")
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # the progress bar makes big downloads much slower in Windows PowerShell
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$cfg = Get-Content (Join-Path $AppDir 'config.json') -Raw | ConvertFrom-Json
$folder = $cfg.folder
New-Item -ItemType Directory -Force $folder | Out-Null
$logFile = Join-Path $folder 'backup-log.txt'
function Log($m) { $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm'), $m; Add-Content -Path $logFile -Value $line -Encoding UTF8; Write-Output $line }

$part = $null
try {
  $sec = (Get-Content (Join-Path $AppDir 'key.txt') -Raw).Trim() | ConvertTo-SecureString
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }

  $name = 'bobcat-dashboard-backup-{0}.zip' -f (Get-Date -Format 'yyyy-MM-dd-HHmm')
  $part = Join-Path $folder ($name + '.partial')
  Invoke-WebRequest -Uri ($cfg.site + '/backup/download?files=0') -Headers @{ 'X-Backup-Key' = $key } -OutFile $part -UseBasicParsing -TimeoutSec 3600

  # check it before keeping it
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead($part)
  try {
    if (-not $zip.GetEntry('database/timeentry.db')) { throw 'the zip came without the database' }
    $me = $zip.GetEntry('manifest.json'); if (-not $me) { throw 'the zip came without its manifest' }
    $r = New-Object IO.StreamReader($me.Open()); try { $m = $r.ReadToEnd() | ConvertFrom-Json } finally { $r.Close() }
  } finally { $zip.Dispose() }
  if ($m.databaseCheck -ne 'ok') { throw "the server's database check said: $($m.databaseCheck)" }

  $dest = Join-Path $folder $name
  Move-Item $part $dest -Force; $part = $null
  $size = (Get-Item $dest).Length
  $tables = @($m.tables.PSObject.Properties).Count
  $rows = 0; foreach ($p in $m.tables.PSObject.Properties) { $rows += [int64]$p.Value }

  # keep the days asked for, and always the 3 newest
  $cut = (Get-Date).AddDays(-[int]$cfg.keepDays)
  Get-ChildItem $folder -Filter 'bobcat-dashboard-backup-*.zip' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 3 |
    Where-Object { $_.LastWriteTime -lt $cut } | Remove-Item -Force
  Get-ChildItem $folder -Filter '*.partial' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-3) } | Remove-Item -Force

  # the uploaded files: only new or changed ones come down (by size), each to a .partial first
  $filesDir = Join-Path $folder 'Files'
  $list = Invoke-RestMethod -Uri ($cfg.site + '/backup/files') -Headers @{ 'X-Backup-Key' = $key } -TimeoutSec 600
  $got = 0; $gotBytes = 0; $failed = 0
  foreach ($f in $list.files) {
    $dest = Join-Path $filesDir ($f.rel -replace '/', '\')
    # the same size AND copied after the server's file last changed: nothing new (the check-up, 2026-11-17: a bore log PDF rebuilt at the
    # same size was never copied again when only the size was compared)
    if (Test-Path -LiteralPath $dest) {
      $have = Get-Item -LiteralPath $dest
      $changed = if ($f.mtime) { [DateTimeOffset]::FromUnixTimeMilliseconds([int64]$f.mtime).UtcDateTime } else { [datetime]::MinValue }
      if ($have.Length -eq [int64]$f.size -and $have.LastWriteTimeUtc -ge $changed) { continue }
    }
    New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
    try {
      Invoke-WebRequest -Uri ($cfg.site + '/backup/file?rel=' + [uri]::EscapeDataString($f.rel)) -Headers @{ 'X-Backup-Key' = $key } -OutFile ($dest + '.partial') -UseBasicParsing -TimeoutSec 3600
      Move-Item -LiteralPath ($dest + '.partial') $dest -Force; $got++; $gotBytes += [int64]$f.size
    } catch { $failed++; Remove-Item -LiteralPath ($dest + '.partial') -Force -ErrorAction SilentlyContinue }
  }
  $key = $null

  Log ('OK      {0}  {1:N0} MB  {2} tables, {3:N0} rows; files: {4:N0} on the server, {5:N0} new or changed ({6:N0} MB){7}' -f $name, ($size / 1MB), $tables, $rows, $list.count, $got, ($gotBytes / 1MB), $(if ($failed) { ", $failed couldn't be copied (tried again tomorrow)" } else { '' }))
  exit 0
} catch {
  $msg = $_.Exception.Message
  $resp = $_.Exception.Response
  if ($resp) { try { $sr = New-Object IO.StreamReader($resp.GetResponseStream()); $t = $sr.ReadToEnd(); if ($t) { $msg = "$msg $t" } } catch {} }
  if ($part -and (Test-Path $part)) { Remove-Item $part -Force -ErrorAction SilentlyContinue }
  Log "FAILED  $msg"
  exit 1
}
