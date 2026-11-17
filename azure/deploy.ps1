<#
  Puts the current dashboard on the Azure VM (the Azure version of "railway up"). From the project folder:
      powershell -ExecutionPolicy Bypass -File .\azure\deploy.ps1
  Copies the code (never the local data, logins files or node_modules), builds the same Docker image Railway builds,
  restarts the dashboard, and checks it answers. The data on the VM (/srv/bobcat/data) is never touched.
  -SkipTests: leave out the access and Money tests (the owner, 2026-11-12: not for a change like renaming a menu item). Run them
  for anything that touches who sees what: pages, data, logins, the server's routes.
#>
param([switch]$SkipTests)
$ErrorActionPreference = 'Continue'  # not Stop: Windows PowerShell turns ssh's harmless warnings into errors; each step checks its own result
$root = Split-Path $PSScriptRoot -Parent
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

# Caddy serves every address in vm.json (the Azure name, and the company address once it's pointed here)
$sites = ($c.addresses | ForEach-Object { $_ }) -join ', '
@"
# Made by deploy.ps1 from vm.json "addresses". Caddy gets and renews the HTTPS certificates itself.
$sites {
	encode gzip
	reverse_proxy app:4000
}
"@ | Set-Content (Join-Path $PSScriptRoot 'Caddyfile') -Encoding ASCII

# The access and Money tests first (server/test/access.test.ts, on a made-up company, never real data): if any login can see what it
# shouldn't (another company, another area's or person's time, dollar amounts without the Money tag), nothing is deployed.
if ($SkipTests) { Write-Host 'Access and Money tests skipped (-SkipTests).' } else {
  Write-Host 'Running the access and Money tests (about a minute and a half)...'
  Push-Location (Join-Path $root 'server')
  try { & npm run -s test:access | Out-Host; $testRc = $LASTEXITCODE } finally { Pop-Location }
  if ($testRc) { throw 'The access and Money tests failed (see above), so nothing was deployed.' }
}

$tar = Join-Path $env:TEMP 'bobcat-deploy.tgz'
Push-Location $root
try {
  & tar -czf $tar --exclude=server/node_modules --exclude=server/data --exclude=server/dist --exclude='*.xlsx' --exclude='*.db' --exclude='*.db-*' `
    Dockerfile .dockerignore server azure/compose.yaml azure/Caddyfile
  if ($LASTEXITCODE) { throw 'Packing the code failed' }
} finally { Pop-Location }
Write-Host ("Code packed: {0:N1} MB" -f ((Get-Item $tar).Length / 1MB))

& scp @sshOpt $tar "${target}:/tmp/bobcat-deploy.tgz"
if ($LASTEXITCODE) { throw 'Copying to the VM failed (if the office internet address changed, run allow-my-ip.ps1)' }
$remote = @'
set -e
cd /srv/bobcat
# a copy of the database before the new version starts (its start-up changes run on live data; the check-up, 2026-11-17). The last 5
# are kept in /srv/bobcat/predeploy. To go back: azure/restore.ps1 with a backup, or ask Claude to put a pre-deploy copy back.
mkdir -p predeploy
if [ -f data/timeentry.db ]; then
  copy="predeploy/timeentry-$(date +%Y-%m-%d-%H%M%S).db"
  sqlite3 data/timeentry.db ".backup '$copy'"
  [ "$(sqlite3 "$copy" 'PRAGMA quick_check' | head -1)" = ok ] || { echo "The database copy before the deploy didn't check out; nothing was deployed"; exit 1; }
  echo "Database copied first: /srv/bobcat/$copy ($(du -h "$copy" | cut -f1))"
  ls -1t predeploy/timeentry-*.db | tail -n +6 | xargs -r rm -f
fi
rm -rf app.new && mkdir app.new && tar -xzf /tmp/bobcat-deploy.tgz -C app.new
rm -rf app.old && { [ -d app ] && mv app app.old || true; } && mv app.new app
cd app
docker compose -f azure/compose.yaml up -d --build --remove-orphans
docker image prune -f >/dev/null
for i in $(seq 1 40); do
  s=$(docker inspect -f '{{.State.Health.Status}}' $(docker compose -f azure/compose.yaml ps -q app) 2>/dev/null || true)
  [ "$s" = healthy ] && { echo "Dashboard is up"; exit 0; }
  sleep 3
done
echo "The dashboard didn't come up; last log lines:"; docker compose -f azure/compose.yaml logs --tail 30 app; exit 1
'@
$rc = Invoke-Remote $remote
if ($rc) { throw 'Deploy failed (see above)' }
Remove-Item $tar -Force
foreach ($a in $c.addresses) {
  try { $h = Invoke-RestMethod -Uri "https://$a/health" -TimeoutSec 60 -UseBasicParsing; Write-Host "https://$a/health -> ok=$($h.ok)" -ForegroundColor Green }
  catch { Write-Host "https://$a not answering yet ($($_.Exception.Message)). A new address can take a minute for its HTTPS certificate." -ForegroundColor Yellow }
}
