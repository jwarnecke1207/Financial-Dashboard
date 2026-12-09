---
name: dashboard-job-costing
description: Job Costing page clean-up (2026-11-06): -00000 overhead split out (done, #1); suggestions 2-6 offered, not chosen yet
metadata:
  type: project
  modified: 2026-11-12T14:32:18.677Z
---
The user asked to "clean up the job costing page" (2026-11-06). Suggestions offered: 1 split -00000 overhead from jobs; 2 active jobs by default (~2,000 of 3,131 Poly rows inactive); 3 filters down to Search/Company/Area + quick views (All, Losing, Under 30%, Costs-no-revenue = 288 unbilled) with "More filters"; 4 table without sideways scroll (drop per-row Count checkbox, trim "BID - ", Class/Last cost into detail); 5 one-line report-age banner (orange after 14 days); 6 chart fixes (hide empty class rows, bars drill down).
- The user chose **only #1** ("go with 1"; DEPLOYED 2026-11-06, version 5fd462391c95): isOverhead = job # ends -00000; jobs-only KPIs/charts/list, Overhead tile with profit after overhead, tile toggles the overhead list, search finds both, CSV has Kind column.
- Then the job list ("i dont like the way it looks"; user picked "Clean table + profit bar" over cards / grouped-by-area): table.cj with Job (number + tags, address · manager under it, cut off with …), Revenue, Costs, Profit, Margin bar (green ≥30, amber 0–30, red <0, "no revenue yet"); no per-row Count checkbox (leave-out is in the job panel); 50 per page; Revenue/Costs hidden under 900px, bar hidden under 520px. That covers most of #4. DEPLOYED 2026-11-06 (version bf457f8e05d9).
- Kind tags (user: "BID=Bid, PER FOOT=Per Foot"): JOB_KIND / KIND_RE / cjKinds in index.html read the code at the front of the description (BID, PER FOOT, HOUR→Hourly, VAC, CO/COG1, CPSV, WRO, RST, LOC; "VAC&WRO" = two), colored pill.kind, code stripped from the description line. Short codes need a dash after them (so "Hour Glass Dr"/"Coit Rd" don't match). Names from the user: CO = Call Out, VAC = Vac, CPSV = Copper Service, WRO = Welder Only, RST = Restoration; LOC = no tag ("dont worry about LOC"). DEPLOYED 2026-11-06 (version 0f9d48544ac0).
- Then "do that to all of the jobs": jobTags/jobDesc/jobKindsOf (from S.JOBS id+desc) on the Jobs list, job page title (tags beside the number) + subtitle, job panel, Jobs map popups, a customer's jobs, global search (kind name in words). New job lists should use jobTags(j) + jobDesc(j). DEPLOYED 2026-11-06 (version 6f43122d4c9f).
- Man Hour (user: "anything that doesnt say anything or says MAN HOUR is Man Hour"): "MAN HOUR" code, plus manHourByDefault = Poly Distribution jobs with no code, except -00000 overhead, non-billable and LOC. Other companies get tags only from codes. HOUR stays "Hourly": the user says Hourly and Man Hour are different in their industry — never merge them. Limiting Man Hour to Poly was approved; the user will find out how the other companies' jobs work before any default there. DEPLOYED 2026-11-06 (version a457238561b9).
2026-11-12 owner chose the rest ("lets start with job costing clean up"): #2/#3/#5/#6 BUILT, committed 512a543, DEPLOYED 2026-11-12 (version 1c72b53b63e9)
: cf.status 'active' default ("Active jobs only" box), CJ_VIEWS quick views (all/losing/under30/norev/leftout, with
counts), More filters (class, PM, cost update after), one-line report-age pill (orange >14 days), charts: empty rows dropped, rows tap
through (data-cgo company|area|cls|pm|job). Profit after overhead shows only when status all + view all (overhead is company-wide job
to date; active-only made it look like a loss).

COMPANY BY COMPANY (2026-11-10, owner: "Jeremy Christian needs to see job costing but only for Poly Distribution") — DEPLOYED 2026-11-10 with the Access→Logins merge: jobCosts.ts costScope(); a login with the costing page that isn't every-company sees only its current company's job_costs rows (list, job page card, leave-out); upload stays every-company only. Front end: costing module no longer admin-only; company select locked; no upload button. To give Jeremy: on Logins either Full access in Poly Distribution only, or tick Job Costing with his data limited to Poly.

2026-11-11 (LIVE, 4a8d9ba): Job Profit loads UPDATE instead of replace: projects in the file updated/added, others keep their numbers;
job_costs.report_at per project (pendingInvoices = Inbox invoices after each project's own report_at; meta job_costs_report_at dated
the 13,102 live projects to the 11/10 report). Reason: NetSuite emails saved searches only up to 10,000 rows / 5 MB ("[TRUNCATED -
LIMIT REACHED]"); owner is making a filtered copy ("Job Profit Report – emailed", Save As). Emailed reports flagged truncated or with
exactly 10,000 rows wait on Import → Reports by email. Don't list system@sent-via.netsuite.com as a report sender (shared by all NetSuite customers).
