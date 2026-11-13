# Bobcat Contracting Dashboard

**Taking this over? Start with [HANDOFF.md](HANDOFF.md)** (accounts to transfer, everyday jobs, every business rule).
`CLAUDE.md` is the technical background Claude Code reads automatically.

The company's web dashboard: time entry and history, payroll and payroll approval, crews and the daily lineup, jobs, permits and
permit requests, job costing and billing, the Document Inbox, Fleet (assets, registrations, permits and cab cards), and Safety
(incident reports, daily safety audits, JSAs). There is no phone app; everyone uses the website.

- `/server`: the whole dashboard. Node.js + Express + SQLite (`server/src`), with the web page in `server/web/index.html`.
- `/azure`: deploying to the Azure server and setting its private settings (`deploy.ps1`, `set-secret.ps1`).
- `/backup`: the nightly backup to the office PC (`Set-Up-Nightly-Backup.ps1`, `Nightly-Backup.ps1`).
- `/dashboard`: the original static dashboard and the scripts that built its history (kept for reference).

## Where it runs

On a Microsoft Azure virtual machine in South Central US: https://bobcat-dashboard.southcentralus.cloudapp.azure.com
(the old Railway address forwards there). The data is one SQLite database plus the uploaded files, in `/srv/bobcat/data` on
that server. Sign-in is a password plus an authenticator code, or Sign in with Microsoft for linked office logins.

## Changing it

From this folder:

```
powershell -ExecutionPolicy Bypass -File .\azure\deploy.ps1
```

copies the server code to Azure and restarts it. Private settings (keys, the Microsoft sign-in secret, the backup key) are set
with `azure\set-secret.ps1 NAME`, which asks for the value with the typing hidden. They're never kept in this folder.

## Backups

- Azure Backup: the whole server, every night at about 8:30 PM Central (vault `bobcat-dashboard-backups`; checked in the portal 2026-11-12, every night succeeded), kept 30 days, plus
  12 weeks and 12 months.
- The nightly copy to the office PC (`backup\Set-Up-Nightly-Backup.ps1`): a database zip every night, plus a Files folder that
  picks up new uploads.
- Download backup on the dashboard's Backups page (full-access logins), any time.

## Running it on this PC (for testing)

```
cd server
npm install
npx tsx src/index.ts
```

serves the dashboard on http://localhost:4000 with the data in `server/data`.
