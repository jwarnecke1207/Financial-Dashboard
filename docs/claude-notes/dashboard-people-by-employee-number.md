---
name: dashboard-people-by-employee-number
description: "Bobcat dashboard rule (2026-10-15): data is linked by employee # (users.external_id), names are only what's shown"
metadata:
  node_type: memory
  type: feedback
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-10-15T19:51:37.876Z
---

User (2026-10-15): "i need this to drive off of employee numbers. I want the names to be the ones that are prominent when you look at it but i need the data driven by the employee numbers."

Done so far: Lineup stores `emp` on each foreman/super (names refreshed from the number on read; old rows linked at startup), superintendent areas match by login's external_id; employee searches treat a number (or "Name #1234") as an exact employee # match (client empHit/empNoIn, server payroll exactNo); CSV exports carry "Employee #" (not the internal user id); Employees list has an Employee # column.

2026-10-19: the user clarified this is mainly about TIME IMPORTS (their time files carry employee numbers; many employees share names, e.g. two Esteban Canos #4464/#4257). importTime.ts now matches rows with a number ONLY by number (a new number goes to the single numberless same-name record, else a new employee); re-importing moves entries an earlier name-match put on a namesake (willMove/moved) and flags numbers whose app name shares no word with the file name (nameDiffers). Fix for live data = user re-imports affected weeks with Add employees ticked.

2026-10-19: Employees page has "Update from file" (team import: matches by #, adds new, turns off people not in the file, reads Area column) and "Revert to last update" (team_imports table stores a before-snapshot; reverts newest-first; added people are turned off, not deleted). User asked for this revert ability explicitly.

2026-10-19 Dismissed: the user's employee file has an Active/Dismissed column (header varies; detected by values). Dismissed = users.active 0 + users.dismissed_at date; UI says "Dismissed" everywhere (was Terminated). Dismissed people are kept under Employees > Show: Dismissed, never offered for time entry (server refuses too), left out of Overview attendance/crews/lineup pickers, and standing every-day per diem stops from dismissed_at. Their past worked hours still count in payroll/job totals (decided so they get paid; offered to user to hide).

**Why:** names vary between HR and time systems and get edited; employee numbers are the stable key payroll uses.
**How to apply:** any new feature that links or matches people must key on employee # (fall back to the internal id/name only when a person has no number), show the name in bold/prominent and the # small. Related: [[dashboard-access-model]].

Time import manual matching (2026-10-19): preview lists 'Employees to match' with fuzzy suggestions (both directions), Add as new, Skip, or search anyone (GET /dash/import/people when no company loaded). ?matches={key: userId|'new'|'skip'}, key '#ext' or 'n:lowercase name'. Matches are saved in table import_matches on import and applied first on every later file ('new' forgets one).

Team members import on the Import page has the same matching cards (2026-10-19): sends JSON (vnd.bobcat-team+json) with matches; server returns notMatched (new people with no close name, first 150) besides possibleDuplicates; matching one app person to two file rows is refused. Team matches give the person the file's employee # (and name/rank if those options are on), so no saved-match table is needed.

Time import crash fix (2026-10-21): misfiled() no longer moves a namesake's entry onto the right person when that person already has the identical entry (UNIQUE user/job/date/start/end made the whole import fail with 'Server error'); those are listed as wrongCopies ('Time that may be on the wrong person') for the office to check/delete.

Time import log + revert (2026-10-29, the user asked for "the last update thing" on Payroll, like Employees' "Last update from a file"). Each time import that adds, moves or notes something writes a time_imports row with by, file (from the X-File-Name header), date range, summary, and a snapshot {added entry ids, moved [[id, prev uid]], notes ids, users created}. GET /dash/import/time-history requires payroll or import access plus every company; it falls back to meta last_time_import for imports before the log existed (no revert for those). POST /dash/import/time-revert/:id requires import edit; newest first. It deletes the added entries (copies kept in deleted_entries as "(revert import)"), moves moved entries back, deletes the notes, and turns off created people who have no time left. UI: #p-imp box on Payroll (timeLastHtml/timeRevert) with a two-click Revert.
