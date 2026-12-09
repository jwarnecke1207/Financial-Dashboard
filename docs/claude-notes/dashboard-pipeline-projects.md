---
name: dashboard-pipeline-projects
description: Pipeline Projects page + Poly pieces hidden in Pipeline (LIVE 2026-11-17); owner's answers on Pipeline lineup/jobs/billing still to build
metadata:
  node_type: memory
  type: project
  originSessionId: cb656300-575c-447c-b41f-b14b8e1aca21
  modified: 2026-11-17T20:18:17.919Z
---

Owner (2026-11-17): Pipeline is project-based (miles, months) vs Poly's couple-day jobs. Asked what to build first, they picked a combination of
footage-by-step progress, budget vs cost + change orders, and schedule/milestones. Answers: foremen enter progress daily on phone; inside only
(no customer report yet); Pipeline isn't tracked anywhere today; NO default step list (typed per project); overall % weighed BY MONEY.

Built as page `projects` (routes/projects.ts), LIVE 2026-11-17 (owner said go; commit 689aeda).

**Why:** first piece of the Pipeline build-out; later pieces the owner deferred: customer progress reports, daily reports, materials,
inspections/test records.
**How to apply:** build later Pipeline features on the projects tables; ask before adding a default step list or changing the money weighting.
Owner, same day: Poly and Pipeline "do not share a lineup, jobs, or invoice format". LIVE 2026-11-17: Poly pages/pieces hidden
inside Pipeline (Lineup, Crew board, Bore Logs, Invoices, leak sheets/timing, leak field ticket). Still to build, owner's answers: Pipeline lineup =
crews by project/spread + equipment + station range + daily work plan; jobs = PM/super/customer rep, bid items w/ unit prices, location/county/permits;
billing = percent complete, T&M, lump-sum milestones (NOT unit price). Owner didn't share a sample sheet yet.
Related: [[dashboard-job-maps]], [[dashboard-money-access]].
