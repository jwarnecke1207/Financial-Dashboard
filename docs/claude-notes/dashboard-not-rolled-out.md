---
name: dashboard-not-rolled-out
description: Pages paused from roll-out — Billing hidden from everyone (full access too) via NOT_ROLLED_OUT; Time Entry paused via entry_rollout
metadata:
  type: project
---
2026-11-05: user: "Hide the billing tab from everyone. we are not rolling that out either." web/index.html `const NOT_ROLLED_OUT = new Set(['billing'])` (next to may()): may() returns false and allowedModules drops it for EVERY login incl. full access; Billing home screen, the job page "Weekly billing" section also hidden. Saved boxes/billed weeks untouched; Logins Billing box note says "not rolled out yet". Bring back = remove from the set (ask first).

Time Entry is paused differently (server meta entry_rollout {paused, keep}, toggle on Logins; full access still sees it) — see [[dashboard-access-model]].

**Why:** features not ready for users. **How to apply:** for another "we're not rolling X out", add its page id to NOT_ROLLED_OUT; don't re-show Billing unless the user says so.
