---
name: dashboard-payroll-approval
description: "Bobcat dashboard Payroll Approval (2026-10-19): 0-hr days, no missing weekdays, superintendents approve area-weeks, payroll exports only approved"
metadata:
  type: project
---

User (2026-10-19): supers must tick "approved" for their area's week before it can be paid; foremen enter 0 hrs for guys not working; "no way for them to be missing time".

- routes/approval.ts: day_marks (user_id,date,reason) = 0-hr day; payroll_approvals (area, week Monday, fingerprint). Area = job-number area (jobArea). Expected people per area-week: assigned areas, anyone with time on the area's jobs that week, numberless-area people whose last 4 weeks were mostly there; not dismissed, not admin logins w/o time. Weekday with no time anywhere and no 0 = Missing.
- Approve only from Friday and with 0 missing; fingerprint of the week's entries + 0s → any later change shows "changed since approval" and drops it out of exports.
- Page 'approval' (Time group; SUPER_DEFAULT approval:edit). Time Entry has "Didn't work (0 hrs)" mode (POST /dash/day-marks). Supers can click Missing / "0 for all" on the approval grid.
- Payroll: banner of area-week approval; export-time and export-pdrig drop unapproved area-weeks unless ?unapproved=1 (payroll edit + every company only, checkbox on Payroll).

- Mobile app (/mobile, Expo, run via Expo Go) has the same "Didn't work (0 hrs)" mode on New Time Entry (POST /dash/day-marks). 2026-10-19 user: point the app at the live Railway site — mobile/src/config.ts default is now https://bobcat-time-entry-production.up.railway.app (EXPO_PUBLIC_API_BASE_URL overrides). Expo wouldn't start in Claude's environment, so the mobile UI was only type-checked.

**How to apply:** anything that changes time should keep working with the fingerprint (no hooks needed). Related: [[dashboard-access-model]], [[dashboard-people-by-employee-number]].

Approval grid rows open a drop-down (2026-10-19) of that person's time lines for the week (all areas: date, job, area, start-finish, hours, equipment, notes, entered by) plus their 0s; API rows carry lines/zeros (withLines in approval.ts).

Approval grid also shows Payroll's marks (2026-10-19): gold +hrs Grade 1 2x, orange OT shading (past 40; red past-50 removed 2026-10-26), PD and Rig per day, columns 2x Grade 1 / OT / Per diem / Rig, area totals, and 'Pay lines, as on Payroll' in the drop-down. Numbers come from payroll.ts payFor() (buildWith, no filters), counted for lines whose job area = the approval area.

