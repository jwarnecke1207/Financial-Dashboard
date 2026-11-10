<#
  Loads a backup zip (from the Backups page or the nightly copy) onto the Azure VM. From the project folder:
      powershell -ExecutionPolicy Bypass -File .\azure\restore.ps1 "C:\path\to\bobcat-dashboard-backup-....zip"
  Stops the dashboard, moves what's there now aside (kept in /srv/bobcat/restores, nothing is deleted), puts the backup's
  database and files in place, starts the dashboard, and shows the row counts next to the backup's own.
  Everyone has to sign in again afterwards (the VM signs logins with its own secret).
#>
param([Parameter(Mandatory = $true)][string]$Zip)
$ErrorActionPreference = 'Continue'  # not Stop: Windows PowerShell turns ssh's harmless warnings into errors; each step checks its own result
if (-not (Test-Path $Zip)) { throw "No file at $Zip" }
$c = Get-Content (Join-Path $PSScriptRoot 'vm.json') -Raw -ErrorAction Stop | ConvertFrom-Json
if (-not $c.host) { throw 'No VM yet: run create-vm.ps1 first.' }
$key = $c.sshKey -replace '^~', $HOME
$target = "$($c.adminUser)@$($c.host)"
$sshOpt = @('-i', $key, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15')
# send a bash script to the VM as a plain Linux file (Windows PowerShell would add a byte-order mark and CRLF line endings) and run it as root
function Invoke-Remote([string]$script) {
  $tmp = Join-Path $env:TEMP 'bobcat-remote.sh'
  [IO.File]::WriteAllText($tmp, ($script -replace "`r", ''), (New-Object System.Text.UTF8Encoding $false))
  & scp @sshOpt $tmp "${target}:/tmp/bobcat-remote.sh" | Out-Host; if ($LASTEXITCODE) { return $LASTEXITCODE }
  & ssh @sshOpt $target 'sudo bash /tmp/bobcat-remote.sh; rc=$?; rm -f /tmp/bobcat-remote.sh; exit $rc' | Out-Host  # shown, not returned
  $rc = $LASTEXITCODE
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  return $rc
}

# check the zip here first
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [IO.Compression.ZipFile]::OpenRead((Resolve-Path $Zip))
try {
  if (-not $z.GetEntry('database/timeentry.db')) { throw 'That zip has no database in it; is it a dashboard backup?' }
  $r = New-Object IO.StreamReader($z.GetEntry('manifest.json').Open()); try { $m = $r.ReadToEnd() | ConvertFrom-Json } finally { $r.Close() }
} finally { $z.Dispose() }
Write-Host "Backup made $($m.madeCentral) by $($m.by); database check: $($m.databaseCheck); time entries: $($m.tables.time_entries)"

Write-Host 'Copying the backup to the VM...'
& scp @sshOpt (Resolve-Path $Zip).Path "${target}:/tmp/bobcat-restore.zip"
if ($LASTEXITCODE) { throw 'Copying to the VM failed' }
$remote = @'
set -e
cd /srv/bobcat
stamp=$(date +%Y-%m-%d-%H%M)
rm -rf /tmp/bobcat-restore && mkdir -p /tmp/bobcat-restore && unzip -q /tmp/bobcat-restore.zip -d /tmp/bobcat-restore
docker compose -f app/azure/compose.yaml stop app
sudo mv data "restores/data-before-$stamp"
sudo mkdir data
[ -d /tmp/bobcat-restore/files ] && sudo cp -a /tmp/bobcat-restore/files/. data/
sudo cp /tmp/bobcat-restore/database/timeentry.db data/timeentry.db
echo "Moved the old data aside to /srv/bobcat/restores/data-before-$stamp"
echo "time_entries on the VM now: $(sqlite3 data/timeentry.db 'SELECT COUNT(*) FROM time_entries')"
echo "users on the VM now:        $(sqlite3 data/timeentry.db 'SELECT COUNT(*) FROM users')"
echo "files on the VM now:        $(sudo find data -type f ! -name 'timeentry.db*' | wc -l)"
docker compose -f app/azure/compose.yaml start app
rm -rf /tmp/bobcat-restore /tmp/bobcat-restore.zip
for i in $(seq 1 40); do
  s=$(docker inspect -f '{{.State.Health.Status}}' $(docker compose -f app/azure/compose.yaml ps -q app) 2>/dev/null || true)
  [ "$s" = healthy ] && { echo "Dashboard is up with the restored data"; exit 0; }
  sleep 3
done
echo "The dashboard didn't come up"; docker compose -f app/azure/compose.yaml logs --tail 30 app; exit 1
'@
$rc = Invoke-Remote $remote
if ($rc) { throw 'Restore failed (see above). The old data is in /srv/bobcat/restores.' }
Write-Host "The backup says: $($m.tables.time_entries) time entries, $($m.tables.users) users, $($m.files.count) files." -ForegroundColor Green
