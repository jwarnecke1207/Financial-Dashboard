---
name: dashboard-efficiency-audit
description: "2026-11-10 efficiency/redundancy audit — what was fixed and deployed, and the remaining findings the owner hasn't picked yet"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-10T20:42:31.336Z
---

Audit run 2026-11-10 (three read-only reviews: server speed, page speed, duplicates/dead code). The owner picked fixes 1, 2, 5 and the team-import merge; all DEPLOYED and pushed to GitHub (de2650c, fda5ea3).

Done:
- live_rev counter (db.ts triggers on dashboard-entered time_entries, time_entry_equipment, equipment name, jobs, users company/areas/merged/active). /dash/live?v= returns {same:true}; /dash/data sends liveRev. Page skips rebuild on same, redraws every 5 min anyway.
- equipmentNamesFor in batches of 5,000 (SQLite 32,766-variable limit).
- Indexes users(external_id, active), time_entries(job_id, date), (user_id, date).
- Second batch (33de48d, deployed): reloadLists() + /dash/data?light=1 for small saves; Billing page/home/routes removed (NOT_ROLLED_OUT empty); Time History /entries/update keeps orig_* + edited_by like Payroll.
- Third batch (228e0bd, deployed): payroll build reused 20s (forgetPayroll on every non-GET); approval weekData 28 days + byUser/areasOf once; bore PDF fileBoreLogSoon 15s debounce; TIME_PAGES/seesTime (no time for logins without time pages); removed forward.ts, PUT /logins/:id/active, PUT /oq/pos-tasks, cors.
- Fourth batch (8b7b0ae, deployed): Crews lineup boxes fill on open; htWeek memo; HT_TTL lk 15 min. Permits in_co() measured at 0.2 ms/query for 2,455 permits: skipped on purpose (not worth touching ~30 queries).
- One team import: Import > Team members opens teamUpdateDrawer (Employees "Update from file"); Accept/Deny per person + PM option moved there. "Turn off people not in the file" stays ticked by default (owner: "leave it ticked").

Cleanup (ea148b8, deployed): 12 one-time meta migrations + bore paper import removed (all confirmed run in the test copy of live); src/shared.ts (HttpError, addDays, LOGO); lev from fuzzy.ts; front-end saveBlob(). AUDIT FINISHED. Left alone on purpose: two CSV quoting styles (merging changes output), ~10 open-in-new-tab copies (each differs).

**Why:** owner asked "do another audit of ineffieciencies and redundancies"; they choose items one batch at a time.
**How to apply:** offer the remaining items when the owner asks what's next; don't redo the audit from scratch. Related: [[dashboard-handoff]].
