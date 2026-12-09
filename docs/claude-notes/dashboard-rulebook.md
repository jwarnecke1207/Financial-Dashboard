---
name: dashboard-rulebook
description: "Shared business rules live once in server/web/rules.js (page + server); rules test blocks copies on every deploy (LIVE 2026-11-12)"
metadata:
  type: project
---

2026-11-12: from the "skeptical IT consultant" review (point #6, rules written in 2-3 places), the owner said "build it" then "go".
Permit steps, positions together, OQ required tasks now live in server/web/rules.js (page: window.RULES; server: src/rules.ts).
Ask the dashboard's permit filter was a 4th, slightly wrong copy (locates-only showed as not submitted); fixed. test/rules.test.ts
runs first in `npm run test:access` (every deploy). Proven equal: 197k random cases + old vs new page on test copy (677 OQ people,
2,455 permits, 10 positions identical). LIVE, commit 64faac2.
Not moved (judged display/import, not rules): oqDue statusOf vs page oqStatus wording; oqIsn.ts CLIENTS customer regexes.

**Why:** the owner is preparing for an IT consultant who will look for flaws; one place per rule + a deploy check answers it.
**How to apply:** a rule both sides need goes into rules.js, never copied. See [[dashboard-backups]] for the same day's restore work.
