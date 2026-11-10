# Bobcat Dashboard: Overview for IT

Nov 10, 2026 · @Joseph Warnecke

The dashboard is a custom web app on one Azure virtual machine, which I built with Claude Code. It has no live connection to FileMaker, company servers or mapped drives: data comes in by people uploading exported files.

## 1. Azure hosting and accounts

Everything runs in one pay-as-you-go subscription that I set up with my company email, in its own Azure directory (not Bobcat's main Microsoft 365 tenant). Today I am the only owner.

| Question | Answer |
| --- | --- |
| Account and subscription | "Azure subscription 1" (pay-as-you-go), signed in with my Bobcat email, in a separate directory created for it |
| Owner and admins | I am the only owner. No one else has administrative access as far as I know (confirm in Azure: Subscription, then Access control (IAM)) |
| Services used | One Linux virtual machine (Ubuntu 24.04, 2 CPU / 4 GB) with its disk and public IP; an Azure Backup vault; Azure Maps (map pictures); a Microsoft Entra app registration for "Sign in with Microsoft" |
| What runs on the VM | Two Docker containers: the dashboard (Node.js) and Caddy (HTTPS with a free Let's Encrypt certificate) |
| Web address | https://bobcat-dashboard.southcentralus.cloudapp.azure.com (no company domain yet; connect.bobcatcontracting.com was discussed, not set up) |
| Cost | About $40–45 a month |
| Outside services it calls | Microsoft (sign-in), Azure Maps, Anthropic's Claude API (reads PDFs and scanned forms), and a Gmail mailbox for the Document Inbox |
| Where the code is | A private GitHub repository, jwarnecke01/bobcat-dashboard (my personal GitHub account), with full version history since 11/10/2026. The working copy is a folder in my OneDrive. Employee data, login files, databases and seed data are kept out of GitHub |
| Old host | Railway: closed on 11/10/2026. The old railway.app address no longer works; only the Azure address is used |

Server access (SSH) is limited to one key on my PC, and the Azure firewall only allows SSH from the office internet address.

## 2. Sign-in and access

Every login is created by hand on the dashboard's Logins page, and every login must use two-step sign-in. A Microsoft account alone does not get anyone in.

- **How people sign in:** a username and password made for the dashboard, or "Sign in with Microsoft" for logins that have a Microsoft account linked. Some logins are set to Microsoft only.
- **How Microsoft sign-in is restricted:** it uses the separate Azure directory above, and coworkers are invited into it as guests. Even then, the dashboard only lets in a Microsoft account that an admin has linked to an existing login.
- **Two-step sign-in:** required for every login (an authenticator app code). Microsoft sign-ins that already passed Microsoft's own second step count as two-step. Five wrong tries locks the login.
- **Permission levels:** per page, View or Change, plus whose data a login sees (their own time, their company and areas, some companies, or every company). Named positions (Superintendent, Foreman, Permits team, Safety team, Fleet Manager, OQ Team) hold shared sets of these. "Full access" is the admin level and is given company by company. Job Costing also works company by company: a login held to one company sees only that company's jobs.
- **Adding and removing people:** done only by the Architect on the Logins page: create, change access, turn off login, reset passwords and two-step sign-in, unlock. I am the Architect; it is set in code, cannot be granted from the page, and full access no longer opens Logins (since 11/10/2026). Logins are turned off rather than deleted, and every access change is recorded in an access change log, along with a sign-in log.
- **Who has access and who is admin:** the live list is on the Logins page, which only the Architect can open (filter to Full access for the admins). I'll attach the current list.

Security basics in place: HTTPS only, strict security headers, no cross-site access, sign-in tokens signed with a secret kept only on the server.

## 3. Data and FileMaker

FileMaker data arrives only by hand: someone exports a file from FileMaker and uploads it on the dashboard's Import page. Nothing connects to FileMaker, the Bobcat server or mapped drives.

**What comes in from FileMaker** (Excel or CSV exports, uploaded by a full-access login; a preview shows what will change before anything is saved, and the same file can be loaded twice safely):

- **Time entries:** date, employee number and name, job number, rank, start, end, hours, notes.
- **Jobs:** job number, description, date created.
- **Team members:** employee number, name, company, rank and related fields.

**Other files people upload:**

| Source | What it feeds |
| --- | --- |
| NetSuite Job Profit report | Job Costing |
| Tenna exports (hours, miles, service, fuel) | Fleet |
| OQ tracker workbook and ISN exports | OQs |
| Atmos leak sheet PDFs | Leak jobs and permits |
| Bid Schedule workbook and bid packets | Bids |
| Invoices and permits emailed to a dedicated Gmail mailbox | Document Inbox, which files them to jobs |

**Records created only in the dashboard:** the lineup, permits and permit requests, job requests, bids, JSAs, daily safety audits, incident reports, bore logs, job maps, invoices made there, payroll approvals, and the files attached to any of these. For these the dashboard is the only live copy; the backups below are the other copies. Most pages can export to CSV or PDF.

**JSAs** are filled in on the dashboard (phone or computer), with the crew's and the competent person's signatures drawn on screen. The dashboard makes the PDF. There is no separate original unless a crew also fills in paper. A submitted JSA locks, and one entered by mistake is voided, not erased.

**Where it is stored:** one SQLite database file plus a folder of uploaded files, both on the virtual machine's disk. No Azure database or blob storage service is used.

**How long it is kept:** indefinitely. Almost every delete is a "soft" delete that can be undone. Two known exceptions:

- A newer time import replaces overlapping time from an older one; the replaced entries are kept and can be put back.
- On 11/10/2026 the owner had bids from before 7/4/2025 erased for good (they were imported by accident).

## 4. Development and maintenance

I develop it with Claude Code (inside the Claude desktop app), and changes go live several times a week. The app runs entirely on Azure; nothing on my PC is needed for it to keep running. Since 11/10/2026 every change is also saved, with its history, to the private GitHub repository.

- **AI tools:** Claude Code in the Claude desktop app. The Claude account is on a Team plan (I'll confirm it is the company's subscription). No one else is known to be contributing code with AI tools (I'll confirm).
- **How a change goes live:**
  1. The change is made in the code folder on my PC.
  2. It is tested on a local copy that uses test data, never the live data.
  3. I approve it.
  4. A deploy script copies the code to the server over SSH, rebuilds the dashboard container and checks it is healthy. People see a "new version, Refresh" bar within 5 minutes.
- **Live data changes** (fixes, clean-ups) are made the same way, as a one-time step in the code that records that it ran, never by editing the database by hand.
- **What runs on my PC:** a scheduled task that copies a nightly backup zip from the server (see Backups), plus scripts I run by hand to deploy, set server secrets, restore a backup and open the firewall to a new office IP. Secrets (passwords, keys) are set straight on the server and are not stored in the code.
- **Documentation:** two files in the code folder. HANDOFF.md covers the accounts, everyday jobs, every business rule decided so far and the handover steps. CLAUDE.md is the technical guide that Claude Code reads.

## 5. Backups and recovery

The main backup is Azure Backup of the whole server every night, but no tested restore is on record. The code now has two copies: GitHub and OneDrive.

| What | How often | Kept | Where | Notes |
| --- | --- | --- | --- | --- |
| Whole server (Azure Backup) | Nightly, 2:00 AM Central | Daily 30 days, weekly 12 weeks, monthly 12 months | Recovery vault in the same Azure subscription | Restored from the Azure portal |
| Data zip (database + files) | Nightly, when my PC is on and signed in | As many as the folder keeps | My PC | Skipped when no one is signed in (last ran 11/6/2026) |
| Data zip on demand | Any time | Downloaded by the person | The Backups page (full access) |  |
| The code | Every change, when uploaded |  | Private GitHub repository, plus the OneDrive working copy | Full version history since 11/10/2026 |

**Restores:** a restore script exists for the data zip (it moves the current data aside, never deletes it), but no test restore of the server or of a zip is on record (I'll confirm). A test restore onto a spare machine is recommended.

**Gaps to close:** the GitHub repository should move from my personal GitHub account to a company-owned organization, and the nightly zip should run on a company machine that stays on, saving to a shared location.

## 6. Open items

A few answers need me, and most of the handover risk is that the accounts sit with one person.

- [ ] Confirm no one else has owner or admin rights in the Azure subscription and its directory.
- [ ] Confirm the Claude Team plan is the company's subscription, and whether anyone else uses AI coding tools on company apps.
- [ ] Attach the current list of dashboard logins and who has full access (Logins page).
- [ ] Confirm whether any restore has ever been tested.
- [ ] Add a second Azure owner, and make sure billing is on a company card.
- [ ] Move the GitHub repository from my personal account to a company-owned GitHub organization, with a second owner.
- [ ] Give a second person their own SSH key for deploys and full access on the dashboard, and decide whether they should also be Architect (today only I can manage logins; changing it takes a code change).
- [ ] Run the nightly backup copy on a company machine that stays on.
- [ ] Decide on a company web address (for example connect.bobcatcontracting.com).
- [ ] Consider turning on Azure's Trusted Launch and periodic update checks for the server (both flagged by Azure Advisor).
