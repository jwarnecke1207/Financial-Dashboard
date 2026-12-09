---
name: dashboard-money-access
description: Money tag (2026-11-11) — only full access and roles with the "money" page see any $; sections borrowed from other pages need that page
metadata:
  type: project
---
Owner (2026-11-11): "on every screen that is attached to something, people only can see what they have access to ... The only people that should be able to see anything with money are full access, estimator, and eventually accounting roles". DEPLOYED 6d0015d.

- Page id `money` (PAGE_IDS / ACCESS_PAGES, view only); server `seesMoney(w)` in access.ts, front `seesMoney()`.
- Required for: Job Costing (costScope/needAdmin), Invoices, Document Inbox (whole page), Payroll (who(req, money=true); /approvals and /export-time are hours-only), Fleet fuel price. Stripped (null) for non-money: Payroll Approval pd/rig/pay-line amounts (withLines money flag, d.money hides columns), Bids amount/low_amount + "$" in history notes (non-money saves keep prices), Fleet work order totals.
- Payroll Approval without Money (owner 2026-11-11: "days of per diem and hours of Rig pay instead of the monetary numbers", DEPLOYED 618fdb4): cells pdDay/rigH, totals pdDays/rigH ("Per diem days" / "Rig hours"), pay lines rig units = rigHours (Line.rigHours from payroll.ts), one per diem line a day (days:1). One-off rig extras have no hours.
- Job files: Invoice/Vendor bill/Field ticket (or invoice_id) need money; Bore log (bore_log_id) needs borelogs; Permit needs permits — list, open, upload categories.
- Cross-page: employee trucks card needs fleet; jobs-map lineup crews need lineup; permits lineupSeen needs lineup; tickets need jobs/history/approval/entry; search Employees/Jobs gated; Log time / Open in Payroll gated; openJob/openEmp toast when not allowed.

- Review fixes (a1652f2, deployed): requireMoney at the door (index.ts) for /dash/job-costs, /dash/inbox, /dash/invoices; jobs.contract that looks like a price (moneyText: has "$") hidden from non-Money in /dash/data and kept on their saves; bid Make job Contract # no longer prefilled with the price; Employee card can't give EMPLOYEE_NEVER pages (money, costing, inbox, import, payroll).

**Why:** money visibility is restricted by the owner; anyone else must never receive $ from the server.
**How to apply:** any NEW screen, export or endpoint that shows dollars must check seesMoney (server) and hide on the front; any section borrowed from another page must check that page. Told the owner to tick Money on roles that should keep costing/bids prices (e.g. Jeremy Christian's Job Costing) and to make an Estimator role. Related: [[dashboard-access-model]].
