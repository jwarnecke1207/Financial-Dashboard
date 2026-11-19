<#
  Opens locked nightly backups (BackupLock.ps1): a locked database zip, one locked file, or a whole "Locked files" folder.
  From the dashboard's project folder:
      powershell -ExecutionPolicy Bypass -File .\backup\Unlock-Backup.ps1 "C:\...\bobcat-dashboard-backup-2026-11-20-0300.zip.locked"
      powershell -ExecutionPolicy Bypass -File .\backup\Unlock-Backup.ps1 "C:\...\Locked files" -To "C:\Restore\Files"
  On the backup PC (signed in as the person who set it up) it uses the unlock key kept there. On any other PC, add -RecoveryKey and type
  the recovery copy when asked (it isn't shown or saved).
  The unlocked copy goes next to the locked one (without .locked) unless -To says where. Keep unlocked copies out of OneDrive and
  delete them when done: they have everyone's names, hours and pay settings.
#>
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$To,
  [switch]$RecoveryKey,
  [string]$AppDir = "$env:LOCALAPPDATA\BobcatDashboardBackup"
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'BackupLock.ps1')

if ($RecoveryKey) {
  $sec = Read-Host 'The backup unlock key (recovery copy)' -AsSecureString
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { $key = ConvertFrom-LockText ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
} else {
  $k = Get-LockKey -AppDir $AppDir
  if (-not $k) { throw "There's no unlock key on this PC for this Windows login. Run this again with -RecoveryKey and type the recovery copy." }
  $key = $k.Key
}

$src = (Resolve-Path -LiteralPath $Path).Path
if (Test-Path -LiteralPath $src -PathType Container) {
  $dest = if ($To) { $To } else { $src.TrimEnd('\') + ' (unlocked)' }
  $all = @(Get-ChildItem -LiteralPath $src -Recurse -File -Filter '*.locked'); $n = 0
  foreach ($f in $all) {
    $rel = $f.FullName.Substring($src.TrimEnd('\').Length + 1)
    Unlock-BackupFile $f.FullName (Join-Path $dest ($rel -replace '\.locked$', '')) $key; $n++
    if ($n % 100 -eq 0) { Write-Host "  $n of $($all.Count)..." }
  }
  Write-Host "Unlocked $n file(s) into $dest" -ForegroundColor Green
} else {
  # -To: a folder (one that's there, or a new name without an ending like .zip), else the file's own new name
  $toFolder = $To -and ((Test-Path -LiteralPath $To -PathType Container) -or -not [IO.Path]::GetExtension($To))
  $dest = if ($toFolder) { Join-Path $To ((Split-Path $src -Leaf) -replace '\.locked$', '') } elseif ($To) { $To } else { $src -replace '\.locked$', '' }
  if ($dest -eq $src) { $dest = $src + '.unlocked' }
  Unlock-BackupFile $src $dest $key
  Write-Host "Unlocked into $dest" -ForegroundColor Green
}
$key = $null
