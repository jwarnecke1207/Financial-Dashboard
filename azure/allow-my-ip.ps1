<#
  Lets SSH in to the Azure VM from this PC's current internet address only (run it if the office address changes and
  deploy.ps1 can't connect). Web traffic is not affected.
      powershell -ExecutionPolicy Bypass -File .\azure\allow-my-ip.ps1
#>
$ErrorActionPreference = 'Continue'  # not Stop: Windows PowerShell turns ssh's harmless warnings into errors; each step checks its own result
$c = Get-Content (Join-Path $PSScriptRoot 'vm.json') -Raw -ErrorAction Stop | ConvertFrom-Json
$myIp = (Invoke-RestMethod -Uri 'https://api.ipify.org' -UseBasicParsing -ErrorAction Stop).Trim()
& az network nsg rule update -g $c.resourceGroup --nsg-name "$($c.vmName)-firewall" -n ssh-office --source-address-prefixes "$myIp/32" -o none
if ($LASTEXITCODE) { throw 'Changing the firewall failed (are you signed in? az login)' }
Write-Host "SSH to the VM is now allowed only from $myIp."
