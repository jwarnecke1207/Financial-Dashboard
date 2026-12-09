---
name: dashboard-pipeline-time
description: Pipeline week calendar on Time Entry replacing the paper Daily Timesheet; S/F/O/L/W letters; per diem asks approved by payroll (2026-11-18)
metadata:
  node_type: memory
  type: project
  originSessionId: 42bf7fb4-c2ab-4a78-afea-dce7d3ac34cf
  modified: 2026-11-18T13:28:07.601Z
---

Owner (2026-11-18) wants Pipeline crews off the hand-written Daily Timesheet: tap days on a week calendar, same hours for the whole crew (crews stay together for weeks).

Owner's answers: letters S F O L W = Superintendent, Foreman, Operator, Laborer, Welder. Keep equipment (units + miles/hours), materials/outside services, daily job description. Leave off Hours Billed and the customer signature. Per diem = "the recommendation thing": the foreman ticks it, the payroll person approves or denies.

Built in routes/pipeTime.ts + `PW` in index.html. Tested on a copy and the access tests pass. LIVE 2026-11-18 (commit 5eb88fa).

**Why:** the paper ticket is slow and hand-written; Pipeline projects run weeks with the same crew.
**How to apply:** related [[dashboard-pipeline-projects]], [[dashboard-payroll-approval]], [[dashboard-field-ticket]] (Poly's ticket, a different form).
