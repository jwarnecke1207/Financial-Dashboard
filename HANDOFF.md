# Bobcat Dashboard: Hand-off Guide

How the dashboard is built, how to keep it running, and every decision made along the way. Built by Joseph Warnecke;
**handed to Grayson Sanders on 2026-12-09** (Joseph: "this is his thing now. i am handing it off. i will still have access
but it is his now"). Written 2026-11-05, kept current since. **No passwords, keys or secrets are in this file, and none
should ever be added.**

Live site: https://bobcat-dashboard.southcentralus.cloudapp.azure.com

---

## 1. What has to happen before the hand-off (accounts)

The dashboard depends on these accounts. **Hand-off status (2026-12-09).** Done: Grayson's own deploy key is on the server
(row 3); the code has a work-in-progress area so nothing half-done goes live (row 3); Claude's background notes are
in `docs/claude-notes/`; Grayson becomes the Architect with the first deploy after 2026-12-09 (row 5).
Still to do, by a person (sign-in / account steps, never Claude): Azure Owner for Grayson (row 2), owner of the
Microsoft sign-in app (row 4), the nightly backup copy and its unlock key (row 6). Joseph keeps full access.

| # | What | Where it lives now | What to do |
|---|------|--------------------|------------|
| 1 | **The code** (this folder) | Joseph's OneDrive: `CH Accounting\New folder (2)`, **and on GitHub** since 2026-11-10: private repository `jwarnecke01/bobcat-dashboard` (a company-owned GitHub account; Joseph, 2026-12-09: "that github account is company owned"), and since 2026-11-30 a second copy, `jwarnecke1207/Financial-Dashboard`: every push goes to both (the folder's `origin` has two push addresses; each address names its own account, so Git uses the right sign-in for each). `.gitignore` keeps out employee data, login spreadsheets, databases and seed data. | Grayson Sanders is a collaborator (he works in `C:\Code\bobcat-dashboard`, set up by `azure\setup-laptop.ps1`). The company keeps the jwarnecke01 account (or moves the repository to a company GitHub organization: repository Settings → Transfer). The second copy `jwarnecke1207/Financial-Dashboard` is Joseph's; a push from someone without access to it saves to the main copy only, which is fine. See section 9 for what NOT to copy. |
| 2 | **Azure subscription** (the server, its backups, the map key) | "Azure subscription 1", pay-as-you-go, in its own directory `jwarneckebobcatcontracting.onmicrosoft.com` (not Bobcat's main Microsoft 365), signed in as jwarnecke@bobcatcontracting.com | Azure portal → Subscriptions → Azure subscription 1 → Access control (IAM) → Add role assignment → **Owner** → the new person (invite them as a guest of that directory first if needed). Make sure the billing card is a company card (Cost Management + Billing). Longer term: transfer the subscription into Bobcat's main tenant. |
| 3 | **Deploy access to the server** (SSH) | One key per PC, each its own line in `/home/bobcat/.ssh/authorized_keys` on the server: Joseph's office desktop (`bobcat-dashboard-azure`) and Grayson Sanders (`Grayson Sanders bobcat-deploy-DESKTOP-L3BTRDH`, added 2026-12-09). When someone leaves, take out just their line. The server firewall only allows SSH from the office internet address. | Easiest: on the new PC, run `azure\setup-laptop.ps1` (also in OneDrive `CH Accounting\Laptop setup` with a read-me; 2026-12-09): installs Git + Node 24, asks their GitHub username, gets the code into `C:\Code\bobcat-dashboard`, makes their own key and shows its public half. They must be added on GitHub first. Two areas on GitHub (2026-12-09): `wip` = work in progress (the owner's changes, saved but not ready), `main` = finished work only; deploys go out only from main, so a collaborator pulls main and deploys it and never ships half-done work. Or by hand: the new person makes their **own** key (`ssh-keygen -t ed25519 -f ~/.ssh/bobcat_azure`) and someone with access adds the public half (`.pub`) to `/home/bobcat/.ssh/authorized_keys` on the server (or Azure portal → the VM → Reset password → "Add SSH public key", user `bobcat`). Never copy Joseph's private key. If the office IP changes, run `azure\allow-my-ip.ps1` (needs `az login`). |
| 4 | **Sign in with Microsoft** (app registration) | App "Bobcat Dashboard" in the same Azure directory (Microsoft Entra ID → App registrations). Its secret expires about **Nov 2028**. | Entra ID → App registrations → Bobcat Dashboard → Owners → add the new person. Put a reminder on the calendar for the secret renewal (new secret → `azure\set-secret.ps1 ENTRA_CLIENT_SECRET`). Coworkers are invited to that directory as guests. |
| 5 | **The dashboard itself** | **Grayson Sanders** is the **Architect** (the only login that opens Logins; full access does not) from the first deploy after 2026-12-09; Joseph was before. | The Architect is set in code only (`users.architect`; `isArchitect` in `server/src/access.ts`). The hand-off is the one-time step in `routes/gifts.ts` (meta `architect_grayson_2026`): it runs only when exactly one login named Grayson Sanders (or username gsanders) is on and has **Full access**, else it waits and tries at the next start; Joseph keeps full access and is given every list and page the Architect had (Legal, Invoices, Upload time files, Lineup Seen ticks, each bid list), all on their Histories. To hand it over again, the same way: change it in code and deploy. |
| 6 | **Nightly backup copy to a PC** | Runs from Joseph's PC (if set up). Each nightly zip is locked; the unlock key is on that PC, and Joseph keeps its recovery copy (`Set-Up-Nightly-Backup.ps1 -ShowLockKey`, run by him, never by Claude). | Joseph gives Grayson the recovery copy of the lock key in person or through a password manager (without it the locked zips can't be opened). Run `backup\Set-Up-Nightly-Backup.ps1` on a company PC that stays on, then `azure\set-secret.ps1 BACKUP_KEY -FromBackupSetup` on the PC with the SSH key. Point its folder at a shared/company location. |
| 7 | **Railway** (the old host) | **Closed** (Joseph deleted the account 2026-11-10). The old `...up.railway.app` link no longer works or forwards. | Nothing to do. Use the Azure address only. |
| 8 | **Web address** | Only the Azure name above. A company address (e.g. connect.bobcatcontracting.com) was discussed, not set up. | Whoever manages bobcatcontracting.com DNS adds an A record to the server's IP; then add it to `azure\vm.json` → `addresses`, deploy, and add the new `/auth/microsoft/callback` URL to the app registration. |

Monthly cost: about **$40–45** (server ~$29, disk, IP, backup vault, maps).

---

## 2. How it's built (one page)

