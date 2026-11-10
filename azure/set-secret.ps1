<#
  Sets one of the dashboard's settings on the Azure VM (the Azure version of Railway -> Variables). Run it yourself:
      powershell -ExecutionPolicy Bypass -File .\azure\set-secret.ps1 INBOX_APP_PASSWORD
  It asks for the value with the typing hidden and sends it straight to the VM over SSH (never in a command line or a file
  on this PC), then restarts the dashboard. Names: BACKUP_KEY, INBOX_EMAIL, INBOX_APP_PASSWORD, ANTHROPIC_API_KEY, ...
      -FromBackupSetup   for BACKUP_KEY: uses the key the nightly backup setup already keeps on this PC, so nothing is typed
      -Remove            takes the setting out
#>
param([Parameter(Mandatory = $true)][string]$Name, [switch]$FromBackupSetup, [switch]$Remove)
$ErrorActionPreference = 'Continue'  # not Stop: Windows PowerShell turns ssh's harmless warnings into errors; each step checks its own result
if ($Name -notmatch '^[A-Z0-9_]+$') { throw 'Setting names are capitals, digits and _' }
$c = Get-Content (Join-Path $PSScriptRoot 'vm.json') -Raw -ErrorAction Stop | ConvertFrom-Json
$key = $c.sshKey -replace '^~', $HOME
$sshOpt = @('-i', $key, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15', "$($c.adminUser)@$($c.host)")
if ($Remove) { & ssh @sshOpt "sudo bobcat-setenv $Name --remove"; return }

if ($FromBackupSetup) {
  $f = Join-Path $env:LOCALAPPDATA 'BobcatDashboardBackup\key.txt'
  if (-not (Test-Path $f)) { throw 'The nightly backup is not set up on this PC yet (backup\Set-Up-Nightly-Backup.ps1).' }
  $sec = (Get-Content $f -Raw).Trim() | ConvertTo-SecureString
} else { $sec = Read-Host "Value for $Name" -AsSecureString }
$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try { $v = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
if (-not $v) { throw 'No value given' }
$OutputEncoding = New-Object System.Text.UTF8Encoding $false
$v | & ssh @sshOpt "sudo bobcat-setenv $Name"
$v = $null
if ($LASTEXITCODE) { throw 'Setting it failed' }
