---
name: dashboard-time-dupes
description: Find duplicates (Payroll + Time History) finds overlapping time per person and identical entries on look-alike names; delete/undo/not-a-duplicate
metadata:
  type: project
---
Added 2026-10-22 at the user's request ("a find duplicates function for the time/ payroll"). Live on Railway (deploy 3b649e74).

- Server: server/src/routes/timeDupes.ts, mounted at /dash/time-dupes. Needs no data limit plus Time History or Payroll view. Changes need Time History edit.
- GET ?from&to (max 93 days, &all=1 includes dismissed) returns `same` and `names`.
  - `same`: per person and day, entries whose times overlap, grouped. Kind exact or overlap. extraHours is sum minus max for exact, sum minus clock cover for overlap.
  - `names`: identical job/date/start/end on two users whose names are alike (nameAlike: same, subset of 2+ words, same words reordered, or Levenshtein ≥ 0.85).
- POST /ok {key, undo} stores time_dupe_ok. Keys: 's:<ids>', or 'n:<uidA>-<uidB>' meaning two different people.
- POST /restore {ids} re-inserts from the deleted_entries snapshot (new columns restored_at, restored_by; equipment links aren't restored).
- Deleting uses the existing /dash/entries/delete, which keeps copies.
- UI: timeDupesDrawer(range, after) is a wide drawer (940px) opened by the "Find duplicates" buttons on Payroll (#pdupes, unlimited) and Time History (#hdupes). It has two-click Delete, Undo, "Not a duplicate" / "Two different people", and "Delete all N from #x" for namesake pairs.
- The test copy showed Esteban Cano #4464 and #4257 sharing 108 identical entries (Apr–Oct). Possibly a real namesake issue to raise with the user.

Related: [[dashboard-people-by-employee-number]], [[dashboard-payroll-approval]].

Time import: the newest upload wins (2026-11-03, the user asked "overlaps to be overwritten by the newest upload"). In importTime.ts POST /time:
- haveByDay holds the entries in the file's date range for each person and day. An entry is the same as a file row if it matches on job/hours/start (±2 min), OR matches on orig_job_id/orig_hours/orig_start, i.e. it was fixed on Payroll since.
- fixedHere(): a row whose entry was fixed since counts as "already in the app" and is not re-added (that gap existed before this change).
- replace: entries for the same person and day that overlap a file row and aren't the same as any row. Source doesn't matter: typed-in ones are flagged "typed in" in the preview.
- In the real run they're deleted first: copy into deleted_entries "(replaced by a newer time import)", snap.replaced. time-revert restores them from deleted_entries (putBack).
- The preview shows "Will be replaced by this file (N)" with the old → new times.