- **One server** (Azure VM `bobcat-dashboard`, Ubuntu 24.04 ARM, 2 vCPU / 4 GB, South Central US, resource group
  `bobcat-dashboard`). It runs two Docker containers: `bobcat-app-1` (the dashboard) and `bobcat-caddy-1` (HTTPS with an
  automatic Let's Encrypt certificate).
- **The dashboard** is Node.js 24 + Express + TypeScript, with **SQLite** (`node:sqlite`) as the database.
  - Server code: `server/src` (routes in `server/src/routes`).
  - The whole web page is **one file**: `server/web/index.html` (plain JavaScript, no framework). Pages are entries in a
    `MODULES` list: `{id, label, title, sub, page, cos, admin, hidden, parent, mount, update}`.
- **The data**: `/srv/bobcat/data` on the server: `timeentry.db` (the database) plus folders of uploaded files
  (job-files, permit-files, incident-files, audit-files, fleet-files, inbox, leak-uploads...). Deploying never touches it.
- **Settings/secrets** live on the server only (set with `azure\set-secret.ps1`). Names (no values here):
  `JWT_SECRET` (sign-in tokens; changing it signs everyone out and makes everyone redo two-step setup),
  `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` (Sign in with Microsoft), `AZURE_MAPS_KEY` (Permits/Jobs
  maps), `BACKUP_KEY` (nightly copy), `INBOX_EMAIL`, `INBOX_APP_PASSWORD`, `ANTHROPIC_API_KEY` (Document Inbox and the bore-log reader; not set
  up yet), optional `INBOX_MODEL`, `INBOX_CHECK_MINUTES`, `INBOX_IMAP_HOST`. Railway only: `FORWARD_TO`, `READ_ONLY`.
- **Companies**: Pipeline, Electrical & Instrumentation, Crane, Poly Distribution, US HydroX, plus three "companies" that
  hold their own pages: **Fleet**, **Safety** and **OQs**. Every request carries the company the page is in
  (`X-Bobcat-Company` header).

---

## 3. Everyday jobs

All from this folder in PowerShell, on a PC with the SSH key.

| Job | How |
|-----|-----|
| Put a change live | `powershell -ExecutionPolicy Bypass -File .\azure\deploy.ps1` (builds, restarts, checks `/health`). Users get a "new version — Refresh" bar within 5 minutes. |
| Check what's live | `curl https://bobcat-dashboard.southcentralus.cloudapp.azure.com/version` |
| Set or change a setting/secret | `powershell -ExecutionPolicy Bypass -File .\azure\set-secret.ps1 NAME` (asks with the typing hidden) |
| Restore a backup zip | `powershell -ExecutionPolicy Bypass -File .\azure\restore.ps1 "path\to\bobcat-dashboard-backup-....zip"` (moves the current data aside, never deletes; everyone signs in again). Uploaded files: a Backups-page zip brings its own; the nightly zip keeps the server's; add `-Files "path\to\Files"` to send up the nightly copy's Files folder (a new VM). Every deploy first copies the database to `/srv/bobcat/predeploy` (last 5 kept) |
| SSH can't connect | Office IP changed: `az login`, then `.\azure\allow-my-ip.ps1` |
| Look at the live database (read-only) | `ssh -i ~/.ssh/bobcat_azure bobcat@bobcat-dashboard.southcentralus.cloudapp.azure.com "sudo sqlite3 -readonly /srv/bobcat/data/timeentry.db 'SELECT ...'"` — never `SELECT *` on `users` (password hashes). |
| Server logs | `ssh ... "sudo docker logs --tail 200 bobcat-app-1"` |
| Test on a PC | `cd server`, `npm install`, set `DATA_DIR` to a test folder (never the live data), `npx tsx src/index.ts` → http://localhost:4000 (or `PORT`). Restart it after editing `index.html` (the page is cached at start). |
| Fix an OQ date | OQ pages → tap the person → **Edit dates** (expirations by customer, task dates, orientation/evaluation/testing dates), Save beside each; someone on Orientations/Evaluations/Testing Schedule who isn't on the tracker: tap their line. A later upload keeps a typed date unless it has a later one |
| Change everyone's password at once | Logins → Sign-in security → **Everyone picks a new password** (type NEW PASSWORDS): everyone is signed out and must pick a new password at their next sign-in; you never see them. **Take it back** clears whoever hasn't yet |
| Change my own password | **Password** next to Sign out (bottom of the menu) |
| Lock someone out / reset two-step | Logins page → the person → Turn off login / Reset two-step sign-in / Unlock |

**Backups that exist:** Azure Backup of the whole server every night at about 8:30 PM Central (vault
`bobcat-dashboard-backups`; daily kept 30 days, weekly 12 weeks, monthly 12 months; restore from the portal), the
Backups page (only the owner's Architect login downloads a zip, since 2026-11-19), and the nightly PC copy if set up (section 1, #6).
The nightly PC copy is **locked** (since 2026-11-19): it goes into OneDrive only as `*.zip.locked` and a `Locked files` folder. To open one:
`powershell -ExecutionPolicy Bypass -File .\backup\Unlock-Backup.ps1 "path\to\....zip.locked"` on the backup PC, or add `-RecoveryKey` on another PC
and type the recovery copy of the unlock key (the owner keeps it; `backup\Set-Up-Nightly-Backup.ps1 -ShowLockKey` shows it again on the backup PC).
`azure\restore.ps1` takes a locked zip as it is. Lose both the backup PC's login and the recovery copy and the locked backups can't be opened.

---

## 4. Who sees what (access)

- **Logins page** (the **Architect** only, owner 2026-11-10: "Full access should not be able to see the logins page"; Grayson Sanders is the Architect since 2026-12-09 (Joseph before), set in code; if no Architect exists, full access opens it so nobody is locked out; the old separate Access page was folded into it on 2026-11-10, since both set the same company + job codes: filter Access = "Limited to a company" to list them). Each login gets per-page boxes: **View** or **Change**, plus **whose data**:
  their own time / their company (+ areas) / some companies / every company. Full access = everything.
- **Positions** are named sets of boxes shared by everyone in them: Superintendent, Foreman, Permits team, Safety team,
  Fleet Manager, OQ Team. A person can be in several; they get every page any gives and the **widest** whose-data.
- Superintendents are held to their company and areas (job codes + areas set on Employees + where they were on the
  Lineup in the last 30 days).
- **Everyone starts on Choose a company** (the owner, 2026-11-12), even with one company; it shows only the companies the
  login can open something in, and everyone has "Switch company" in the sidebar. A refresh of the same tab stays on its page;
  a new sign-in or new tab starts on the chooser. A login that opens no company goes straight in.
- **Two-step sign-in** (authenticator app) is required for every login; 5 wrong tries locks it. Sign in with Microsoft
  works for linked office logins.
- Every access change is recorded (Logins → Access change log / a person's History).
- **Preview what they see** on Logins shows the dashboard exactly as that person (read-only).

**Paused features** (not rolled out):
- **Time Entry**: hidden from everyone except full access and a "keep" list (Logins → Time Entry roll-out card).
  In Poly Distribution its Rank choice is only Foreman, Skilled Labor, Operator, General Labor, Welder, Truck Driver (plus Auto).
- **Billing**: removed 2026-11-10 (it was hidden; Invoices → Review & billing does its job with the same `billing_marks`).
  `NOT_ROLLED_OUT` in `server/web/index.html` is empty now; put a page id in it to hide a page from everyone.

**Efficiency clean-up (2026-11-10):** open pages check a change counter every 30 s (`live_rev`, db.ts triggers) and download time
only when it moved; small saves (a job, customer, person) refresh just the lists (`reloadLists`, `/dash/data?light=1`); new indexes
on employee # and on time by job/person + date; one team import (Employees → Update from file; Import → Team members opens it);
Time History edits keep the original date/job and who changed it, like Payroll corrections.

---

## 5. The business rules (decisions made, by area)

These are choices the company made. Keep them unless someone decides otherwise.

**People and time**
- Everything links people by **employee number**; names are shown big, numbers small. Time imports match by number only.
- "Dismissed" employees are kept (Employees → Show: Dismissed), not deleted; their past hours still count for pay.
- Ranks are stored as codes (FOR, SL, OP, LAB, WR, TD...) because Payroll matches codes; the screen shows words.
- A **0** ("Didn't work") counts as time entered everywhere, and shows as a 0-hour line on Payroll.

**Payroll**
- Superintendents approve each area-week (only from Friday, with nothing missing). Payroll exports include approved
  weeks only. Any later change to a week un-approves it.
- Overtime: hours past 40 in a week are 1.5×. **No** double time past 50. The only 2× is Grade 1 night hours
  (7 PM–7 AM on Grade 1 jobs).
- Welders get the welder per diem **on top of** the town/area per diem every day they work.
- Salaried people are not on Payroll Approval and their hours are left out of the hourly time file.
- Borrowed workers (owner, 2026-11-17): from the week of 11/9, someone whose company on Employees isn't Poly Distribution and who works a
  Poly area job (D04, FTW, ATM...) goes on their own area's / company's review (e.g. PIPELINE), not Poly's; Payroll's tabs follow it.
  The job's page still shows their time. The rule is `server/src/payTab.ts` (OWN_CO_FROM). People with no company stay on the job's area.
- Payroll Approval on a phone (≤ 640 px): one card per person, Mon–Sun in seven boxes (Miss = enter a 0), tap for the time
  lines as a list with Edit. Computers keep the table.
- Payroll Approval drop-down: anyone with change access there can **Edit** a time line (date, job, start, end, hours; first date kept in orig_date, re-imports skip moved entries); a limited login only on
  its own areas' jobs (PATCH /dash/payroll/entries/:id, fixer() in payroll.ts). The original is kept; the area-week needs approving again.
- The newest time import wins over overlapping entries (replaced ones are kept and can be restored).

**Lineup**
- Each login sees only its own areas, unless it sees every company. The switch "Lineup: every area" (Logins > role > Extras; owner 2026-11-18, for the
  Locusview login) lets a role with Lineup see every area's crews, on the Lineup and the Home Map tile. View only: changing stays held to their own areas.
- Entry columns are in the owner's order (2026-11-09 sheet): LV #, Foreman, Phone, Crew Size, Atmos FCC, Atmos Project #, Leak #, City,
  Address, Start, End, Tie In, New Leak, BC Job #, Type (billing), Work Type, Desc (optional). The Excel download keeps the workbook's order.
- Daily entry: a clicked row stays highlighted (blue); a filled-in row that differs from the crew's day before is tinted orange,
  the changed boxes outlined, and hovering shows old → new. Calendar: click a crew for a drop-down of every column for each day
  (Open all / Close all; "Open this day" under each day).
- Crews are cards (no table): two lines of labeled boxes, LV # … Leak # then City … Desc, wrapping on a phone; no sideways
  scrolling at laptop width (owner, 2026-11-09).
- **Off** and **Sod** buttons by Submit: empty the job boxes, put OFF / SOD in Address and submit the row. An Off/Sod day is
  skipped as "the day before" (↺ brings the last day the crew worked; no change marks).
- A **Map** tab shows the day's crews at their lineup addresses (same map as Jobs/Permits, Azure Maps key on the server).
- **Load from Excel** with "Keep what's already typed in" fills blank boxes on crews already entered; Start brings crews in with
  only their LV #, foreman and phone (owner, 2026-11-09: nothing else carries over); ↺ on a row brings its job, address,
  leak and project from the day before. The old Date column (by Desc.) is gone.
- Foreman/superintendent phone numbers are remembered. "Load from Excel" can load chosen days and leave crews already
  entered alone.

**Screens (owner, 2026-11-12)**
- Two round buttons top right of every page: Pop out, and Edit (Arrange / Add tiles on Home, Arrange tiles on other pages, Light /
  Dark / Match my device). Each person picks and orders the tiles on every page (saved on their login). Home has chart tiles
  (Add tiles → Charts; while arranging, 📊 turns a number tile into its chart and # back). The buttons are on every screen for
  everyone, Choose a company too; the Edit menu only offers what that person can do there.
- Columns: the Edit menu lists the tables on the page; each person ticks which columns show and drags them into order (saved on
  their login; Reset puts the page's own back).
- Needs your attention: each line opens the right page with the right filter. Full-access logins choose which kinds of lines show in
  their own box (Edit menu on Home, or "Choose what shows" in the box). The same panel has "Give lines to someone": pick a person and
  tick extra kinds of lines on top of what their access gives them (they see counts for their own company and areas; Bids needs the
  Money tag). Each change is in the access history. If they can't open that page, the line says so when clicked.
- New job numbers: every superintendent gets a line when job numbers are added in their areas (the jobs upload, or any job entered).
  It opens the list (each job opens its page); Got it clears it until more come in. Others can be given it like any line.
- OQs running out (owner, 2026-11-12): superintendents (their company and areas) and foremen (their crew from recent time) get a line
  when their people's required OQs run out in the next 7 days or ran out in the last 30, from the OQs company without the OQ pages.
  Tapping it lists the people; tapping a person shows their OQs (customer, task, date, and the OQ team's status). Names only, no IDs.

**Everyone has a Home (owner, 2026-11-12)**
- Home is in everyone's menu. A role whose access doesn't include the Home page gets a simple Home: Needs your attention (with
  announcements) and a button for each page they can open; no hours or time numbers. Fleet and Safety keep their own first pages.

**Announcements and phone notifications (owner, 2026-11-12)**
- Pencil menu → Messages: + New announcement (to everyone, or picked people, companies, areas or roles; Important shows red and buzzes phones),
  Sent announcements (who has read each; take one down or put it back). Who can send: full access and roles with the Send
  announcements tag (they also get a round megaphone button at the top right for a new one). Unread ones stay at the top of the
  Needs your attention box on Home (and on Choose a company) until Got it.
- Phone notifications: each person turns them on per device (pencil menu → Phone notifications). iPhones: add the dashboard to the
  Home Screen first (Safari → Share → Add to Home Screen), open it from there, sign in, turn on. They get announcements, and new
  Needs-your-attention lines (6 AM-7 PM) unless they untick that.

**Permits**
- The Permits page replaced the Poly Permits workbook. **Each company has its own permits** (all existing ones are Poly
  Distribution's). Superintendents send requests from Permit Requests and are told when theirs move.
- Expedite jobs are shown first everywhere. Locate tickets over 14 days old and permits expiring within 14 days are
  flagged. Permits are cancelled, not deleted (office can delete; deleted ones can be brought back).
- **Who sees what** (owner, 2026-11-18): anyone with the Permits page (View, or View + Change) sees every permit and every Traffic
  Control setup in their own company, and the Site Barricade rent check (it has no dollar amounts). A superintendent still changes
  only the jobs in their own areas; another area's job opens read only, and "My areas" in the Area filter shows just theirs. The
  expedite count on the menu and Needs your attention stay on their own areas. Loading the reports and the rent check notes stay
  with the office.

**Traffic Control** (owner, 2026-11-12; Jared runs it; `routes/tcp.ts`): a tab on the Permits page (Permits | Traffic Control).
- Status changes in one step (Change… on each row: set up today, taken off today, not set up yet, cancel); it fills in the dates.
- Sidebar folder **Permits**: Permits, Traffic Control, Permit Requests (also tabs on each). Owner-asked data corrections live in
  `TCP_FIXES` (tcp.ts): applied at start-up and to each tracker upload, so the sheet can't bring the old value back.
- Replaces Jared's "TCP Tracker Poly" workbook: one row per setup (a job can have several). Status from the dates like the
  sheet's: Removed > Overdue removal (on street past planned removal) > On street > Pending setup > Scheduled. Permits page access.
- While Jared still uploads the sheet, each upload matches rows by street then setup date; the sheet's filled-in cells win and
  nothing is deleted. Cancel keeps the row (restorable).
- Foremen and superintendents ask for a setup or removal from the job page (tag "Ask for traffic control", on the Foreman and
  Superintendent roles); planning the date answers it.
- **Rent check:** upload Site Barricade's Open Job Report; each open contract is matched to a setup (contract #, then street,
  then job #) and listed if still renting while our setup is off, not on Traffic Control, no PO, or another company's (ATM-) job.
  A contract missing from the newest report is closed on their side. Jared's note per contract is kept. Longhorn: not yet (no report seen).

**Jobs and leak sheets**
- The Jobs list has a **Created** column and a Created from/to filter (More filters). The date comes from the jobs file's
  date-created column (zzDateCreated / Date Created, loaded on Import → Jobs; it fills blank dates), else the day the job was
  added here (not the 2026-10-06 bulk load). With neither, it shows the first day time went on it, gray with a *.
- Leak sheets are loaded from inside the right company; areas are guessed from that company's jobs. A name in
  parentheses on the sheet wins ("Posey, William (Hunter)" → Hunter Posey).

- **Access in other companies** (Logins Change panel, one person at a time): add a company and tick its pages (or "Full access to
  X"). In that company they get just those pages and its whole data; the Choose a company screen lists it with their own.
- **Only their own company** (Logins, 2026-11-09): a box on positions set to Every company / Some companies, and on project
  managers. Ticked, each person sees just the company on their employee record (all of it). A PM keeps every page but loses
  Logins/Access/Backups.
- **Project manager** (Logins Change panel, 2026-11-09): its own box, separate from Full access (stored as users.position = 'PM').
  A PM can have full access, a position or hand-picked pages; the Logins list tags every PM. Setting access for many people
  at once leaves the mark alone.
- **Full access company by company** (2026-11-09): under Full access, "Only some companies" + the companies ticked (users.full_cos).
  Every page in those companies; Access in other companies works on top; Logins/Access/Backups need full access everywhere.
  The old "only their own company" mark reads as their own company ticked.

**Invoices** (the owner's page; only the logins in meta `invoice_users`: `jwarnecke` and `gsanders`, the GIVE list in
invoices.ts; each added once and logged)
- **Two tabs** (2026-11-10): "1 · Build invoices" and "2 · Review & billing". Review: Needs review → Approve → Mark sent →
  Mark paid (notes + history in invoice_events). The editor is a split screen with a live PDF preview (POST /dash/invoices/preview).
  A change to an approved invoice sends it back to review; sent/paid are locked until reopened. **Sent = billed:** a row in
  `invoices` (draft_id) so Job Costing counts the revenue, and the PDF in the job's Files (job_files.invoice_id); reopen/delete
  takes both out. "Billing by week" and "Costs with no revenue" replaced the Billing page (removed 2026-11-10).
- The invoice's time lines (Details) are editable and "+ Add employee" adds lines; the crew is worked out again on the server
  (POST /dash/invoices/relines, same 50-hour rule). Invoice only: nobody's time or pay changes. "Pop out PDF" puts the live
  preview in its own window for a second monitor.
- Pick the billing period: the jobs with time in it are listed (Man Hour only box, search); tick one, several or all and a
  draft is built for each. Jobs already invoiced for part of the period show it.
- **Bore logs** on the job dated in the period become Drilling lines from the poly bore rate sheet (size: service sizes bill
  at 2"; soil: rock/sandstone = Rock; a job with a single bore of 50 ft or less pays double), with the bore log copies
  attached. Drillers (Payroll's Drilling list / DRL area) aren't billed by the hour. Each bore log shows which invoice has it
  (also on the Bore Logs page, for invoice logins only); a bore log is put on one invoice only.
- Invoice header: no Agreement No or Contract Coordinator (owner, 2026-11-09). "Atmos Project No." (080.XXXXX) is filled from the
  job's Atmos Project # on the Lineup (by job #, short # + area, or street address) and tidied to 080.XXXXX.
- **Unit** invoices (service line leak unit rates): one per field ticket billed by unit (the superintendent's "Unit rates" box,
  or Make it unit / Make it man hour on review). Replacement (Insert/Short/Long/Retirement) and adders from the ticket;
  additional bellholes = bellholes - 1; downtime billed on the man-hour invoice. That day the man-hour invoice keeps only the
  welders' hours and everyone's downtime hours. PDF: unit page, then the field ticket's answers, then attachments.
- **Load field tickets** (Invoices): scans of the paper leak repair field tickets, one ticket per page, read by Claude, checked beside
  the scan and saved as that day's field ticket on the job (scan in its Files, the day's time tied to it). UNIT RATE ones get a unit
  invoice with the scan right behind it. The paper form has no bellhole count: fill in Additional Bell Holes by hand.
- **Call out** invoices: jobs with "call out" or "Grade 1" in the name (or the "Bill it as a call out" button) are laid out like
  the office CO workbook: 3 Man Crew (foreman's hours), Welder & Machine (each WR), Dump Truck & Driver n (each TD), each day
  premium hrs (7 PM–7 AM, Fri 7 PM–Mon 7 AM, holidays) and OT hrs; crew past three = Additional Labor at $89.25/hr; vendor
  bills as materials +10%. Checked against 01-D04-00664 9/10–9/11: $19,129.90 to the cent.
- Atmos **man-hour** invoices: pick a job and billing period; crew, hours and details come from the time. Standard = the first
  50 hours of each person's work week (Mon–Sun, all jobs, in order), the rest and holidays at the after-50 rate; welders at
  the welder rate. Materials at cost + 10%, drilling (bore rate by size/soil, double for a single bore of 50 ft or less),
  equipment (vac trucks), per diem nights. Everything editable; Save keeps a draft; the PDF = Summary, Labor & per diem,
  Materials/Drilling/Equipment, Details, then the attachments (files kept for every invoice, e.g. the task request, and the
  job's files such as the bore log copies). Rates (FY 2026 Atmos sheets) are under **Rates and attachments**; change them
  when Atmos's new fiscal year (Oct 1) rates come out. Grade 1 call-out and per-foot invoices are not built yet.

**Poly and Pipeline are built separately** (owner, 2026-11-17: they "do not share a lineup, jobs, or invoice format")
- Inside Pipeline these Poly pieces are hidden (Poly, the other companies and All companies keep them; nothing deleted): Lineup, the Crew board
  (and Poly's lineup crews on Crews), Bore Logs, Invoices (Atmos Poly), the leak-sheet loader and Leak timing on Jobs, and the leak repair field
  ticket on Time Entry (time on a Pipeline job never asks for it). Permit Requests and Job Requests are hidden in Pipeline too (owner, 2026-11-17: "Pipeline guys don't request their own permits
  and job numbers"; their Needs-your-attention lines and Home tiles go with them; + New job on Jobs shows only to Change on Jobs there). Permits and Traffic Control stay.
- Still to build for Pipeline (owner's answers): its own lineup (crews by project/spread, equipment on each crew, where on the route by station,
  the day's work plan); job details (project manager, superintendent, customer rep/inspector, bid items with unit prices, location/county/permits);
  its invoices (percent complete, time and materials, lump-sum milestones).

**Safety documents** (owner, 2026-11-18; the round **Safety** button at the bottom right of every page, for everyone signed in; `routes/safety.ts`)
- One search box finds the forms, the manuals, the handbook's chapters and words on any page of the PDFs; a manual opens in the browser's PDF viewer at that page.
- Manuals: full access drags PDFs into the panel (Safety Handbook, Specific Laws & Rules, the Utility Locate & Excavation Procedures...). Rename / Take off
  (kept, Put back). The files live on the server only, not in the code. A PDF with a table of contents ("Trenching ..... 87-1") gets its chapters listed.
- Forms filled on the dashboard: Pre-Excavation Check-list, Utility Damage Report (its back side), Excavation Safety Inspection Checklist, Hot Work Permit.
  Download PDF prints the paper form with the answers written on it in blue (plus the Inspection's soil-type back page and the photos). Blank PDF prints an empty one.
  Save keeps a draft only its maker sees; Turn it in sends it to the Safety team's **Safety forms** page (Safety company) and puts the PDF in the job's Files.
  After that only the Safety team (Change on Safety forms) or full access changes, voids or reopens it.

**Pipeline time: the week calendar** (owner, 2026-11-18; Time Entry inside Pipeline opens on "Week calendar", the old form is the "One entry" tab; `routes/pipeTime.ts`)
- Replaces the paper Daily Timesheet. Pick the job; the crew, their hours and the equipment come back from the last ticket on that job. Each person
  gets a letter like the paper: S Superintendent, F Foreman, O Operator, L Laborer, W Welder (saved as the title on their time). Tap the days on the
  calendar, type the daily job description, Save: everyone gets the same hours on every tapped day (or their own start/end). Anyone who already has
  time then is skipped and named. Foremen are held to the usual time window.
- The daily ticket per day (owner, 2026-11-18: it "possibly changes"): it starts from the last ticket on the job (description, equipment, materials).
  With several days tapped, each day has a tab and is "Same as" the day before; untick it to change that day. The next save starts from the last day saved.
- The day's ticket (Ticket button on a saved day): who and their hours, per diem, description, equipment (units and miles/hours, the sheet's list)
  and materials/outside services. Hours billed and the customer signature were left off (owner).
- Per diem ticked = asked of payroll, not paid yet. Payroll sees "per diem asks" on the Payroll page (and Needs your attention): type the amount and
  Approve (it becomes a per diem line added by hand for that day) or Deny. The list shows when the town rule or the welder per diem already pays that day.

**Project Management** (Pipeline, owner 2026-11-17; menu Jobs → Project Management, renamed from Projects the same day: on Pipeline jobs and projects are the same thing; `routes/projects.ts`)
- Pipeline jobs are big projects (miles, months). A job becomes a project with **+ New project** (or "Track as a project" on a Pipeline job's
  page): start date, target finish, route length, its **steps** (typed per project, no default list, each with planned feet and, for Money
  logins, a dollar amount) and **milestones** (target date, done date).
- **Foremen enter the feet their crew did on each step each day** (Enter footage, on the phone), only for the days Time Entry allows them
  (this week, last week until Monday 9 AM). Superintendents and the office can fix any line.
- % done per step = feet done ÷ planned feet. **Overall % is weighed by money** (each step's share of the dollars) once every step has an amount;
  until then each step counts the same. "Should be by today" = a straight line from the start to the target finish; more than 2 points under it
  = Behind.
- **Money** (full access + Money tag only): contract = the steps' amounts, change orders (pending / approved / rejected; approved ones make the
  revised contract), earned = overall % × revised contract, cost and billed to date from the NetSuite report on Job Costing.
- Superintendent roles were given Change on Projects and Foreman roles View + "Enter project footage" (once, logged). Nothing is erased:
  stopping a project, taking off a step, a footage line or a change order keeps it, and every change is listed on the project.
- Not built yet (owner said later): customer progress reports, daily reports, materials, inspections/test records.
- **Bid jobs only** (owner 2026-11-18): the page shows bid jobs from **bid lists**. A list is one person's (David Latimer's first); only you (the
  Architect) and the people you put on it see it, other full-access logins included. Each list has one **target profit %** at the top; each job
  shows bid price, revenue, target cost (bid price less the target), cost to date and cost used (from Job Costing), and profit %, with bars.
- **Poly Distribution** (owner 2026-11-19, PIN like Pipeline's): Poly has its own Project Management with one list, **"Poly Distribution"**. It
  fills itself: every bid marked **Won** on the Bids page goes on it (a Poly job, or not made a job yet); a bid that's no longer won comes off
  (kept). A won bid with no price or no job number shows "Needs a price" / "No job # yet" and the **To fill in** tile: anyone who can open the page
  types them on the job's panel (Fill in, then Save); every change is kept in that job's log. Once the Bids page has a price or a job, the Bids
  page's wins.
  - **Poly's BID jobs** come on too: every open Poly job whose description starts with BID (the purple Bid tag on Jobs), with its Job Costing
    numbers and a box to type its bid price.
  - A won bid with no job #: its panel suggests the BID jobs its name and address look like (tap one, Save). If nothing is close, **Request a
    job number** opens Job Requests with the address and town filled in.
  - **Mark complete** on a job's panel (with the day it finished). Each list shows two compact boxes on the same page, **Open** and
    **Completed** (owner 2026-11-19), each scrolling on its own; the Completed tile jumps to its box. Take the mark off the same way.
  - **Giving access:** Logins → the person → Given just to them → tick **Poly Distribution** under Bid lists (or the page's **Bid lists**
    button). That's all they need (no Project Management page or Money tag): that list's bid jobs and dollars, and every Poly Per Foot and
    Neighborhood Replacement job with its dollars. Nobody sees the Bid jobs tab until you put them on the list. Pipeline's lists don't show
    inside Poly, and Poly's don't show inside Pipeline.
  - **Per Foot and Neighborhood Replacement tabs** (owner 2026-11-19): Poly's Project Management has three tabs: Bid jobs (you and the Poly list),
    **Per Foot** (open Poly jobs whose description starts with PER FOOT) and **Neighborhood Replacement** (PER FOOT jobs with NR in the name;
    same prices). Superintendents and foremen with the page see the jobs in their areas. Each week the field fills the **weekly update** on the
    job's panel (+ Weekly update): the template's fields (week, super, foreman, FCC, change order, work done, est. % and date, traffic control,
    soil, pipe size and the feet laid THAT week, service lines short/long/insertion, steel plates each day, T&R). Foremen can enter or change this
    week (and last week until 9 AM Monday), like time; superintendents and the office any week. The dashboard adds the weeks up against the
    **scope footage** (set on the job's panel), flags jobs with no update last week, and (Money / the Poly list only) prices each update with
    the **Price list** button (the form's prices to start; 8" dirt, 12" rock and T&R had none yet). A saved update keeps the prices it was billed
    at. Revenue and cost come from Job Costing. Mark complete moves a job to the Completed box. **Upload** the form's Weekly Project Update sheet
    (Submissions tab) to load its past updates once (preview first; a second load adds only new ones). Every change is in the job's log.

**Job Costing** (from the NetSuite Job Profit report uploaded on the page; company by company since 2026-11-10: anyone with the Job Costing page who is held to a company sees only that company's jobs, totals and job-page card; uploading the report stays every-company only)
- Job numbers ending **-00000** are non-billable overhead accounts (yard, shop, non-billable time), not jobs. They're kept out
  of the job totals, the list and the charts, and shown as their own **Overhead** tile with "profit after overhead"
  (tap it to list them; searching finds them too).

**Bore Logs** (Poly Distribution)
- The drilling team fills in the Bobcat BORE LOG on the dashboard (menu: Bore Logs): the header, each rod's depth / S.S. /
  address, then print name, title and signature. **Save** keeps it to add rods as they go; **Sign and submit** locks it
  (then only full access changes it; voided, never erased). Download PDF prints it laid out like the paper form.
- Access: the "Bore Logs" box on Logins (Change to fill them in).
- A DRL foreman (rank FOR on Employees, DRL as job code or area) sees only the bore logs they entered themselves.
- **Approval:** a foreman's signed and submitted log waits for the **Bore Superintendent** (the position on Logins) or full
  access, who can change it, **Approve** it, or **Send back** to the foreman with what to fix (it returns to a draft). Logs
  submitted before approvals started (2026-11-09) were marked approved once.
- **Pre-bore checklist** comes first for every new bore log (+ New bore log, or Add Photo or File): read from the paper checklist
  when it's in the scan (to review), otherwise filled in and signed by both foremen on screen. A No answer = STOP, do not
  drill; it can only go on once they tick that their supervisor cleared it. It prints as its own page with the bore log.
- **Add Photo or File** reads a photo/PDF of a paper bore log with Claude into a new log for the foreman to check and save
  (needs `ANTHROPIC_API_KEY` set with `set-secret.ps1`; about 5–10¢ per log; the button is hidden without the key).
- **Copy in the job's Files:** every bore log whose Job # is a dashboard job keeps one PDF (type "Bore log") in that job's
  Files: the form, its photos, then the scanned paper pages. It's rebuilt each time the log is saved, changed or gets a
  document (a draft says "not submitted yet"); voiding it or changing its Job # takes it out of the old job. At each server
  start, logs whose job was added later get their copy. A log with a Job # that isn't on the dashboard isn't filed until
  the job exists or the Job # is fixed.
- The drilling crews (area/job code **DRL**) work in every area: a login with DRL in its job codes or Employees areas sees
  every Poly Distribution job. Their Lineup, Permits and Payroll Approval still go by DRL.
- **Time for a DRL login is only DRL's:** the time on DRL jobs and the time of the DRL guys — the **Drilling** list under
  Payroll settings → Special areas, plus anyone with DRL as their Employees area — on whatever job they worked; nobody
  else's time, even on jobs they can see. To add a driller, add them to that Drilling list. Payroll shows the DRL crew.
- **Bore Superintendent** position (Logins): the Superintendent's pages plus Bore Logs and Job maps (change). Put the
  person in it AND give them DRL (job code on Logins, or area on Employees) — without DRL they'd see the whole company.

**Field Tickets** (Poly Distribution; menu: Jobs > Field Tickets; owner, 2026-11-30)
- Every leak field ticket the crews fill in with their time on Time Entry, laid out like Bore Logs: week headings, then
  **By job**, **By foreman** (the ticket's Foreman box, else who saved it) or **Every ticket**. Each line: date and hours,
  address and leak #, foreman, type of work, crew and hours, with View, PDF and Photos. Filters: search, year, this week/month,
  foreman, type of work, status, photos. Download CSV.
- Access: the "Field Tickets" box on Logins. Given once (2026-11-30): Superintendent roles Change, Foreman roles View.
  A superintendent sees the tickets on jobs in their areas; the office (every company) sees all; a foreman (rank FOR or
  a Foreman role, with only View) sees only the tickets they saved or were on. Pipeline's daily tickets are not on it.
- **Approve** like bore logs: Change on Field Tickets approves (Undo approval puts it back). Until it's approved they can
  **Fix answers** on the ticket's panel (Save / Cancel); after that only full access. Every fix and approval is kept on the
  ticket's History with the before and after. Tickets dated before 11/30/2026 (when approvals started) show "From before
  approvals": not counted as waiting, but they can still be approved.
- Needs your attention: "field tickets waiting for approval" for logins with Change on Field Tickets.
- The PDF is the same one Download reports gives, with who approved it.
- **Paper tickets** (owner, 2026-11-30): superintendents and the office drag scans or photos onto the page (or Upload paper
  tickets). Each page is read by Claude (a few cents a page), shown beside the scan to check, then saved to its job and day
  like Invoices' loader: the scan goes in the job's Files, the day's time is tied to it. The panel's "Paper ticket" button shows it.
- **Round New button** (beside Safety, bottom right): New field ticket and New JSA in one pop-out (the old "+ New JSA" buttons
  moved into it). New field ticket: pick the job and day, then fill in the form or take a photo of the paper ticket (read, then
  checked). Comes with the "New field ticket button" tick on Logins (given once to Foreman and Superintendent roles); foremen are
  held to the time entry window and to their own jobs. A second ticket for the same job and day by the same person asks first.
- **My field tickets** on Home: the tickets the person saved in the last 3 weeks with where each stands; View, PDF, and they can
  fix their own until a superintendent approves it.

**Job maps** (every job's page, "Map: pipe route and events")
- Draw lines on the map (Pipe, Bore, Casing, Other) and drop events at a spot: Weld (weld #, welder, inspection,
  X-ray/report #), Tie-in, Bore entry / exit (can link that job's bore log), Valve, Fitting, Other, each with date, notes
  and photos. An event tapped near a line snaps onto it and shows its **station** (feet along the line from where it was
  started: 12+50 = 1,250 ft). Download CSV gives the weld log / everything on the map. Full screen works while drawing.
- Lines are drawn point by point (✏️ Draw a line) or **freehand** (〰️: drag along the route; "Move map" to pan meanwhile).
- An event snapped onto a line **belongs to it**: deleting the line deletes its events too (Undo brings all back), moving
  the line's points moves its events onto the new line; moving an event off the line un-ties it.
- **As-built (WDR) reports**: Jobs page → "Load as-built reports" (many PDFs at once) or a job's map → "Load a WDR report".
  Each exported WDR PDF is read from its text (no AI, no cost), matched to a job by the service-line address in the job's
  description (the project # is a shared work order, so it isn't used alone), and drawn from its GPS: bore path (depths
  in its notes, A/B ends), pipes with 2+ GPS points, fittings (tee = tie-in, EFV = valve), welds (no GPS of their own:
  placed at the fitting that lists them). Casing without GPS is noted on the bore. The PDF is attached to the first line.
  Loading the same report again replaces what it drew on that job (`src` = WDR key); hand drawing stays.
- Access: anyone who can see the job sees its map; the "Job maps" box (Change) draws. Superintendents have it (their
  areas' jobs only); full access everywhere. **Delete** (tap a line or event, Delete, tap again)
  hides it (kept in the database; Undo shows for 10 seconds); its photos stay.
- **Soil** (the owner, 2026-11-30, for the bore superintendent and the bid team): the "Show soil" box on a job's map, the Jobs page
  map, the Bids map and the RoboBid builder colors the USDA soil areas by **Kind of soil** (the owner: "put what kind of soil it is"; the key lists the
  kinds in view: Clay, Clay loam, Loam or silt, Sandy loam, Sand, Gravelly or stony, Thin soil over rock (rock within 20 in), City fill/water/pits;
  what fills most of the main soil's top 5 ft) or, with the other button, by **How hard to bore** (kept per device): red = hard rock within about 6 ft in most of the area, yellow = watch out (fat
  clay, gravel/cobbles, loose sand, soft rock, flooding or a high water table), green = easier ground, gray = city fill, water or pits
  (from about a county's width on: zoomed out the smallest areas are left off and the edges are smoothed; owner, 2026-11-30: "is there anyway the colors
  can show without having to zoom in so far"). "Soil at a spot" + a tap reads the soil there (layers, depth to rock, the USDA digging rating); "Soils along
  the route" lists each line's soils by station with the feet and % of each color. **Tarrant** and **Dallas** counties are loaded so far (USDA Web
  Soil Survey downloads TX439 and TX113, Sept 2026). Another county (owner, 2026-11-30: "an easier way that I can upload these zip files"): soil box > **Counties** >
  drop the county's zip from Web Soil Survey (Download Soils Data > Soil Survey Area) as it comes (full access); it's on the map at once,
  kept in the data folder, and the same county again replaces it. It is a general map
  (areas of about 10 acres, about 6½ ft deep): a heads-up for planning and bidding, not a site test. Read only; nothing is saved.

**Fleet** (company "Fleet")
- Everything comes from **Tenna exports** loaded by hand (the Tenna API is a paid add-on, not bought). Loads only add or
  update; nothing is removed by a load. Several exports can be loaded at once.
- The office can override an asset's status, yard and who has it; Tenna loads never undo that.
- Work orders are documentation on each asset only (no separate tab).

**Safety** (company "Safety")
- Incident Reports follow the First Call form; the Fleet company shows only vehicle accidents (MVA).
- JSAs and Daily Safety Audits are **Submit and lock**: after submitting, only full access can change them.
- **+ New JSA** (Choose a company and the sidebar) is only for foremen and superintendents (the owner, 2026-11-12): the "New JSA
  button" tag on a role in Logins (Foreman, Superintendent, Bore Superintendent have it). The server takes a new JSA only from that
  tag, the JSAs page with Change, or full access.
- Every signature can be drawn or typed.

**OQs** (company "OQs")
- The **OQ tracker workbook stays the master**; uploads update the dashboard. ISN Qualification Summary exports give
  every task's date per customer.
  ISN's export only saves the page on screen (a web page saved as .xls, people on Sheet2), so each upload **adds to** what's
  loaded: the people in the file are updated, everyone else keeps theirs (2026-11-12). Upload every page, or show all on one page.
- Required tasks are set on the **OQ Matrix** by **company → rank → customer** (rank = the Employees profile rank, not the
  workbook position). Only required tasks count toward dates. Superintendents need no OQs unless tasks are ticked for them.
- OQ Matrix **Every task**: one list per customer (workbook Matrix + ISN + tasks the OQ team adds or describes, meta `oq_custom_tasks`)
  to tick per company/rank. On a person's OQ panel the OQ team adds or takes off a required task **just for that person**
  (meta `oq_person_tasks`, on top of the rank's list; the Matrix shows the rank's own list). Owner, 2026-11-12.
- Poly people work **Atmos only**; for them the F series is the Fusion column.
- Unticking a task for a rank records a **Re-print** for everyone holding it: a blue "I05 Re-print 11/9" tag until it
  runs out, then "I05 Re-print" until marked Re-printed.
- **Where the data came from is never shown on screen** (no "last upload by…" notes); it's kept on the server.
- The OQ Team position can change everything on the OQ pages, and see Jobs and Employees for every company.

**Job Requests** (owner, 2026-11-10; `routes/jobRequests.ts`, page id `jobrequests`)
- Supers send in new jobs: company, job type, address/city, area, FCC, Atmos work order / project #, plus files ("What's the work?" box taken off 2026-11-10)
  (drag and drop). No need-by date or notes (owner said not needed). Anyone with Change on Permit Requests got Change on Job Requests (one time, logged).
- The office (full access in the company + Change on Jobs, OR the **Enter job requests** tag with Change on Job Requests, e.g. the
  Payroll admin role, owner 2026-11-12) opens a request: **Enter job** (new job #, or an existing one when
  ticked; files copied into the job's Files; no notes box) with an optional "Anything still missing?", and/or **Missing Info**.
- **Send to Permits** (owner, 2026-11-12): the office turns a request into a permit request on the Permits page (address, area,
  FCC, job #, needed by, expedite, note, files); the super who sent it follows it on Permit Requests. An address with an open
  permit gets it noted instead. A job entered later fills in the permit's job #.
- Missing Info is separate from entering (owner, 2026-11-10): a job can get its number and still wait on info. The requester's Home
  (and top of Job Requests) has a **Job Requests** chart: waiting on info (red, Fix it), with the office, and jobs entered in the
  last 14 days with their job numbers. A waiting-on-info row stays until they send the info; on an entered job the office then
  sees "Info sent in" (Home bar + list) until Got it. Files added to an entered request go into the job's Files too.
- Either side can cancel before the job is entered (kept under Cancelled, never erased). Requests belong to a company like permits (in_co / cur_co).

**Bids** (owner, 2026-11-10; `routes/bids.ts`, page id `bids`, ticked per login on Logins)
- Replaces the Bid Schedule workbook. Board: open bids by due date (past due, this week, next week, later, no date) with the
  workbook columns (scope/prints in hand, location, Atmos analyst, start / in service, drill bid, estimator); pre-bids list.
- Each bid keeps its job packet (drag and drop). "Read the packet" sends the PDFs to Claude, which fills only EMPTY boxes
  (marked yellow to check) and writes "What to watch for" points. Costs a little per read on the Anthropic account.
- Turned in (our price) -> Won / Lost (low bidder + price, % over low) / No bid. A won bid -> Make the job (office: full access
  + Change on Jobs): job made, packet copied into its Files. Tiles: due this week, pre-bids, waiting on results, win rate.
- Nothing before 7/4/2025 (owner, 2026-11-10: "dont need a record of it"): erased for good once (meta bids_purge_pre_2025_07_04)
  and the import skips it (BID_CUTOFF in bids.ts), so the Old tab no longer comes in.
- "Load Bid Schedule (Excel)" imports Active (open), Submitted Jobs (turned in) and Old (2022-23 with prices/low bidders);
  rows already there (same name + bid date) are skipped, so it can be loaded again.
- "Print upcoming bids": one landscape page (bidSchedulePdf.ts) of the open bids due from today on, by week; the type shrinks to fit,
  and if it still can't the page says how many more are on the dashboard (owner wanted just one page, 2026-11-10).
- **Map** (owner, 2026-11-30: "make a map for the bids and add it [the soil map] to that"): the List / Map buttons by the search. The map
  shows the bids of the view and search picked, colored by where they stand; each goes where its Location is (looked up once with Azure
  Maps and kept; only bids on the board, turned in, or bid in the last 15 months; a few each time the map opens, a fraction of a cent each)
  or where it was placed by hand. Dashed = only the town is known. Tap a bid: Open the bid, Soil here, Place it by hand (Change on Bids:
  tap the spot, Save location; "Back to its Location" takes the hand pin off). Show soil / Soil at a spot work as on the job maps.

**Legal: Claims** (company "Legal", owner 2026-11-24; `routes/legal.ts`, page `legalclaims`; who opens Legal is unchanged: Glen)
- Replaces Glen's "Bobcat Claims Tracker" workbook: every open and closed claim, demand, suit and recovery with the workbook's columns (date of loss,
  claimant, division, employee/driver, description, carrier and claim #, attorneys, reserve, paid, status, handled by, next action, next date) plus
  Closed, Notes and a link to the incident report (shown on the report's Legal box). The note at the top (retentions...) has its own Change button.
- The dollars show to everyone with Legal, Money tag or not (owner). Every save is on the claim's History; Remove keeps a copy (Removed, Put back).
- Upload the workbook on Claims (same Upload as the safety workbook; the server tells them apart): a preview of new claims and changed boxes
  (before -> after) to tick, then Load. Claims are matched by date of loss + the claimant's first word. A newer workbook can be loaded any time.
- Reminders: Needs your attention and the Legal Home tiles "Claims to act on" / "Open claims" when a claim's Next date is within 7 days or past.

**Look and feel**
- Every tile (number box) is clickable and opens the list behind its number.
- Each person arranges their own Home: **Arrange** to drag tiles and drag a corner to resize (a taller tile shows the list
  behind its number), **Add tiles** from any page they can open, incl. a **Map** tile; saved to their login (gridstack library).
- **Daily time entry**, **Who is entering notes** and **Latest entries** are tiles too (General Home): moved and sized with Arrange; an admin can take it off with ✕ and add it
  back from Add tiles (remembered on their login). Superintendents always have it.
  The Daily time entry tile shows one row per area (a person's own area, else where they worked most that week): people,
  % of weekdays with time (or a 0) in, who is missing, and % of entries with notes. Tap an area for its people, day by day.
- The expedite / new-request permit warning on Home is for the permits team only; admins add those tiles if they want them.
- Admins (full access) get no permit notifications at all (owner, 2026-11-06): no counts on the Permits / Permit Requests
  menu and no "updates on your permit requests" pop-up. The permits team and supers keep theirs.
- Every page must work on a phone (375 px wide, no sideways scrolling).
- Slide-out panels (openDrawer) open at least half the screen wide, with a Full screen / Side panel button beside them; the choice
  is remembered on that computer (owner, 2026-11-10). Phones: full width as before.

---

## 6. Things decided NOT to do (or not yet)

- No phone app (removed 2026-11-03; everyone uses the website).
- No IP restriction on the website (crews use it in the field) and no Microsoft-only sign-in (most crew have no
  Microsoft account).
- Document Inbox (emailed invoices, **vendor bills** and permits filed automatically; a scanned PDF of several vendor bills is
  split so each bill's pages go to its job, matched by the job # written on it, even by hand like D02-114, or the job
  address) is **on** (documents.bobcat@gmail.com). Only clear bills file themselves: anything the reader marks unsure, a job
  matched only by address, a missing bill # or total, or a file it was under 90% sure of waits on the card, where every field
  (pages, vendor, bill #, date, total, job #) can be changed before filing; a filed bill has Change (takes it back out).
  Safety (owner said go 2026-11-12): an emailed document files by itself only when its sender is on the **Auto-filing** tab's
  list AND Gmail confirms it really came from them, nothing in it gives the reader instructions, and it's under the limits
  (invoice $50,000, vendor bill $10,000; changeable there). Otherwise it waits with the reason; "Trust … and read it again"
  adds a held sender. PDFs a person drops on the page skip the sender check.
- **Ask the dashboard** (owner said go 2026-11-12; `agent/ask.ts`, page id `ask`, full access has it, others by the Logins box): a question in
  plain words, answered by Claude through read-only look-ups (jobs, hours, job costing, permits) that each run as the person asking (no
  Money tag: no job costing; company/area/own-time limits kept). A round **Ask** button bottom right on every page pops out a question box
  (the only way in: the full page is off the menu, owner 2026-11-12).
  Every question is kept (ask_log); 40 per person per day (ASK_DAILY_LIMIT); model claude-opus-5-5 (ASK_MODEL) with the fallback on.
  Prompt caching (2026-11-12): a marker on the instructions (look-ups + instructions reused 5 min across questions) plus request-level
  automatic caching for the look-up rounds; `ask_log.cache_read` / `cache_write` show what it saved.
- Supers/foremen OQ alerts (90 days ahead, on their Home) are built as a preview but not turned on.
- Usability ideas not built yet: "needs attention" cards on each person's Home; loading OQ workbook + ISN exports in one
  drop; several leak-sheet PDFs at once; Tenna scheduled emails through the Document Inbox.

---

## 7. Rules for whoever changes it

- **Never** put a password, key or secret in a file, a chat, or a command line. Use `set-secret.ps1`.
- **Never** open the company X: drive from the project or from Claude; copy the needed file to a local folder first.
  Don't open files marked privileged/confidential.
- Change the live data only through the dashboard or through code that runs once (marked done in the `meta` table),
  deployed like any other change. Don't hand-edit the live database.
- Prefer "soft" deletes (kept and restorable). Ask before any permanent delete.
- Ask before anything that adds cost in Azure.
- Test on a copy (local `DATA_DIR`), then deploy. Delete local copies of real data (employee files, exports) when done.
- Server checks access on every route (`can(w, page, level)` in `server/src/access.ts`); the page hiding things is not
  security.

---

## 8. Using Claude Code to keep building it

Most of this dashboard was built with Claude Code. To continue that way:
1. Install Claude Code and open this folder.
2. Claude reads `CLAUDE.md` (in this folder) automatically: the technical background, how to test, and the rules above.
3. Describe what you want in plain words; review what it proposes; say "go" before anything is deployed.

---

## 9. When moving the code (section 1, #1)

Do **not** copy these into GitHub or any shared code location (they hold real employee data or are rebuilt):
`server/data/`, `server/node_modules/`, `server/dist/`, `dashboard/timeentry.db*`, `*.xlsx` employee/login files in
the top folder, and anything under `backup` logs. The live data is on the server and in the backups; the code doesn't
need it.
