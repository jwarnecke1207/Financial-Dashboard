---
name: dashboard-jobs-tab
description: "Jobs tab clean-up 2026-11-06 — Customer and Status columns removed, one-line rows with tags, Overhead tag, kind filter buttons, More filters, close bar only when ticked"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-06T19:26:27.226Z
---

The user asked to clean up the Jobs tab ("We dont need the customer column") and said "all" to the six suggestions:
1. Customer + Status columns removed (Status was set on 2 of 3,774 Poly jobs; Closed shows as a tag).
2. Rows like the Job Costing list: job # + kind tags (+ Overhead / Closed), address · contact under it, then Hours and Last worked (table.jl; on phones Last worked moves under the address).
3. -00000 accounts get the blue Overhead tag (isOvhJob).
4. Kind buttons (#jkinds, S.jobQ.kind) with counts under the current filters: All, each tag, Overhead, "No tag"; one tap filters the list and the map.
5. Worked from / to / by moved under "More filters" (S.jobQ.more; opens by itself when one is in use, button shows the count).
6. The close/reopen/delete bar (#jbulk) shows only once a job is ticked; the how-to moved to the header checkbox's tooltip.
DEPLOYED 2026-11-06 (version 43ad817ad040).
CREATED COLUMN (2026-11-06, user: "a column on the jobs list for when it was created so that i can filter out jobs that should be open"; DEPLOYED 2026-11-06): jobs.opened (new column) from the jobs import's date-created column (zzDateCreated, Date Created, Created...; fills blanks, ?update replaces). /data job array idx 13 opened, 14 added = date(created_at) unless that day had 200+ jobs (the 2026-10-06 bulk load: 6,960 of 6,987 jobs). Client j.cr = opened || added (if not after first time) || first time worked (j.cg = gray *). Created column + Created from/to in More filters (S.jobQ.cfrom/cto), sortable. On the test copy only 3 real dates; 2,219 first-time stand-ins; 1,552 none. Real dates need the user's jobs export with its created column (asked).
Related: [[dashboard-job-costing]] (JOB_KIND tags).
