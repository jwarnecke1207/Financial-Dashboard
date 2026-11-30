# Bobcat Dashboard: Overview for IT

Nov 11, 2026 · Joseph Warnecke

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
| Where the code is | A private GitHub repository, jwarnecke01/bobcat-dashboard (my personal GitHub account), with full version history since 11/10/2026, and a second copy kept in step on every save: jwarnecke1207/Financial-Dashboard (since 11/30/2026). The working copy is a folder in my OneDrive. Employee data, login files, databases and seed data are kept out of GitHub |
| Old host | Railway: closed on 11/10/2026. The old railway.app address no longer works; only the Azure address is used |

Server access (SSH) is limited to one key on my PC, and the Azure firewall only allows SSH from the office internet address.

## 2. Sign-in and access

Every login is created by hand on the dashboard's Logins page, and every login must use two-step sign-in. A Microsoft account alone does not get anyone in.

- **How people sign in:** a username and password made for the dashboard, or "Sign in with Microsoft" for logins that have a Microsoft account linked. Some logins are set to Microsoft only.
- **How Microsoft sign-in is restricted:** it uses the separate Azure directory above, and coworkers are invited into it as guests. Even then, the dashboard only lets in a Microsoft account that an admin has linked to an existing login.
- **Two-step sign-in:** required for every login (an authenticator app code). Microsoft sign-ins that already passed Microsoft's own second step count as two-step. Five wrong tries locks the login.
- **Permission levels (simplified 11/11/2026):** every login has exactly **one role**. A role decides which pages someone can open (View) and change (Change), and whose data they see. The roles are **Full access**, **Employee** (everyone with no role: only their own time) and named roles such as Superintendent, Foreman, Permits team, Safety team, Fleet Manager, Drilling and OQ Team. People in a role held to one company also have their own company and areas (job codes). Full access can be given for every company or only some. Per-person page exceptions, holding two roles at once, and extra pages in other companies were removed. Everyone was switched to one role with nothing changing in what they could see, and the switch-over can be put back. Job Costing still works company by company. Approving submitted bore logs is a tag on a role ("Approve bore logs", like Money), not tied to the role's name.
- **Money:** costs, revenue, pay amounts and rates, per diem, invoices, bid prices and fuel cost are shown only to full access and to roles with the Money tag (for example an Estimator role, and later Accounting). This is enforced on the server, not just hidden on screen: Job Costing, the Document Inbox, Invoices and Bids refuse anyone without it (the Bids page does not even show for them), and other pages leave the dollar amounts out, including Fleet work-order costs and a job's contract when it is written as a price (superintendents see per diem in days and rig pay in hours on Payroll Approval). The Employee role can never be given Money, Bids or OQs.
- **Sections borrowed from other pages follow access too:** a job's files show bore logs only with Bore Logs, permits only with Permits, and invoices, vendor bills and field tickets only with Money; an employee's trucks show only with Fleet; today's lineup on the maps only with Lineup; the search bar lists employees and jobs only to people who can open them.
- **Adding and removing people:** done only by the Architect on the Logins page: create, change access, turn off login, reset passwords and two-step sign-in, unlock. I am the Architect; it is set in code, cannot be granted from the page, and full access no longer opens Logins (since 11/10/2026). Logins are turned off rather than deleted, and every access change is recorded in an access change log, along with a sign-in log. Roles are managed on one screen (Logins, then Roles and access): change a role's pages and it changes for everyone in it, search to add someone to a role (it replaces their old one), or take them out (they become an Employee). Before any access change, a copy of what the person had is kept and can be put back from their History on Logins. Merging two employee records can carry a role or pages over only when the Architect does it.
- **Who has access and who is admin:** the live list is on the Logins page, which only the Architect can open (Roles and access lists everyone by role and downloads as a spreadsheet). I'll attach the current list.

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

**What changes on its own:** the Document Inbox checks its Gmail mailbox every 5 minutes and files clear invoices and permits to their jobs (anything it is unsure of waits for a person). Addresses are looked up on Azure Maps to place jobs and permits on the map. One-time clean-ups ship with an update and record that they ran. Nothing in the dashboard deletes records on a schedule.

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
| Whole server (Azure Backup) | Nightly, about 8:30 PM Central (every night succeeded, checked 11/12/2026) | Daily 30 days, weekly 12 weeks, monthly 12 months | Recovery vault in the same Azure subscription | Restored from the Azure portal |
| Data zip (database + files) | Nightly, when my PC is on and signed in | As many as the folder keeps | My PC | Skipped when no one is signed in (last ran 11/6/2026) |
| Data zip on demand | Any time | Downloaded by the person | The Backups page (full access) |  |
| The code | Every change, when uploaded |  | Private GitHub repository, plus the OneDrive working copy | Full version history since 11/10/2026 |

**Restores:** a restore script exists for the data zip (it moves the current data aside, never deletes it), but no test restore of the server or of a zip is on record (I'll confirm). A test restore onto a spare machine is recommended.

**Gaps to close:** the GitHub repository should move from my personal GitHub account to a company-owned organization, and the nightly zip should run on a company machine that stays on, saving to a shared location.

## 6. Open items

A few answers need me, and most of the handover risk is that the accounts sit with one person.

- [ ] Confirm no one else has owner or admin rights in the Azure subscription and its directory.
- [ ] Confirm the Claude Team plan is the company's subscription, and whether anyone else uses AI coding tools on company apps.
- [ ] Attach the current list of dashboard logins and who has full access (Logins, Roles and access, Download CSV).
- [ ] Confirm whether any restore has ever been tested.
- [ ] Add a second Azure owner, and make sure billing is on a company card.
- [ ] Move the GitHub repository from my personal account to a company-owned GitHub organization, with a second owner.
- [ ] Give a second person their own SSH key for deploys and full access on the dashboard, and decide whether they should also be Architect (today only I can manage logins; changing it takes a code change).
- [ ] Run the nightly backup copy on a company machine that stays on.
- [ ] Decide on a company web address (for example connect.bobcatcontracting.com).
- [ ] Consider turning on Azure's Trusted Launch and periodic update checks for the server (both flagged by Azure Advisor).
