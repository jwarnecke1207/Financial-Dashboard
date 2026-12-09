---
name: dashboard-bids
description: "Bids page (2026-11-10) replacing the Bid Schedule workbook — board by due date, job packets read by Claude, won/lost results, won bid → job"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-17T21:29:05.079Z
---

Bids page (page id `bids`, server/src/routes/bids.ts) built and DEPLOYED 2026-11-10.

- Owner picked all four: bid board by due date (+ pre-bids), job packet per bid (drag-drop), Claude reads the packet and fills empty fields, results (our price / low bidder / won-lost) with won bid → job.
- Access: new "Bids" page ticked per login (owner's choice); making the job = full access + Change on Jobs.
- Import: owner wants ALL of the Bid Schedule workbook (Active, Submitted Jobs, Old 2022-23) — done via the page's "Load Bid Schedule (Excel)" button (skips rows already there). After deploy the owner needs to load it once and tick Bids for the estimators.
- 2026-11-17 (owner): Drill bid and Estimator removed everywhere (list, form, printout; old values kept in the table) and replaced by Soil type (Dirt/Rock, `bids.soil`) and a materials box (`bids.materials` Y/N). Same day renamed "Bobcat provides materials": **Y = Bobcat supplies** (old answers swapped once, meta bids_materials_bobcat). LIVE.
- The packet reader was only tested for errors locally (no Anthropic key on the PC); the first real read happens live.

**Why:** estimators get job packets and a bid due schedule; owner wants it on the dashboard.
**How to apply:** related [[dashboard-job-requests]], [[dashboard-access-model]], [[dashboard-leak-sheets]] (same Claude-reading pattern).
