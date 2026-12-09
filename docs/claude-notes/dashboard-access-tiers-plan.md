---
name: dashboard-access-tiers-plan
description: "2026-11-11 owner wants Logins rebuilt as reach tiers (own time>crew>area>company>all) with View/Edit/Approve per tier, per page, per area, per company; Money box kept. Decisions made, nothing built yet."
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-11T20:39:36.083Z
---

Owner (2026-11-11): "we HAVE to fix this logins thing. This is getting way too complicated. I want tiers of access. from bottom to top:
only their own time > only their own crew > only their own area > only their own company > all companies. I want each to have a check
box for view, edit, approve... I want to be able to give anyone i choose the ability to see anything at anytime, so along with the tiers,
i want an easy view, edit, approve choice for every page, area, and company. keep the money box".

Decisions (AskUserQuestion answers):
- A tier for EACH action: pick a tier for View, one for Edit, one for Approve (e.g. view own company, edit+approve own area).
- Roles = starting points only: pick a role to fill the boxes, then change any box per person; editing a role later doesn't change people already set.
- "Own crew" = their crew on the Crews page, "but they should be able to select anyone else in their area if they need to".
- Switch-over: convert everyone's current access so nothing changes, show before/after first, can be put back (like the 2026-11-11 one-role switch-over; access_copies keep copies).

Scope measured: reach logic lives mostly in dash.ts (66 uses), access.ts (26), lineup.ts (24), permits.ts (13), payroll.ts (10), then
leaks/jobRequests/jobCosts/importTime/attention/approval and small uses elsewhere. Who today has ONE limit (none/companies/company/own)
+ codes/areas; per-action reach and a "crew" limit are new everywhere. Next step was to present a phased plan + screen mockup, then build.

Plan agreed (owner said "start step 1"): Step 1 = new form + converter + before/after check, nothing changes. Step 2 = new person screen on
Logins + role editor with the same boxes (roles = templates). Step 3 = separate View/Edit/Approve reach per page + "own crew" tier
(time, Payroll Approval, Lineup first, then Permits, Jobs, Fleet...). Approve box only on Payroll Approval + Bore Logs (boreapprove tag →
Approve on Bore Logs). Automatic rules kept: Fleet Manager MVA only, DRL sees every area's jobs, OQs company reach, Time Entry roll-out pause.

Step 1 LIVE 2026-11-11 (c5b017f); waiting on the owner to report the live list's "Different" count before step 2: server/src/access2.ts (Access2 type, toV2 converter, legacyOf, checkSame across every
company context, v2Words, roleStart); access.ts withLegacy/LegacyRec stand-in record + grantsFrom; dash.ts GET /dash/access-tiers/check
(Architect); index.html Logins card "New access setup: before and after" → tiersCheckDrawer(). Test copy with 30 seeded setups: all 48 +
851 Employee-card logins the same in every company (a 1-company "allowed" list counts as equal to that company). Full access in some
companies becomes all pages + those companies (company = first listed, rest as extra companies "their pages").

Back keeps filters: DEPLOYED 2026-11-11 (402da25).
Also still open: why Jesus Camargo can't see Lineup (couldn't read live DB; asked owner to check Logins → History or approve a read-only look).

2026-11-11 later: owner said "forget about those last two. we're good" (the Tenna link/attachment check and reporting the live before/after list): stop reminding. Step 2 not started; only resume if the owner asks.
