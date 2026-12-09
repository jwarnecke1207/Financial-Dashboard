---
name: dashboard-agents-plan
description: "2026-11-11 agents/skills/workflows review of the dashboard; owner chose #6 (hooks) then #1 alerts, #2 reports by email, #3 payroll week checker"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-12T23:36:42.396Z
---

Deep-research + code survey (2026-11-11). Owner picked, in order: **6** enforce ground rules with Claude Code hooks/skills
(DONE in the working copy 2026-11-11, not yet committed: `.claude/settings.json`, `.claude/hooks/guard.js|go.js|checks.js`,
skills `deploy` + `test-copy`; guard verified live in-session), then **1** "Needs your attention" BOX on Home (owner 2026-11-11: box only, no email yet: still sorting their own access and the company domain
with the exec team; everyone gets one) BUILT: routes/attention.ts + attHomeBox(), counts per page access/Money/company; **2** emailed reports BUILT: agent/reports.ts (spreadsheets from mail.ts; auto-load only from Import-page sender list AND Gmail
Authentication-Results pass; Job Profit <60% of last waits; fuel/idle always wait for dates), Reports tab on the Document Inbox (moved off Import 2026-11-11 at the owner's ask; view = every-company + (inbox+Money or import), mayReports in reports.ts); Tenna scheduled reports: owner had to turn on Tenna user notification "Manually Assigned Recipient - Live Report Ready to View" (may email a link, not a file: check); **3** payroll week checker LIVE 2026-11-11 (payrollCheck.ts): rules live on the approval card + Haiku reads time notes nightly 2 AM Central, names as P1.. codes; reads both time_entries.notes AND entry_notes (FileMaker crew notes, most notes live there); big weeks in batches of 80, 12 flags each; cached per area-week by hash.
2026-11-12 owner: "lets start with ... the stuff from the agents review". **4 Inbox hardening BUILT** (commit 00a8b0e, DEPLOYED 2026-11-12 v2c7c86533808; live list started @bobcatcontracting.com + jwarnecke@;
): emailed docs auto-file only if sender on meta doc_senders (Auto-filing tab; no free-mail domains) AND gmailConfirmed
(inbox_docs.auth stores Authentication-Results; uploaded-by-person docs exempt); AI schema `suspicious` + INSTRUCT regex on text layer
→ hold; limits meta inbox_limits (invoice 50000, bill 10000) → hold; held note "Ready to file ..., but held for a person: ...";
"Trust X and read it again" button. One-time seed doc_senders_seed_2026: @bobcatcontracting.com + senders of already-filed emailed docs.
Haiku triage NOT built (only saves cost at high volume). **5 Ask the dashboard LIVE** 2026-11-12 (89a4adb + Ask button 6df1a6a, version 479a9eb56add; floating bottom-right #ask-fab pops a question box; full page hidden from menu at owner's ask, 32f8b57, live 0f632b50f982):
agent/ask.ts, page id `ask` (full access has it), POST/GET /dash/ask; betaTool look-ups find_jobs/hours/job_costing/permits each scoped
as the asker (jobAllowed, own limit = own time, lineupAreas for permits, costing needs costing+Money and company scope); toolRunner
claude-opus-5-5 (ASK_MODEL) + fallbacks 'default'; ask_log table; 40/day (ASK_DAILY_LIMIT). Untested against the real API (no key on the PC):
owner should ask a test question once live. **7 access/Money tests BUILT 2026-11-12** (server/test/access.test.ts, npm run
test:access; deploy.ps1 runs it first; proven by breaking access.ts on purpose). Still open: 8 cloud scheduled code checks (repo IS on
GitHub; research wrongly said it wasn't): would run test:access on a schedule; ask the owner about cost first.

**Why:** the dashboard waits for people to open pages/upload files; most wins are automation, AI only in places.
**How to apply:** scheduled-report setup is done by whoever has Tenna/NetSuite admin (Claude can't sign in to Tenna);
NetSuite only emails addresses known in NetSuite. Keep payroll/employee agents on the Azure VM, not hosted agents.
See [[dashboard-inbox-agent]], [[dashboard-payroll-approval]].

Attention box hide (LIVE 2026-11-11, 70d0e91): checkbox per line hides it per person per company view (table attention_hidden); comes back when the count rises or the sig changes (Payroll Approval week); 'N hidden: show' lists them ticked. Printable import checklist doc: https://claude.ai/artifact/JX4eZXFZuGqyoAm27R7FsL