Payroll page tiles (2026-10-22): EVERY tile is clickable (`data-ptile` emp/reg/dbl/pd/rig/ot; review scrolls to #preview). They open payTileDrawer(kind, qs) with lines from GET /dash/payroll/tile?<page qs>&kind=..., which use the same build() filters, so the list total equals the tile (verified). Each pay Line has `why` (area rule / job-name rule / welder / standing / added by hand / rig 'N hrs × $rate' / OT '1.5× / 2×'). The drawer offers By person, day, job, or job area, plus search and CSV.

PD/RIG export (2026-10-22, the user asked): salaried standing per diem (per_diem_standing.always = 1) IS included in the PD/RIG CSV/Excel. It used to be excluded as "goes through payroll". Its weekday-with-no-time lines (Line.always) are added even when the area-week isn't approved, since there's no time to approve. Example: Diego Cerritos Arroyo #4788, $50 every weekday on 01-ATD-00000.


OVERTIME RULE (corrected by the user 2026-10-26): weekly hours past 40 are 1.5×, with NO double time past 50. The only 2× is Grade 1 night hours (7 PM–7 AM on CO - Grade 1 jobs), which still count toward the 40. In payroll.ts weekly OT, sg.ot = part(2400, Infinity) and sg.dt = 0. The dt/dt50 fields are kept but always 0, and the UI and Excel no longer show a '2× (over 50)' column. Pay-line exports (REG/DOT) were never affected; DOT was always Grade 1 only.

SALARIED (2026-10-26, the user asked; on 2026-10-27 also left off the Home "Daily time entry" calendar): users.salaried is set by a checkbox in the employee edit form or bulk "Mark salaried" on Employees (office/unlimited only; POST /dash/employees-salaried). Salaried people are NOT on Payroll Approval: not listed, never missing, and their time is left out of the area's hours and fingerprint. Areas left with nobody (e.g. ATD) aren't listed. Their pay lines skip the approval filter in exports (approvedOnly), and their hours are left OUT of the hourly Time CSV (export-time), since they're paid salary. Per diem still goes in the PD CSV. Separate from salaried standing per diem (per_diem_standing.always).

Payroll "Compare to week before" (2026-10-27): the #pcmp button opens payCompareDrawer(qs) using GET /dash/payroll/compare. That runs buildWith twice: the page's period, and the same number of days just before, with the same filters. It returns totals (employees, regular, double, hours, over40, perDiem, rig) plus per person [before, now] (h, ot, pd, rig) and per job area. The drawer offers By person/area, a Show filter (hours changed, per diem changed, only this week, only the week before), sortable columns, and CSV.

0s ON PAYROLL (2026-11-03, the user asked "it needs to move over to all of the payroll stuff as a 0"): buildWith in payroll.ts adds a 0-hour "Regular Hourly Pay" line (job "", jobDesc "Didn't work (0 hrs): <reason>", Line.zero) for every day_marks row, unless that person has time that day. Its area = first assigned area, else weekData(week).homes (same rule as Payroll Approval); its sections = that area, so area filters, tabs and approvedOnly follow the approved area-week. It shows on the Payroll list/calendar (0 + reason), Excel/CSV master, area tabs, PDF, and Payroll Approval pay lines. It is NOT in the payroll-system time import CSV (export-time skips 0 units, and the line has no job code). Offered to the user to add it there if wanted.
Home "Daily time entry" calendar (2026-11-03): /dash/data now returns `marks` [uid, date, reason, by] (day_marks for the listed people), the client keeps S.MARKS, and a day with no time but a 0 shows a green "0 <reason>" (state 'zero'), not Missing. The user wants a 0 to count as "time entered" everywhere.
Supers fix pay lines (2026-11-03, the user asked "superintendents to be able to edit their guys Pay Lines in the payroll tab"): GET/PATCH /dash/payroll/entries use fixer() in payroll.ts. The office (payroll edit + unlimited) can fix any entry. A company-limited login with payroll view + (approval edit or payroll edit) can fix only entries on jobs whose area is in lineupAreas(w) (job codes, assigned areas, Lineup), in their company, and can't move time to another area's job. They can change job/start/end/hours, the original is kept, and the change un-approves that area-week (fingerprint). No Delete for supers. The client gate is payFixer().

WELDER PER DIEM (2026-11-03, the user asked): welders (rank WR, meta per_diem_welder, $75 live) get the welder amount EVERY day they work as its own Per Diem line on their first job ("Welder per diem" / "..., on top of the town rule"), ON TOP of the highest town/area rule (e.g. $120 + $75). It used to be max(town rule, welder). In payroll.ts buildWith per-diem loop; the Per diem rules card text says so.

DIEGO PD FIX (2026-11-04): Payroll Area filter (area=) puts each person in their home area by hours (homeOf); someone with no hours (Diego Cerritos Arroyo #4788: standing $50 always on 01-ATD-00000, no time) had home "" so ANY Area pick dropped him from Excel/PD-RIG/PDF exports. Now fallback = assigned area (users.areas) else the line's job area. Verified on a copy of the 11/04 nightly backup (then deleted).

EDIT TIME FROM THE DROP-DOWN (2026-11-09, user: "the superintendents need to be able to edit the pay lines. so when the click into a certain employee, they should be able to edit the time"; DEPLOYED 2026-11-09): Edit button on each time line in the drop-down (d.canEdit) -> inline date/job/start/end/hours form (date added same day: orig_date column, no future dates, importTime movedFrom so re-imports do not re-add moved entries; Payroll "was" note shows old date) (aq.edit) -> PATCH /dash/payroll/entries/:id. fixer() now allows approval-change (or payroll-change) logins without the Payroll page; limited ones only their lineupAreas jobs (company checked only when limit 'company'). Original times kept (orig_*); changing time voids the area-week approval via the fingerprint. Test tokens need name in the JWT (edited_by).

PAY AREAS (2026-11-11, LIVE): src/payTab.ts payTabber() decides the area (tab) hours go under, used by Payroll (Line.tab: Excel/PDF tabs,
Area filter, approvedOnly, /approvals) and Payroll Approval (weekData remaps e.area, areasWithTime, overtime/pay lines on the card).
ATM = Poly Distribution employees only (users.subsidiary_id); Poly people's hours on non-Poly-area jobs -> ATM; non-Poly people's ATM
hours -> their first assigned area on Employees, else company name (e.g. PIPELINE). Pay groups (DRL, WR) never moved. Only dates >=
PAY_TAB_FROM 2026-11-02 so older approvals keep their fingerprints. Must stay identical on both sides or approved lines drop from exports.
