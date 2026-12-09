---
name: dashboard-per-foot-tabs
description: "Poly Project Management tabs Per Foot + Neighborhood Replacement — weekly update replaces the field's form; owner's answers 2026-11-19"
metadata:
  node_type: memory
  type: project
  originSessionId: 39ae3919-0c0f-4869-b3a4-a855665f814b
  modified: 2026-11-19T19:37:13.717Z
---

Poly's Project Management got tabs (2026-11-19): Bid jobs (Architect + Poly list), **Per Foot**, **Neighborhood Replacement** (routes/perFoot.ts).

Owner's answers: the field (supers, foremen) fills the weekly update on the dashboard, replacing the "Weekly Project Update" form they used (a web form logging to a Submissions sheet with a JSON Payload column); the sheet's past updates are loaded once by upload (newest revision only); footage on an update = feet laid THAT week; NR in the job name = Neighborhood Replacement, same prices as Per Foot.

**Why:** "for the per foot jobs, they have a footage on the scope and we charge by foot of pipe laid."

**How to apply:** prices live server-side only (meta pf_prices; started from the form's Per-Foot Detail prices; 8" dirt, 12" rock, T&R had none). The old form wrote 1 ft to mean "none"; the loader makes it 0. Some old weeks look like running totals (Terrell Ph. 2/3): fix on the job panel, not by hand in the DB. Jobs whose Jobs description lacks "PER FOOT" (Morrell St, West Boyce Ave in older data) don't show until their description is fixed. BID/Hourly rows of the sheet were left out (a possible follow-up: weekly updates on Bid jobs). Related: [[dashboard-bid-projects]], [[dashboard-pipeline-projects]].
