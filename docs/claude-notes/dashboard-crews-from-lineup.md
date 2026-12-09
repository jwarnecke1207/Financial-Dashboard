---
name: dashboard-crews-from-lineup
description: "Crews page builds crews from the Lineup page: every BC number that week = a crew led by its foreman (LIVE 2026-11-11, bdda8b3)"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-11T21:52:51.728Z
---

Owner (2026-11-11): "there should be a crew on the crews page associated with every BC number on the lineup. Use the lineup to place the
foremen and then work from there. The BC number is tied to the foreman."

Built: crewLineup.ts `weekLineupCrews(week)` reads lineup_sections for Mon–Sun; every LV # matching /^[A-Z]{2,6}-?\d{1,4}$/ is a crew;
foreman = the one on most days (matched by the Lineup row's emp = users.external_id, else matchName; "Name - rig" → Name); a foreman under
two BC numbers leads the one with more days (the other shows empty with "leads X more days"). GET /dash/crew-lineup?week= returns
source "lineup"; no Lineup that week → the old crew_defs workbook (source "workbook"). Front end findCrews keeps empty lineup crews as cards
(why empty: no time / foreman not matched / leads another). Crew names and moves key on the BC number. Related: [[dashboard-lineup-columns]].
