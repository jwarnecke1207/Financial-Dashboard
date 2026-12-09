---
name: dashboard-backups
description: Backups page (full access) downloads one zip of DB+CSVs+uploaded files; nightly PC copy via BACKUP_KEY the user sets on Railway
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-10-21T17:51:02.632Z
---

Live on Railway since 2026-10-22 (deploy bd509c17, together with the time-import UNIQUE-crash fix). Built 2026-10-21 at the user's request ("build the backup button and nightly copy") after they asked where data lives and how secure it is.

- Live data: Railway volume `insightful-emotion-volume` mounted at /app/data (timeentry.db + job-files/ + inbox/), ~862 MB of 50 GB on 2026-10-21. JWT_SECRET is set on Railway. Railway volume backups were not confirmed on.
- Server: server/src/routes/backup.ts, mounted at /backup (does its own auth). GET /status and POST /ticket need a full-access login; GET /download takes either a one-time, 2-minute ticket (?t=) or the X-Backup-Key header matching env BACKUP_KEY (32+ chars). One at a time. Logged in the backup_log table.
- The zip has database/timeentry.db (node:sqlite online backup plus a quick_check), spreadsheets/*.csv (password/hash/token columns dropped), files/... (everything else in the data dir except live db files, old backup-*.db and lost+found), and manifest.json + README.txt. Uses archiver@7 with @types/archiver@6 (v8 types don't match).
- Web: the "Backups" module (id 'backup') sits in the Admin rail group and is full-only, like logins/access.
- PC: backup\Set-Up-Nightly-Backup.ps1 (the user runs it once) makes the key, DPAPI-encrypted in %LOCALAPPDATA%\BobcatDashboardBackup\key.txt, shows and copies it for the user to paste into Railway as BACKUP_KEY, and registers the scheduled task "Bobcat Dashboard Backup" (daily 2:00 AM, StartWhenAvailable, Interactive logon). backup\Nightly-Backup.ps1 downloads, verifies the zip and manifest, keeps 30 days (always the 3 newest), and logs to backup-log.txt in the backup folder (default OneDrive\Bobcat Dashboard Backups).

**Why:** the user had no backup outside Railway; the Railway outage on 2026-10-21 showed the risk.
**How to apply:** never handle or generate the real BACKUP_KEY. The user runs the setup and pastes the key into Railway themselves. Related: [[dashboard-access-model]], [[dashboard-inbox-agent]].

2026-11-02: the live data is on the Azure VM (/srv/bobcat/data), not Railway. The Railway URL forwards there, so the Backups page and the nightly copy still work through it. See [[dashboard-azure-move]].

AZURE BACKUP (confirmed 2026-11-03 from the user's screenshots): VM bobcat-dashboard is protected by Recovery Services vault "bobcat-dashboard-backups" (South Central US, subscription "Azure subscription 1").
- The first restore point was 2026-11-02 5:38 PM, file-system consistent.
- On 2026-11-03 the user modified DefaultPolicy (Standard): daily at 2:00 AM Central, instant restore 5 days, daily kept 30 days, weekly (Sunday) 12 weeks, monthly (first Sunday) 12 months.
- Still NOT set up: the nightly copy to the office PC (BACKUP_KEY is unset on the VM).
- Other copies: the old Railway volume still holds the data as of 2026-11-02 morning (delete the Railway service once the domain is settled), and /srv/bobcat/restores has the cutover snapshots.
- The policy is edited in the vault: Manage → Backup policies → DefaultPolicy → Modify. The VM's "change policy" pane can't create one.
NIGHTLY COPY REDESIGNED (2026-11-03): uploads reached 4.5 GB (incident videos), so a full zip every night × 30 would be ~140 GB.
- Nightly-Backup.ps1 now downloads /backup/download?files=0 (database + CSVs only, kept keepDays). It then mirrors the uploaded files into <folder>\Files using GET /backup/files (list) and GET /backup/file?rel= (one file), both backup-key only. Only new or size-changed files come down, and the mirror never deletes.
- Set-Up-Nightly-Backup.ps1 defaults: site = the Azure URL, time 3:00 AM (Azure Backup runs at 2). It tells the user to run azure\set-secret.ps1 BACKUP_KEY -FromBackupSetup (on the PC with the SSH key).

2026-11-12: Azure Backup checked in the portal: a restore point every night ~8:30 PM Central, all succeeded (docs said 2 AM; fixed).
Nightly PC copy ran OK 3 AM. azure/restore.ps1 OVERWRITES the live server: never use it for a drill. Test restore plan: owner restores
the newest Azure restore point as a NEW separate VM, we check it, then delete it. Made safe by src/primary.ts (LIVE, commit 60b044e):
background jobs run only on the server the public address reaches; a copy stays quiet. Live log confirmed it recognised itself.
Test restore NOT done yet (planned for 2026-11-13). Azure Advisor: periodic update assessment turned on (0 security updates missing);
encryption at host + Premium disk at a quiet time still open.
