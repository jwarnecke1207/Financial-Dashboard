---
name: dashboard-azure-move
description: Dashboard moved from Railway to an Azure VM on 2026-11-02; Azure is live, Railway URL forwards to it; web address + phone rebuild + cancel Railway pending
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-02T15:47:59.215Z
---

On 2026-10-21 the user chose Option 1: one Linux VM on Azure running the same Docker image, with Caddy for HTTPS and the data in /srv/bobcat/data. Scripts are in the project's azure/ folder: cloud-init.yaml, compose.yaml, vm.json, create-vm.ps1, deploy.ps1, restore.ps1, set-secret.ps1 and allow-my-ip.ps1.

- Azure CLI 2.91 is installed at C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin. It isn't on PATH in old shells, so prepend that folder.
- The user is signed in (`az login`) as jwarnecke@bobcatcontracting.com. The subscription is "Azure subscription 1", a FreeTrial with spending limit on, in its own directory jwarneckebobcatcontracting.onmicrosoft.com (not Bobcat's M365 tenant).
- Upgraded to pay-as-you-go (Basic support, no paid plan) on 2026-11-02; quotaId PayAsYouGo, spending limit off.
- The user approved creating: resource group bobcat-dashboard, B2s VM, 64 GB StandardSSD, static IP with DNS bobcat-dashboard.southcentralus, NSG (80/443 open, 22 from the office IP only), and an Azure Backup vault with DefaultPolicy. Quoted at about $45–50/month after the trial.
- SSH key: ~/.ssh/bobcat_azure, made 2026-10-21.
- Railway deploys resumed 2026-10-22 (the user is on a plan that builds; the CLI needed `railway login` again, done by the user).
- Status when paused: providers Compute and probably Network registered. The resource group exists and is EMPTY, which costs nothing.
- `az vm create` failed because Standard_B2s (and B2s_v2) is not offered to this subscription in southcentralus. That region lists the ARM B2pls_v2/B2ps_v2 (would need the arm64 Ubuntu image URN, not the Ubuntu2404 alias) and D2as_v7/D2als_v7. Quota is 4 vCPUs total and 4 in the BS family.
- The size or region comparison was stopped mid-run.
- Next: pick an available size or region, confirm the cost change with the user if it differs, update vm.json and the create-vm image, then run create-vm.ps1 → deploy.ps1 → restore the test backup → test.
- Script fixes already made: PowerShell treats the function name `Az` the same as the `az` command (renamed to Invoke-Az), and the scripts use ErrorActionPreference Continue (PowerShell 5.1 turns native stderr into errors).

**Why:** Railway's 2026-10-21 outage blocked deploys. See [[dashboard-backups]] for moving data via the backup zip.
**How to apply:** never do Azure or Railway sign-ins or enter keys. Confirm before any change that adds cost.


UPDATE 2026-11-02: created the VM as Standard_B2pls_v2 (ARM64, 2 vCPU, 4 GB, $29.42/mo; B2s isn't offered to the trial) with image Canonical:ubuntu-24_04-lts:server-arm64:latest and --security-type Standard. Total estimate is about $40–45/mo. Host: bobcat-dashboard.southcentralus.cloudapp.azure.com; SSH only from 32.140.182.214; Azure Backup vault bobcat-dashboard-backups on DefaultPolicy. deploy.ps1 works and HTTPS (Caddy/Let's Encrypt) is valid. The data is EMPTY for now.
Script fixes:
- Remote scripts are written as LF/no-BOM files, scp'd, and run with sudo bash (Invoke-Remote). Windows PowerShell piping added a BOM and CRLF.
- ssh output is piped through Out-Host so it doesn't become the function's return value.
- bobcat-setenv strips CR and BOM from values; it's reinstalled on the VM.
Railway SSH is trusted on this PC (ssh.railway.com in known_hosts), so read-only `railway ssh -- node -e ...` queries work. Plain commands only; base64-encoded scripts were blocked by the auto-mode classifier.
Next: the user downloads a backup zip (Admin → Backups), then azure/restore.ps1 <zip>, then test. Later: custom domain, phone app rebuild with the new URL, BACKUP_KEY/inbox keys via set-secret.ps1, upgrade the trial to pay-as-you-go before cutover, and a final backup/restore at cutover.

2026-11-02 08:29: restored the backup zip "OneDrive\CH Accounting\Azure\bobcat-dashboard-backup-2026-11-02-0826.zip" (64,320 entries, 4,079 users, 132 files) onto the VM; the counts matched. The user is testing logins on Azure. Railway is still live, and changes on Azure are test-only until cutover.
2026-11-02: the user tested the Azure copy and said it "is working like it should". Next is the cutover list: the user upgrades the trial to pay-as-you-go → custom domain (DNS record by whoever manages bobcatcontracting.com) → final backup + restore.ps1 → set-secret.ps1 for the inbox keys/BACKUP_KEY → rebuild the phone app (EAS) → the nightly backup points at the new address → Railway is kept a few days, then cancelled.

CUTOVER DONE 2026-11-02 ~10:30 (the user said "go"): Railway was set to READ_ONLY=1, the user downloaded backup 2026-11-02-1024, restore.ps1 loaded it onto Azure (counts matched), and then Railway got FORWARD_TO=https://bobcat-dashboard.southcentralus.cloudapp.azure.com with READ_ONLY=0.
- AZURE IS NOW THE LIVE DATA. Railway only passes requests through (server/src/forward.ts; index.ts skips the inbox agent and listen when FORWARD_TO is set; READ_ONLY=1 blocks non-GET except /auth and /backup).
- The Railway URL and the phone app keep working through the pass-through. Everyone had to sign in again (different JWT secret).
- Code deploys now go to AZURE (azure/deploy.ps1). Deploying to Railway only changes the forwarder, so it's rarely needed. Read-only data queries go through ssh to the VM, not railway ssh (Railway's DB is now stale).
- None of INBOX_EMAIL/INBOX_APP_PASSWORD/ANTHROPIC_API_KEY/BACKUP_KEY was ever set on Railway, so nothing was lost.
- Still to do: the user picks a web address (bobcatconnect.com is owned by Bobcat Co.; options are connect.bobcatcontracting.com via Network Solutions DNS, A record → 20.225.164.20, or buy bobcatconnect.net etc.), then add it to vm.json addresses + deploy, rebuild the phone app with the new URL, and cancel Railway.
- The auto-mode classifier blocks Railway variable changes (production deploy) unless the user gives an explicit go.
