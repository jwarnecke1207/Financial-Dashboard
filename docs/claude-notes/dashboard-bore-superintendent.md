---
name: dashboard-bore-superintendent
description: "Bore Superintendent position (2026-11-06) + DRL logins see every job but only DRL's time (DRL jobs + people assigned DRL); fixed a leak where DRL logins saw all company time"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-06T20:08:40.364Z
---

The user asked: "a Bore Superintendent Role that can see and change DRL but sees all of the jobs. Not the time but the jobs themselves."
- Position "Bore Superintendent" made once (access.ts, meta `pos_bore_super_added`, logged): the Superintendent position's pages + borelogs edit + jobmap edit, limit company, same home.
- dash.ts `timeScopeOf(w)`: a company-limited login with DRL in codes/areas (allAreas) gets every job (codes null) but time/live/notes/0s only for jobs coded with its codes/areas or people whose Employees areas include them (the drillers, on any job). Before this, a DRL login saw ALL the company's time — that was a leak, now fixed.
- payroll.ts who(): a DRL login's codes = its codes ∪ areas (never empty → never the whole company).
- Supers can only edit/delete entries they made (ownEditable), so changes were already safe.
- Setup per person: put them in the position AND give them DRL (job code on Logins or area on Employees). Without DRL a company-limited login sees the whole company.
- Follow-up (user: "he needs to be able to see all of the DRL guys time too"): "DRL guys" = Payroll's Drilling special area (pay_group_members code DRL, seeded 10 people; editable in Payroll settings → Special areas) + rank-based special areas; timeScopeOf adds them. Test: DRL login sees all 1,457 of the 10 drillers' rows (= admin), 1,486 total of 34,992.
Test copy result (first version): DRL login 3,774 jobs (= admin), 521 time rows vs 34,992; payroll 10 drillers vs 146; D04 super unchanged.
DEPLOYED 2026-11-06 (server-only change; page version stayed d286e4b1ed42).
Related: [[dashboard-access-model]], [[dashboard-bore-logs]].
