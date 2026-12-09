<#
  Sets up a second PC (the owner's laptop, 2026-12-09: "i need to be able to update the dashboard from my laptop") so it can change,
  test and deploy the dashboard like the office desktop. Run it ON THE LAPTOP, in a normal (not admin) PowerShell window:
      powershell -ExecutionPolicy Bypass -File ".\setup-laptop.ps1"
  Safe to run again: each step skips what is already done.
  What it does:
    1. Installs Git and Node.js 24 if they're missing (winget).
    2. Gets the code from GitHub into C:\Code\bobcat-dashboard (NOT the OneDrive folder: two PCs working in one synced git folder breaks it).
       GitHub asks you to sign in the first time: that's you, in the browser window it opens.
    3. Sets up both GitHub copies (every push goes to both, like the desktop).
    4. Installs the server's packages and checks the code builds.
    5. Makes THIS laptop's own deploy key (~/.ssh/bobcat_azure). Never copy the desktop's key here.
       It shows the key's PUBLIC half (safe to share) and copies it to the clipboard: give it to Claude on the desktop
       (or add it in the Azure portal) so the server lets this laptop in.
    6. Copies Claude's notes about the project (if the "Laptop setup\claude-memory" folder is in OneDrive) so Claude here knows what
       Claude on the desktop knows.
  It never touches the live server, the live data, passwords or the Azure account.
#>
param([string]$Folder = 'C:\Code\bobcat-dashboard', [string]$MemoryFrom = '', [string]$GitHubUser = '')
# Each person signs in to GitHub as themselves (owner, 2026-12-09: "make it ask for their github name"). The owner (jwarnecke01) also
# pushes to the second copy as jwarnecke1207; anyone else pushes there as themselves, if they were given access to it.
$MainRepo = 'github.com/jwarnecke01/bobcat-dashboard.git'
$SecondRepo = 'github.com/jwarnecke1207/Financial-Dashboard.git'
$ErrorActionPreference = 'Continue'
function Step($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Have($cmd) { [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }
function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }

Step '1. Git and Node.js'
if (-not (Have git)) {
  winget install --id Git.Git -e --accept-source-agreements --accept-package-agreements
  Refresh-Path
}
$nodeMajor = if (Have node) { [int]((node --version) -replace '^v(\d+).*', '$1') } else { 0 }
if ($nodeMajor -ne 24) {
  if ($nodeMajor) { Write-Host "Node.js $nodeMajor is here; the dashboard runs on Node.js 24, so installing that." -ForegroundColor Yellow }
  winget install --id OpenJS.NodeJS.24 -e --accept-source-agreements --accept-package-agreements
  Refresh-Path
}
if (-not (Have git) -or -not (Have node)) { throw 'Git or Node.js did not install. Close this window, open a new PowerShell window and run this again.' }
Write-Host "Git: $(git --version)   Node.js: $(node --version)" -ForegroundColor Green
if (-not (Have ssh) -or -not (Have tar)) { throw 'ssh or tar is missing (they come with Windows 10/11). Settings > System > Optional features > add "OpenSSH Client".' }

Step '2. The code'
while (-not ($GitHubUser -match '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$')) {
  $GitHubUser = (Read-Host 'Your GitHub username (the name you sign in to github.com with)').Trim()
}
$owner = $GitHubUser -eq 'jwarnecke01'
$mainUrl = "https://$GitHubUser@$MainRepo"
$secondUrl = if ($owner) { "https://jwarnecke1207@$SecondRepo" } else { "https://$GitHubUser@$SecondRepo" }
$useSecond = $owner -or ((Read-Host 'Were you also given access to the second copy (jwarnecke1207/Financial-Dashboard)? y/n') -match '^\s*y')
if (-not (git config --global user.name)) { git config --global user.name (Read-Host 'Your full name, shown on the changes you save') }
if (-not (git config --global user.email)) { git config --global user.email (Read-Host 'Your email, shown on the changes you save') }
if (Test-Path (Join-Path $Folder '.git')) {
  Write-Host "Already here: $Folder. Getting the newest changes."
  git -C $Folder remote set-url origin $mainUrl
  git -C $Folder fetch origin
} else {
  New-Item -ItemType Directory -Force (Split-Path $Folder -Parent) | Out-Null
  git clone $mainUrl $Folder
  if ($LASTEXITCODE) { throw "Getting the code from GitHub failed. Sign in to GitHub as $GitHubUser when it asks (the owner must have added you to jwarnecke01/bobcat-dashboard first), then run this again." }
}
# Two areas (owner, 2026-12-09): everyone who edits works in 'wip' (work in progress); 'main' is finished work, what gets deployed.
# ("do all four", 2026-12-09: Grayson Sanders takes the dashboard over and edits too, so it's wip for everyone, not just jwarnecke01.)
$area = 'wip'
git -C $Folder checkout $area
if ($LASTEXITCODE) { throw "Could not switch to the '$area' area (see above). Save or undo any changes in $Folder, then run this again." }
git -C $Folder pull --ff-only
Write-Host "Working in '$area' (work in progress; saying go to Claude moves it into main and puts it live)." -ForegroundColor Green

Step '3. GitHub copies'
$push = @(git -C $Folder config --get-all remote.origin.pushurl)   # the push addresses set on purpose (none yet on a fresh copy)
if ($push -notcontains $mainUrl) { git -C $Folder remote set-url --add --push origin $mainUrl }
if ($useSecond) {
  if ($push -notcontains $secondUrl) { git -C $Folder remote set-url --add --push origin $secondUrl }
  if (-not (git -C $Folder remote | Select-String -SimpleMatch -Pattern 'second' -Quiet)) { git -C $Folder remote add second $secondUrl }
} else { Write-Host 'Saving to the main copy only.' }
git -C $Folder remote -v

Step '4. Server packages'
Push-Location (Join-Path $Folder 'server')
try {
  npm ci
  if ($LASTEXITCODE) { throw 'Installing the server packages failed (see above).' }
  npx tsc --noEmit
  if ($LASTEXITCODE) { Write-Host 'The code check found problems (see above). Ask Claude about them before deploying.' -ForegroundColor Yellow }
  else { Write-Host 'Code checks out.' -ForegroundColor Green }
} finally { Pop-Location }

Step "5. This laptop's own deploy key"
$key = Join-Path $HOME '.ssh\bobcat_azure'
if (Test-Path $key) {
  Write-Host 'This laptop already has a deploy key.'
} else {
  New-Item -ItemType Directory -Force (Join-Path $HOME '.ssh') | Out-Null
  Write-Host 'Making the key. When it asks for a passphrase, press Enter twice (no passphrase, like the desktop).'
  ssh-keygen -t ed25519 -f $key -C "bobcat-deploy-$env:COMPUTERNAME"
  if ($LASTEXITCODE -or -not (Test-Path "$key.pub")) { throw 'Making the key failed.' }
}
$pub = (Get-Content "$key.pub" -Raw).Trim()
Set-Clipboard $pub
Write-Host ''
Write-Host 'PUBLIC half of this laptop''s key (safe to share; it is on your clipboard now):' -ForegroundColor Green
Write-Host $pub
Write-Host 'Send it to whoever already has deploy access, for their Claude to add to the server. (Never share the file without .pub.)'

Step "6. Claude's notes about the project"
if (-not $MemoryFrom) {
  $od = @($env:OneDriveCommercial, $env:OneDrive) | Where-Object { $_ } | Select-Object -First 1
  if ($od) { $MemoryFrom = Join-Path $od 'CH Accounting\Laptop setup\claude-memory' }
}
if ($MemoryFrom -and (Test-Path (Join-Path $MemoryFrom 'MEMORY.md'))) {
  $projKey = ($Folder -replace '[^A-Za-z0-9]', '-')            # how Claude Code names a project's folder
  $dest = Join-Path $HOME ".claude\projects\$projKey\memory"
  New-Item -ItemType Directory -Force $dest | Out-Null
  Copy-Item (Join-Path $MemoryFrom '*.md') $dest -Force         # newer copies win; nothing is deleted
  Write-Host "Copied $(@(Get-ChildItem $dest -Filter *.md).Count) notes to $dest" -ForegroundColor Green
} else {
  Write-Host 'No notes folder found in OneDrive (CH Accounting\Laptop setup\claude-memory). Skipped: CLAUDE.md and HANDOFF.md in the code still have the rules.' -ForegroundColor Yellow
}

Step 'Done'
Write-Host "Next: in the Claude app, Code tab, open the folder $Folder."
Write-Host 'Deploying from the laptop works once the server has its key, and only from the office internet (the server''s firewall).'
