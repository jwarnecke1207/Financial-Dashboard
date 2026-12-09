---
name: dashboard-time-history
description: "Time History clean-up 2026-11-06 — opens on This week with quick ranges, shared entries table without Block/Rank columns (Time = in–out, rank in words, job tags), bulk bar only when ticked"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-06T19:35:51.201Z
---

The user asked to clean up Time History and said "all" to seven suggestions:
1. Opens on **This week** (S.hf.fresh → weekStart..+6; set on first visit and on company switch); quick buttons This week / Last week / This month / All (histRange). Clear goes back to This week. The employee page's "time history" link still opens all dates for that person.
2–5. The shared `entryTable()` (Time History, job page, employee page, drill-downs, Time Entry recent list) is table.et: Date · Employee (rank in words via rankWord) · Job (kind tag/Overhead, description via jobDesc, equipment, ticket, "Block N", notes) · Time ("7:00 AM – 3:00 PM", sorts by start) · Hours. No Block or Rank columns. On phones (≤520px) date, name + rank and time stack in the first column; Employee and Time columns hide.
6. The select/edit/delete bar (#bulk) shows only once an entry is ticked.
7. Filters on one line (From, To, Employee, Job, Rank shown as words, Clear).
DEPLOYED 2026-11-06 (version 3a335b9be8de).
Test data's time stops 2026-10-20, so This week is empty on the test copy; live has current time.
Related: [[dashboard-jobs-tab]], [[dashboard-job-costing]].
