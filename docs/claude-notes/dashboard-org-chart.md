---
name: dashboard-org-chart
description: "Org chart page (2026-11-16) is the owner's chosen fix for access problems; reporting lines drive reach, title = role"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-16T21:54:00.697Z
---

2026-11-16 the owner said access "is getting to be a problem" (people can't see enough; too many clicks). They chose an org chart where a box = who
reports to whom: "Their title = their pages. Their spot = whose stuff they see", with moves shown (gains/loses) before Save. Built and LIVE the same
day (commit 7aa3124): Admin > Org chart, Architect only. A boss gains the areas of everyone under them in their own company only.

Not done yet (offer if they hit it): reports in other companies adding reach; reach for bosses whose title is own-time-only; full access / extra
pages / Legal still set on Logins. The chart starts empty: the owner has to place people the first time.

**Why:** this replaces the shelved access-tiers step 2 ([[dashboard-access-tiers-plan]]) as the way the owner wants to manage access.
**How to apply:** new access requests: think in chart terms (title + boss) first; details in CLAUDE.md "Org chart".
