---
name: dashboard-employee-ranks
description: Employees page rank filter + bulk Set rank; rank codes shown as words but STORED as codes because Payroll uses them (2026-11-05)
metadata:
  type: project
---
Employees page (2026-11-05, deployed): Rank filter (S.empRank; words; "No rank"), sort by word, bulk "Set rank" in the ticked-people bar (POST /dash/employees-rank {ids, rank code|null}; employees edit; company-held logins only change their own company's people). Display: rankWord() via RANK_WORD (FOR Foreman, SL Skilled Labor, OP Operator, LAB/GL General Labor, WR Welder, TD Truck Driver, DUMP Dump Truck Driver, PARTRUN Parts Runner...), code on hover.

**Why codes stay stored:** payroll.ts matches rank codes (welder per diem ranks, pay_groups 'everyone ranked WR'); the team export file also brings codes. **How to apply:** never store the word in users.rank; map for display. Live: only Poly Distribution profiles had ranks; Pipeline/US HydroX/Crane/E&I none (OQ pages read rank from position until set). Related: [[dashboard-oqs]], [[dashboard-payroll-approval]].
- 2026-11-05 (deployed): rank lists (Employees filter, Set rank, edit box) only offer ranks held by current (not dismissed) people in the company shown (ranksInUse); Set rank/edit always offer the main four. OFFICE -> 'Office' (22 current). One-time GL -> LAB on users (meta rank_gl_to_lab; time entries untouched). OHAPPRLM (1 Pipeline person) meaning unknown — shows as the code.
- Poly org chart one-time (2026-11-05, deployed; meta poly_foremen_2026_11_02): 51 foremen on 'Poly Org Chart 11-2-26' matched by emp#; 7 changed to FOR/area (3648 D01, 4527/4353 D04, 4660/4927 D06, 4773/4559 DRL); Ramon Carmona Rubio 4031 FOR->SUPERINTENDENT; 4843, 4517, 3943, 3974, 4533 FOR->SL (not on chart). Logged in access_log.

POLY TIME ENTRY RANKS (2026-11-09, user: "On the time entry for Poly Distribution ranks, they should have 6 options. Foreman, Skilled Labor, Operator, General Labor, Welder, or Truck Driver"; DEPLOYED 2026-11-09, bundled with the Atmos Project # label fix): POLY_RANKS FOR/SL/OP/LAB/WR/TD shown as words in #t-rank when S.company === 'Poly Distribution'; "Auto (last used)" kept as the first choice (each person's own rank). Other companies keep S.RANKS.
