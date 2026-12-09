---
name: dashboard-paid-holidays
description: "Paid-holiday rule in payroll (2026-12-02): Thanksgiving, Dec 24, Dec 25, Jan 1 = exactly 8 HOL hours; owner's answers"
metadata:
  node_type: memory
  type: project
  originSessionId: 7b558703-889c-469b-ade5-cc290f3f849c
  modified: 2026-12-02T13:55:29.178Z
---

Owner asked 2026-12-02 for paid holidays in payroll. Their answers (asked, not assumed):
- Who: hourly (not salaried) people with time anywhere in the holiday's week, Poly and Pipeline.
- Worked it: exactly 8, whatever was typed (typed time kept, not paid). No per diem/rig that day.
- Not counted toward the 40 for overtime. Weekend holiday = not paid (not moved).
- Hours file earning code HOL; job = their area's -00000 overhead (area worked most that week).
- Apply to Thanksgiving 2026 (Nov 26) too, even though that week was already past.
LIVE 2026-12-02 (commit 42e0908). Built in rules.js + payroll.ts (see CLAUDE.md "Paid holidays"); not yet confirmed whether the payroll company's code really is HOL or which cost code it wants (kept 10000 Direct Labor).
Related: [[dashboard-payroll-approval]]
