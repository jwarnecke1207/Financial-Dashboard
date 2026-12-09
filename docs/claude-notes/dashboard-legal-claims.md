---
name: dashboard-legal-claims
description: "Legal > Claims page replacing Glen's Bobcat Claims Tracker workbook; dollars for all Legal logins; re-upload with preview (2026-11-24)"
metadata:
  node_type: memory
  type: project
  originSessionId: 42bf7fb4-c2ab-4a78-afea-dce7d3ac34cf
  modified: 2026-11-24T15:56:33.001Z
---

Owner (2026-11-24): Glen's "Bobcat Claims Tracker" workbook goes on the Legal company as a Claims page that the legal team updates. Legal access stays as it is (only Glen today).

Owner's answers:
- Claim dollars (reserve, paid) show to everyone with Legal, not gated by the Money tag.
- Updates are made on the dashboard, and a newer workbook can still be uploaded (preview, then tick).
- Extras: next-date reminders and a link to the incident report. No files on claims.

Built in routes/legal.ts plus the `legalclaims` page. Tested on a test copy with the real workbook (59 claims) and the access tests pass. LIVE 2026-11-24 (commit b669578); the workbook still has to be uploaded once on the live Claims page.

**Why:** the claims list lived in a workbook only Glen kept.
**How to apply:** related [[dashboard-money-access]] (Legal claims are the owner's exception to the Money rule).
