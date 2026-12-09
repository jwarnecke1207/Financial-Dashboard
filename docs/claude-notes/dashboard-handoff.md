---
name: dashboard-handoff
description: HANDOFF.md + CLAUDE.md in the project root hold the hand-off guide (accounts, ops, business rules); keep them current
metadata:
  type: project
---
2026-11-05: the user asked how someone could keep the dashboard going if they leave. Wrote HANDOFF.md (accounts needing a second owner: code in OneDrive, Azure subscription in its own directory, SSH key only on this PC, Entra app owner + secret expiry ~2028-11, full-access login, nightly PC backup, Railway, web address; how it's built; everyday jobs; access; every business rule; not-done list; rules; what not to copy into git) and CLAUDE.md (technical background + ground rules) in the project root; README points to them.

GIT/GITHUB (2026-11-10): the project folder is a git repo (branch main, repo-local core.autocrlf=false, author Joseph Warnecke) with remote origin = private https://github.com/jwarnecke01/bobcat-dashboard.git (the user's own GitHub account jwarnecke01, not a company org yet). First commit 52446fa (86 files). .gitignore keeps out *.xlsx/*.csv/*.docx/*.pdf, *.db, server/node_modules, dist, data, server/seed (seed.json has real data), dashboard/ (old version with data), secrets. The user runs `git push` themselves (GitHub sign-in is theirs). Commit/push only when the user okays it. Railway account deleted by the user 2026-11-10 (old link dead).

**How to apply:** when a decision or business rule changes, update HANDOFF.md section 5/6 (and CLAUDE.md for technical conventions) along with memory. Related: [[dashboard-azure-move]], [[dashboard-access-model]].
