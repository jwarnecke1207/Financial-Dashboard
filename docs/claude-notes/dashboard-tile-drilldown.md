---
name: dashboard-tile-drilldown
description: Every dashboard tile is clickable (user asked 2026-10-22). Shared drillDrawer for time/pay lines; tiles over existing lists filter/sort and jump to them
metadata:
  type: feedback
---
The user wants tiles (KPI boxes) to drill down to the data behind their number ("take the underlying data and make the tiles clickable"). Done on 2026-10-22 for Payroll and then every other page. Live since deploy 2cb8ed23.

- Helpers in web/index.html:
  - tapTile(attr, key, label, value, sub) makes a `.kpi-tap` button with data-<attr>; with no key it makes a plain tile. CSS adds a "›" after the label.
  - drillDrawer(o) is the shared panel: groups By person/day/job/area, with search, CSV, and "open" links to a person or job. o.big chooses the headline: hours, money, people, jobs or days.
  - entriesDrill(title, S.ENT-entries, {by, big, sub}) and payTileDrawer(kind, qs), which reads /dash/payroll/tile.
  - scrollToEl(sel) jumps instantly; smooth scrolling didn't run in tests.
- Pages:
  - Home general (htile): week/last week/crew/jobs.
  - Permits home: Finished goes to pq.view 'done'. The field home's stage tiles go to Permits, or to Requests without the permits page.
  - Job page (jtile) and person page (etile) open entries drills.
  - Time History (htk): Entries jumps to the table; the others open drills.
  - Crews (ctk), Duplicates (dpk: sets the level or hidden filter), Job Costing (cktile: sorts the table by rev/costs/profit, profit ascending), Billing (bktile: sets bf.show; nr jumps to #br).
- Not clickable on purpose: the import preview tiles, and the job-costing revenue/cost/profit tiles on a job page (single NetSuite totals with no lines behind them).

**Why:** the user wants to see what makes up any number.
**How to apply:** any new tile should use tapTile plus drillDrawer, or filter and jump to an existing list. Check that the list total equals the tile.
