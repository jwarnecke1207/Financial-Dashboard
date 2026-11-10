<#
  Creates the Bobcat dashboard's Azure VM (run once, after "az login"). From the project folder:
      powershell -ExecutionPolicy Bypass -File .\azure\create-vm.ps1
  Makes, in resource group "bobcat-dashboard" (South Central US):
    - an Ubuntu 24.04 VM (ARM), size B2pls_v2 (2 CPUs, 4 GB), 64 GB Standard SSD, a fixed public address with a name
      (bobcat-dashboard.southcentralus.cloudapp.azure.com), set up by cloud-init.yaml
    - a firewall that lets in web traffic (80, 443) from anywhere, and SSH (22) only from this office's internet address;
      SSH takes only the key made here (~/.ssh/bobcat_azure), no passwords
    - Azure Backup: a snapshot of the whole VM every night, kept 30 days
  Settings are in vm.json. Running it again skips what already exists.
#>
param([switch]$SkipBackup)
# Continue, not Stop: Windows PowerShell turns az's and ssh's harmless warnings into errors under Stop; each step checks its own result
$ErrorActionPreference = 'Continue'
$cfgPath = Join-Path $PSScriptRoot 'vm.json'
$c = Get-Content $cfgPath -Raw -ErrorAction Stop | ConvertFrom-Json
$key = $c.sshKey -replace '^~', $HOME
function Invoke-Az { $out = & az @args; if ($LASTEXITCODE) { throw "az $($args -join ' ') failed (see the message above)" }; $out }

if (-not (Get-Command az -ErrorAction SilentlyContinue)) { throw 'The Azure CLI is not installed.' }
$acct = Invoke-Az account show --query '{name:name, id:id}' -o json | ConvertFrom-Json
Write-Host "Subscription: $($acct.name)"
# a new subscription has to turn on the parts of Azure it uses
foreach ($p in 'Microsoft.Compute', 'Microsoft.Network', 'Microsoft.Storage', 'Microsoft.RecoveryServices') {
  if ((& az provider show -n $p --query registrationState -o tsv 2>$null) -ne 'Registered') { Write-Host "Turning on $p..."; Invoke-Az provider register -n $p --wait -o none }
}

# the SSH key for this VM (kept on this PC only)
if (-not (Test-Path $key)) { & ssh-keygen -t ed25519 -f $key -N '""' -C 'bobcat-dashboard-azure' | Out-Null; if (-not (Test-Path $key)) { & ssh-keygen -t ed25519 -f $key -N '' -C 'bobcat-dashboard-azure' | Out-Null } }

Invoke-Az group create -n $c.resourceGroup -l $c.location -o none
$exists = (& az vm show -g $c.resourceGroup -n $c.vmName --query id -o tsv 2>$null)
if (-not $exists) {
  Write-Host 'Creating the VM (a few minutes)...'
  Invoke-Az vm create -g $c.resourceGroup -n $c.vmName --image $c.image --size $c.size --security-type Standard `
    --admin-username $c.adminUser --ssh-key-values "$key.pub" --authentication-type ssh `
    --os-disk-size-gb 64 --storage-sku StandardSSD_LRS `
    --public-ip-sku Standard --public-ip-address-allocation static --public-ip-address-dns-name $c.dnsLabel `
    --nsg "$($c.vmName)-firewall" --nsg-rule NONE `
    --custom-data (Join-Path $PSScriptRoot 'cloud-init.yaml') -o none
}

# the firewall
$nsg = "$($c.vmName)-firewall"
$myIp = (Invoke-RestMethod -Uri 'https://api.ipify.org' -UseBasicParsing -ErrorAction Stop).Trim()
Invoke-Az network nsg rule create -g $c.resourceGroup --nsg-name $nsg -n web --priority 100 --access Allow --protocol Tcp --direction Inbound `
  --source-address-prefixes Internet --destination-port-ranges 80 443 -o none
Invoke-Az network nsg rule create -g $c.resourceGroup --nsg-name $nsg -n ssh-office --priority 110 --access Allow --protocol Tcp --direction Inbound `
  --source-address-prefixes "$myIp/32" --destination-port-ranges 22 -o none
Write-Host "SSH allowed only from $myIp (this office). allow-my-ip.ps1 changes it if the office address changes."

# nightly snapshots
if (-not $SkipBackup) {
  if (-not (& az backup vault show -g $c.resourceGroup -n $c.vault --query id -o tsv 2>$null)) {
    Write-Host 'Setting up Azure Backup...'
    Invoke-Az backup vault create -g $c.resourceGroup -n $c.vault -l $c.location -o none
  }
  $prot = & az backup item list -g $c.resourceGroup -v $c.vault --backup-management-type AzureIaasVM --query "[?properties.friendlyName=='$($c.vmName)'].name" -o tsv 2>$null
  if (-not $prot) { Invoke-Az backup protection enable-for-vm -g $c.resourceGroup -v $c.vault --vm $c.vmName --policy-name DefaultPolicy -o none }
  Write-Host 'Azure Backup: nightly snapshot of the VM, kept 30 days.'
}

$fqdn = Invoke-Az network public-ip show -g $c.resourceGroup -n "$($c.vmName)PublicIP" --query dnsSettings.fqdn -o tsv
$c.host = $fqdn
if (-not ($c.addresses -contains $fqdn)) { $c.addresses = @($c.addresses) + $fqdn }
$c | ConvertTo-Json | Set-Content $cfgPath -Encoding UTF8

# wait for first-boot setup to finish
Write-Host "Waiting for the VM's first-boot setup (Docker, updates)..."
$sshArgs = @('-i', $key, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', "$($c.adminUser)@$fqdn")
for ($i = 0; $i -lt 60; $i++) {
  $r = & ssh @sshArgs 'test -f /srv/bobcat/.ready && echo ready' 2>$null
  if ($r -eq 'ready') { break }
  Start-Sleep -Seconds 15
}
if ($r -ne 'ready') { throw 'The VM did not finish setting up in 15 minutes. Run this again, or check the VM in the Azure portal.' }
Write-Host ''
Write-Host "The VM is ready: $fqdn" -ForegroundColor Green
Write-Host 'Next: deploy.ps1 puts the dashboard on it.'
