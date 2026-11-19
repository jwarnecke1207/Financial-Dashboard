<#
  Loads a backup zip (from the Backups page or the nightly copy) onto the Azure VM. From the project folder:
  A locked nightly zip (.zip.locked) and a "Locked files" folder are unlocked here first, into this PC's temp folder (backup\BackupLock.ps1:
  the unlock key on the backup PC, or add -RecoveryKey and type the recovery copy); the unlocked copies are deleted afterwards.
      powershell -ExecutionPolicy Bypass -File .\azure\restore.ps1 "C:\path\to\bobcat-dashboard-backup-....zip"
  Stops the dashboard, moves what's there now aside (kept in /srv/bobcat/restores, nothing is deleted), puts the backup's
  database and files in place, starts the dashboard, and shows the row counts next to the backup's own.
  Everyone has to sign in again afterwards (the VM signs logins with its own secret).
  The uploaded files (photos, PDFs, videos, 3D models; the check-up, 2026-11-17: a restore used to come back without them):
    - a zip from the Backups page with files in it: those files;
    - the nightly zip (database only): the server's own files are kept (copied back from the set-aside folder);
    - -Files "C:\...\Files": the nightly copy's Files folder on this PC is sent up instead (when the server's own are gone,
      e.g. a new VM), e.g.  .\azure\restore.ps1 "C:\...\bobcat-dashboard-backup-....zip" -Files "C:\...\Files"
#>
param([Parameter(Mandatory = $true)][string]$Zip, [string]$Files, [switch]$RecoveryKey)
$ErrorActionPreference = 'Continue'  # not Stop: Windows PowerShell turns ssh's harmless warnings into errors; each step checks its own result
if (-not (Test-Path $Zip)) { throw "No file at $Zip" }
# locked nightly backups: unlocked into this PC's temp folder first, deleted at the end
$unlocked = @()
if ($Zip -like '*.locked' -or ($Files -and @(Get-ChildItem -LiteralPath $Files -Recurse -File -Filter '*.locked' -ErrorAction SilentlyContinue | Select-Object -First 1).Count)) {
  . (Join-Path $PSScriptRoot '..\backup\BackupLock.ps1')
  if ($RecoveryKey) {
    $sec = Read-Host 'The backup unlock key (recovery copy)' -AsSecureString
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { $lockKey = ConvertFrom-LockText ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
  } else { $lk = Get-LockKey -AppDir "$env:LOCALAPPDATA\BobcatDashboardBackup"; if (-not $lk) { throw 'No unlock key on this PC for this Windows login: run again with -RecoveryKey' }; $lockKey = $lk.Key }
  if ($Zip -like '*.locked') { $plain = Join-Path $env:TEMP ('bobcat-restore-' + [guid]::NewGuid().ToString('N') + '.zip'); Write-Host 'Unlocking the backup...'; Unlock-BackupFile (Resolve-Path $Zip).Path $plain $lockKey; $Zip = $plain; $unlocked += $plain }
  if ($Files -and @(Get-ChildItem -LiteralPath $Files -Recurse -File -Filter '*.locked' | Select-Object -First 1).Count) {
    $src = (Resolve-Path $Files).Path.TrimEnd('\'); $plainDir = Join-Path $env:TEMP ('bobcat-restore-files-' + [guid]::NewGuid().ToString('N'))
    Write-Host 'Unlocking the files (this can take a while)...'
    foreach ($f in Get-ChildItem -LiteralPath $src -Recurse -File -Filter '*.locked') { Unlock-BackupFile $f.FullName (Join-Path $plainDir ($f.FullName.Substring($src.Length + 1) -replace '\.locked$', '')) $lockKey }
    $Files = $plainDir; $unlocked += $plainDir
  }
  $lockKey = $null
}
try {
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
# the PC's copy of the uploaded files, packed and sent up (only when asked for with -Files)
& ssh @sshOpt $target 'rm -f /tmp/bobcat-files.tgz' | Out-Null
if ($Files) {
  if (-not (Test-Path $Files -PathType Container)) { throw "No folder at $Files" }
  $tgz = Join-Path $env:TEMP 'bobcat-files.tgz'
  Write-Host "Packing the files in $Files ..."
  & tar -czf $tgz -C (Resolve-Path $Files).Path .
  if ($LASTEXITCODE) { throw 'Packing the files failed' }
  Write-Host ("Sending {0:N0} MB of files to the VM..." -f ((Get-Item $tgz).Length / 1MB))
  & scp @sshOpt $tgz "${target}:/tmp/bobcat-files.tgz"
  $rcf = $LASTEXITCODE; Remove-Item $tgz -Force -ErrorAction SilentlyContinue
  if ($rcf) { throw 'Copying the files to the VM failed' }
}
$remote = @'
set -e
cd /srv/bobcat
stamp=$(date +%Y-%m-%d-%H%M)
rm -rf /tmp/bobcat-restore && mkdir -p /tmp/bobcat-restore && unzip -q /tmp/bobcat-restore.zip -d /tmp/bobcat-restore
docker compose -f app/azure/compose.yaml stop app
sudo mv data "restores/data-before-$stamp"
sudo mkdir data
if [ -d /tmp/bobcat-restore/files ]; then
  sudo cp -a /tmp/bobcat-restore/files/. data/; echo "Files: the ones in the backup zip"
elif [ -f /tmp/bobcat-files.tgz ]; then
  sudo tar -xzf /tmp/bobcat-files.tgz -C data/; echo "Files: the ones sent up from the PC's Files folder"
else
  # the nightly zip has no files: keep the server's own (everything in the old data folder except the database)
  ( cd "restores/data-before-$stamp" && find . -mindepth 1 -maxdepth 1 ! -name 'timeentry.db*' -exec sudo cp -a {} /srv/bobcat/data/ \; )
  echo "Files: the zip has none, so the server's own were kept"
fi
sudo cp /tmp/bobcat-restore/database/timeentry.db data/timeentry.db
echo "Moved the old data aside to /srv/bobcat/restores/data-before-$stamp"
echo "time_entries on the VM now: $(sqlite3 data/timeentry.db 'SELECT COUNT(*) FROM time_entries')"
echo "users on the VM now:        $(sqlite3 data/timeentry.db 'SELECT COUNT(*) FROM users')"
echo "files on the VM now:        $(sudo find data -type f ! -name 'timeentry.db*' | wc -l)"
docker compose -f app/azure/compose.yaml start app
rm -rf /tmp/bobcat-restore /tmp/bobcat-restore.zip /tmp/bobcat-files.tgz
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
} finally { foreach ($u in $unlocked) { Remove-Item -LiteralPath $u -Recurse -Force -ErrorAction SilentlyContinue } }  # the unlocked copies
