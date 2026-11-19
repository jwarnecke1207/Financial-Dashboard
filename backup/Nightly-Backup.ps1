<#
  The nightly backup of the Bobcat dashboard. Set-Up-Nightly-Backup.ps1 copies this (and BackupLock.ps1) to
  %LOCALAPPDATA%\BobcatDashboardBackup and runs it every night. With the keys kept on this PC it:
    1. downloads the database zip (the database and every table as a spreadsheet, without the uploaded files) to this PC's own
       folder (not OneDrive), checks it (a real zip, with the database, and the server's own database check said ok), then LOCKS it
       into the backup folder as bobcat-dashboard-backup-<date>.zip.locked and deletes the unlocked download. Locked zips older than
       the days kept are deleted (always keeping the 3 newest).
    2. brings the "Locked files" folder up to date: only uploaded files (photos, videos, PDFs) that are new or changed come down,
       each locked the same way (<name>.locked). Files are never deleted here.
  Locked (the owner, 2026-11-19, the security check): the backup folder is in OneDrive, so only locked copies go there. The unlock key is
  made on this PC the first time (BackupLock.ps1); keep its recovery copy (Set-Up-Nightly-Backup.ps1 -ShowLockKey). To open a backup:
  backup\Unlock-Backup.ps1; azure\restore.ps1 takes a locked zip as it is.
  The unlocked zips and the "Files" folder from before the lock are left where they are (the owner: "keep them for now").
  Each run adds a line to backup-log.txt in the backup folder.
#>
param([string]$AppDir = "$env:LOCALAPPDATA\BobcatDashboardBackup")
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # the progress bar makes big downloads much slower in Windows PowerShell
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
. (Join-Path $PSScriptRoot 'BackupLock.ps1')

$cfg = Get-Content (Join-Path $AppDir 'config.json') -Raw | ConvertFrom-Json
$folder = $cfg.folder
New-Item -ItemType Directory -Force $folder | Out-Null
$logFile = Join-Path $folder 'backup-log.txt'
function Log($m) { $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm'), $m; Add-Content -Path $logFile -Value $line -Encoding UTF8; Write-Output $line }
# unlocked downloads wait here, on this PC only, until they're locked into the backup folder
$work = Join-Path $AppDir 'work'
New-Item -ItemType Directory -Force $work | Out-Null
Get-ChildItem $work -File | Remove-Item -Force -ErrorAction SilentlyContinue  # left over from a run that was cut off

$part = $null
try {
  $sec = (Get-Content (Join-Path $AppDir 'key.txt') -Raw).Trim() | ConvertTo-SecureString
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
  $lock = Get-LockKey -AppDir $AppDir -Create
  if ($lock.New) { Log 'NOTE    A new unlock key was made on this PC. Keep its recovery copy somewhere safe: run backup\Set-Up-Nightly-Backup.ps1 -ShowLockKey' }

  $name = 'bobcat-dashboard-backup-{0}.zip' -f (Get-Date -Format 'yyyy-MM-dd-HHmm')
  $part = Join-Path $work ($name + '.partial')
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

  $dest = Join-Path $folder ($name + '.locked')
  Lock-BackupFile $part $dest $lock.Key
  $size = (Get-Item $part).Length
  Remove-Item $part -Force; $part = $null
  $tables = @($m.tables.PSObject.Properties).Count
  $rows = 0; foreach ($p in $m.tables.PSObject.Properties) { $rows += [int64]$p.Value }

  # keep the days asked for, and always the 3 newest (locked zips only: the unlocked ones from before are the owner's to decide)
  $cut = (Get-Date).AddDays(-[int]$cfg.keepDays)
  Get-ChildItem $folder -Filter 'bobcat-dashboard-backup-*.zip.locked' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 3 |
    Where-Object { $_.LastWriteTime -lt $cut } | Remove-Item -Force
  Get-ChildItem $folder -Filter '*.partial' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-3) } | Remove-Item -Force

  # the uploaded files: only new or changed ones come down, each locked into "Locked files"
  $filesDir = Join-Path $folder 'Locked files'
  $list = Invoke-RestMethod -Uri ($cfg.site + '/backup/files') -Headers @{ 'X-Backup-Key' = $key } -TimeoutSec 600
  $got = 0; $gotBytes = 0; $failed = 0
  $tmp = Join-Path $work 'file.download'
  foreach ($f in $list.files) {
    $dest = Join-Path $filesDir (($f.rel -replace '/', '\') + '.locked')
    # the same size AND locked after the server's file last changed: nothing new (the check-up, 2026-11-17: compare the time too)
    if (Test-Path -LiteralPath $dest) {
      $have = Get-Item -LiteralPath $dest
      $changed = if ($f.mtime) { [DateTimeOffset]::FromUnixTimeMilliseconds([int64]$f.mtime).UtcDateTime } else { [datetime]::MinValue }
      if ($have.Length -eq (Get-LockedSize ([int64]$f.size)) -and $have.LastWriteTimeUtc -ge $changed) { continue }
    }
    try {
      Invoke-WebRequest -Uri ($cfg.site + '/backup/file?rel=' + [uri]::EscapeDataString($f.rel)) -Headers @{ 'X-Backup-Key' = $key } -OutFile $tmp -UseBasicParsing -TimeoutSec 3600
      Lock-BackupFile $tmp $dest $lock.Key; $got++; $gotBytes += [int64]$f.size
    } catch { $failed++; Remove-Item -LiteralPath ($dest + '.partial') -Force -ErrorAction SilentlyContinue }
    finally { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
  $key = $null; $lock = $null

  Log ('OK      {0}  {1:N0} MB  {2} tables, {3:N0} rows; files: {4:N0} on the server, {5:N0} new or changed ({6:N0} MB){7}; locked' -f ($name + '.locked'), ($size / 1MB), $tables, $rows, $list.count, $got, ($gotBytes / 1MB), $(if ($failed) { ", $failed couldn't be copied (tried again next time)" } else { '' }))
  exit 0
} catch {
  $msg = $_.Exception.Message
  $resp = $_.Exception.Response
  if ($resp) { try { $sr = New-Object IO.StreamReader($resp.GetResponseStream()); $t = $sr.ReadToEnd(); if ($t) { $msg = "$msg $t" } } catch {} }
  if ($part -and (Test-Path $part)) { Remove-Item $part -Force -ErrorAction SilentlyContinue }
  Log "FAILED  $msg"
  exit 1
}
