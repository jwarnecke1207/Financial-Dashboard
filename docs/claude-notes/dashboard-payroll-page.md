---
name: dashboard-payroll-page
description: "Payroll page clean-up 2026-11-06 — one Download menu, Payroll settings button, approval one-liner, \"How pay is figured\" fold, week chips, pay lines with tags; tiles left as they are (user declined #5)"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-06T19:47:35.194Z
---

The user said "everything except 5" to the Payroll clean-up list:
1. The six downloads (Excel, PDF, CSV, Time CSV, PD/RIG Excel, PD/RIG CSV) are in one **Download ▾** menu (details.dlm, same button ids/handlers); Compare to week before and Find duplicates stay out.
2. The last-time-import note (payImpNote) shows in full for 2 days after an import/revert; after that only a small "Last time import … Revert it" line while it can still be reverted.
3. Payroll approval is one line ("0 of 6 area-weeks approved · 6 not approved ▸ Show which") that opens to the list and the include-unapproved checkbox (pf.apprOpen keeps it open).
4. The long pay-rules note is behind "How pay is figured ⓘ".
5. NOT done — the user wants all tiles shown even when 0 (Double-time, Hours over 40, Entries to review).
6. Week chips Last week · This week · This month (histRange) like Time History.
7. Pay lines: Date · Employee (#number under the name) · Job (kind tag/Overhead) · Pay (colored tag: Regular, Double Time, Per Diem, Rig via PAY_TAG/payTag) · Hours · Amount. Downloads keep the workbook's columns and words.
8. Per diem rules, One-off amounts and Special areas are under a **Payroll settings** button (#pset, hidden until clicked). The user then asked to put **Find duplicates** in Payroll settings too (top of #pset; it stays in the header only for an every-company login without Payroll change access).
DEPLOYED 2026-11-06 (version d286e4b1ed42).
Related: [[dashboard-payroll-approval]], [[dashboard-time-history]].
