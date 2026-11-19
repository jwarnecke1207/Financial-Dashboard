<#
  Sets up the nightly backup of the Bobcat dashboard to this PC. Run it once, from the dashboard's project folder:

      powershell -ExecutionPolicy Bypass -File .\backup\Set-Up-Nightly-Backup.ps1

  It:
    1. picks the folder the backups go in (default: your OneDrive, "Bobcat Dashboard Backups")
    2. makes a new backup key and keeps it on this PC, locked to your Windows login (other logins on this PC can't read it)
    3. adds a Windows scheduled task, "Bobcat Dashboard Backup", that runs every night at 3:00 AM
       (if the PC is off or asleep then, it runs the next time you're signed in)
    4. makes the unlock key for the lock on the backups (BackupLock.ps1: everything is locked before it goes into the backup folder),
       kept on this PC the same way, and shows a recovery copy of it once: keep that somewhere safe (paper, a password manager)
    5. shows the backup key once and copies it. The server needs the same key as BACKUP_KEY:
         on this PC (it has the server's SSH key):  powershell -ExecutionPolicy Bypass -File .\azure\set-secret.ps1 BACKUP_KEY -FromBackupSetup
         from another PC: run azure\set-secret.ps1 BACKUP_KEY on the PC with the SSH key and paste the key

  Again later:
    -ShowKey     show (and copy) the key again
    -ShowLockKey show (and copy) the unlock key's recovery copy
    -NewKey      make a new key (then put the new one in BACKUP_KEY on the server; the old one stops working)
    -Folder      a different backup folder      -KeepDays   how many days of backups to keep (default 30)
    -Time        a different time, e.g. "11:30PM"
  To remove it: Unregister-ScheduledTask -TaskName "Bobcat Dashboard Backup"
#>
param(
  [string]$Folder,
  [int]$KeepDays = 30,
  [string]$Time = "3:00AM",
  [string]$Site = "https://bobcat-dashboard.southcentralus.cloudapp.azure.com",
  [switch]$ShowKey,
  [switch]$ShowLockKey,
  [switch]$NewKey,
  [switch]$SkipTask,
  [string]$AppDir = "$env:LOCALAPPDATA\BobcatDashboardBackup"
)
$ErrorActionPreference = 'Stop'
$TaskName = 'Bobcat Dashboard Backup'
New-Item -ItemType Directory -Force $AppDir | Out-Null
$keyFile = Join-Path $AppDir 'key.txt'; $cfgFile = Join-Path $AppDir 'config.json'

function Read-Key {
  $sec = (Get-Content $keyFile -Raw).Trim() | ConvertTo-SecureString
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
function Show-Key($key, $isNew) {
  try { Set-Clipboard -Value $key; $copied = ' (copied; paste it with Ctrl+V)' } catch { $copied = '' }
  Write-Host ''
  Write-Host "Backup key$copied" -ForegroundColor Cyan
  Write-Host "  $key"
  Write-Host ''
  if ($isNew) {
    Write-Host 'Next, give the server the same key:' -ForegroundColor Cyan
    Write-Host '  on this PC (the one with the server key):  powershell -ExecutionPolicy Bypass -File .\azure\set-secret.ps1 BACKUP_KEY -FromBackupSetup'
    Write-Host '  (from another PC: on the PC with the server key run  .\azure\set-secret.ps1 BACKUP_KEY  and paste the key)'
    Write-Host ''
    Write-Host 'Treat the key like a password: anyone with it can download the whole backup. Do not email it or save it in a file.'
  }
}

. (Join-Path $PSScriptRoot 'BackupLock.ps1')
function Show-LockKey([byte[]]$k) {
  $t = ConvertTo-LockText $k
  try { Set-Clipboard -Value $t; $copied = ' (copied; paste it with Ctrl+V)' } catch { $copied = '' }
  Write-Host ''
  Write-Host "Backup unlock key, recovery copy$copied" -ForegroundColor Cyan
  Write-Host "  $t"
  Write-Host ''
  Write-Host 'Keep it somewhere safe and away from this PC (on paper in the office safe, or in a password manager).' -ForegroundColor Cyan
  Write-Host 'The backups in OneDrive are locked with it: if this PC is lost and this copy is too, they can never be opened.'
  Write-Host 'Do not email it or save it in a file next to the backups.'
}
if ($ShowLockKey) {
  $lk = Get-LockKey -AppDir $AppDir -Create
  Show-LockKey $lk.Key; return
}

if ($ShowKey) {
  if (-not (Test-Path $keyFile)) { throw "There's no key on this PC yet. Run this script without -ShowKey first." }
  Show-Key (Read-Key) $false; return
}

# the folder
$old = if (Test-Path $cfgFile) { Get-Content $cfgFile -Raw | ConvertFrom-Json } else { $null }
if (-not $Folder) {
  $base = if ($env:OneDriveCommercial) { $env:OneDriveCommercial } elseif ($env:OneDrive) { $env:OneDrive } else { [Environment]::GetFolderPath('MyDocuments') }
  $def = if ($old) { $old.folder } else { Join-Path $base 'Bobcat Dashboard Backups' }
  $ans = Read-Host "Folder for the backups [$def]"
  $Folder = if ($ans.Trim()) { $ans.Trim().Trim('"') } else { $def }
}
New-Item -ItemType Directory -Force $Folder | Out-Null

# the key: 32 random bytes, kept encrypted to this Windows login
$isNew = $NewKey -or -not (Test-Path $keyFile)
if ($isNew) {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $key = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  ConvertTo-SecureString $key -AsPlainText -Force | ConvertFrom-SecureString | Set-Content $keyFile
} else { $key = Read-Key }

@{ site = $Site.TrimEnd('/'); folder = $Folder; keepDays = $KeepDays } | ConvertTo-Json | Set-Content $cfgFile -Encoding UTF8
Copy-Item (Join-Path $PSScriptRoot 'Nightly-Backup.ps1') (Join-Path $AppDir 'Nightly-Backup.ps1') -Force
Copy-Item (Join-Path $PSScriptRoot 'BackupLock.ps1') (Join-Path $AppDir 'BackupLock.ps1') -Force
$lk = Get-LockKey -AppDir $AppDir -Create

if (-not $SkipTask) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$AppDir\Nightly-Backup.ps1`""
  $trigger = New-ScheduledTaskTrigger -Daily -At $Time
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force `
    -Description "Downloads a backup of the Bobcat dashboard (database and spreadsheets, kept $KeepDays days) to $Folder, and keeps its Files folder up to date with the uploaded files." | Out-Null
}

Write-Host ''
Write-Host 'Nightly backup is set up.' -ForegroundColor Green
Write-Host "  Folder:  $Folder"
Write-Host "  When:    every night at $Time (or the next time you're signed in), keeping $KeepDays days of database zips"
Write-Host "  Files:   $(Join-Path $Folder 'Locked files') (the first run copies every uploaded file, several GB; after that only new ones)"
Write-Host "  Locked:  everything in the folder is locked; open a backup with backup\Unlock-Backup.ps1"
Write-Host "  Log:     $(Join-Path $Folder 'backup-log.txt')"
Show-Key $key $isNew
if ($lk.New) { Show-LockKey $lk.Key } else { Write-Host 'The unlock key was already made; -ShowLockKey shows its recovery copy again.' }
Write-Host ''
Write-Host 'Once the server has the key, try one now (the first one copies every file, so it can take a while):' -ForegroundColor Cyan
Write-Host "  Start-ScheduledTask -TaskName '$TaskName'"
Write-Host '  then check backup-log.txt, or the Backups page in the dashboard.'
