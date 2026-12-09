---
name: dashboard-crew-board
description: "Crew board on the Crews page: who is on each crew NOW, draggable name bars; loaded from the owner's Crew Master Tracking Sheet (2026-11-13)"
metadata:
  type: project
---

2026-11-13: the owner gave "CH Accounting\Crew Master Tracking Sheet.xlsx" (sheets D01 D02 D03 D04 D06 DRL; Master/LV empty; Safety =
Patrick, head of safety, not a crew) and asked for crews as movable bars. Decisions: the owner's moves are the FINAL SAY (not re-derived from
time); only superintendents and office adjust (Change on Crews; supers only in their own areas; workbook load = office/every company).
Owner's answers: Joseph Jimenez = D03 foreman (Extras), Fernando Herrera = D03 Extras; Daniel (D02) = Daniel De Leon, Alexander (D03) =
Alexander Pavia, Zancudo = Carlos Ruiz Islas, Juan Carlos (D06) = Juan Moreno, Carlos (D06) = Juan Jaime Munoz (ALIASES in crewRoster.ts).
Still to sort in the preview: Esteban G. Cano (matched the same Esteban Cano), Victor Daniel (twice in D06, no match), JulianElias.
Built (routes/crewRoster.ts + Crews page "Crew board" tab); tested on a copy; LIVE 2026-11-13 (commit after deploy).
**How to apply:** crew membership questions -> the board; see [[dashboard-crews-from-lineup]] for the BC-number/Lineup side.
2026-11-13 later (LIVE): owner loaded the workbook. Then: foremen see only their own crew; dismissed people drop off automatically
("if they are in a crew on the sheet but not in the system, they got fired"); "Add people not on the sheet" -> area's
"Extras (not on the crew sheet)" crew ("if theyre on the dashboard and not in the shett, make them extras"), office only, ticked list.
