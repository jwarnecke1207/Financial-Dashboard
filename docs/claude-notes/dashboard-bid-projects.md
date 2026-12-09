---
name: dashboard-bid-projects
description: "Project Management = bid jobs only, segregated by bid list per person (David Latimer first); target profit % -> cost used vs Job Costing (built 2026-11-18)"
metadata:
  node_type: memory
  type: project
  originSessionId: e4fe305d-44d6-4879-bdfe-7df33cd0feca
  modified: 2026-11-19T15:47:17.216Z
---

Owner 2026-11-18: Project Management (Pipeline) is only for bid jobs (number in Bid Price, awarded to Bobcat; T&M left out). Each person's Bid Projects workbook = their own "bid list"; only they (and the Architect) see it. Example: David Latimer's sheet (tabs Atmos, Magellan-Oneok, Explorer, XYZ; job numbers like ATM4029 = 01-ATM-04029). More people will get their own lists.

Owner's answers:
- List source: the workbook upload + won bids with a price on the Bids page (Architect puts them on a list).
- Money: contract = Bid Price (not Awarded $). The user sets a target profit %; target cost = bid x (1 - %); show cost used = Job Costing cost / target cost.
- Projects page shows bid jobs only; projects already on other jobs are kept under "Not a bid job".

LIVE 2026-11-18 (commits ef39d2b + ae16cc9); Project Management and Job Costing also need the PIN (same as Bids). David needs the Project Management page + Money tag on Logins to use it. Other full-access logins (not the Architect) don't see bid lists, by design.

Poly Distribution (owner 2026-11-19, LIVE 2026-11-19, commit 1265296): same page inside Poly, bid jobs from the Bids page (won + price, once a Poly job) + Job Costing. Owner's answers: ONE auto-filled "Poly Distribution" list, the owner picks who sees it; money view only (no footage). Lists now belong to a company (old ones = Pipeline). Then (same day, LIVE d1b154b): every won bid shows (workbook-loaded wins were never made jobs, so the page was empty); a missing bid price / job # is filled in on the page by anyone with it, logged; the Bids page wins once it has them. Then (LIVE 4d4e7c5): open Poly jobs whose description starts with BID are on the list (bid price typed); a won bid gets job suggestions from its address, else Request a job number; Mark complete -> Completed section; a bid list ticked on Logins > Given just to them is the whole access (page + that list's dollars, no page/Money tag needed).

Related: [[dashboard-pipeline-projects]], [[dashboard-job-costing]], [[dashboard-bids]]
