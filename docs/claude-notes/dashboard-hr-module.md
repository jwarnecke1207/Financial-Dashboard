---
name: dashboard-hr-module
description: "HR module ON HOLD (owner, 2026-11-17); plan doc written: locked drawers General/Medical/I-9/Background"
metadata:
  node_type: memory
  type: project
  originSessionId: 5a5a460e-a398-4b8a-bcc0-68c7707bae4b
  modified: 2026-11-17T16:36:13.809Z
---

Owner asked about an HR module (sensitive data) on 2026-11-17, then said "hold off on HR for now" and asked for a written plan only.
Plan doc: https://claude.ai/artifact/8apbV8YRtLBeKVWN3qmuYv ("HR Module Build Plan").
Design: separate drawers (General, Medical, I-9, Background), each given per person by name (like Legal, meta), page PIN, before/after
log + view log, hidden existence, files encrypted with a server key (owner sets it), never sent to the AI, backups stay scrambled,
keep-for dates (list, never auto-delete), a plain "work restriction" line for supers / crew board / Lineup, Legal injury cases linked
by employee #, CANARY-HR-* access-test markers. 6 build steps. Kit version = an `hr` add-on pack.
Waiting on the owner: what goes in, who holds each drawer, full SSN or last 4. Don't build or remind until the owner brings it up.
The Claude Compliance API was judged NOT useful for Bobcat or kit clients (only watches Claude's own apps; Enterprise plan).

Related: [[dashboard-money-access]]
