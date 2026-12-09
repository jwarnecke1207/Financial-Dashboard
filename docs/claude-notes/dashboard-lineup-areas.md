---
name: dashboard-lineup-areas
description: "Lineup visibility rule: superintendents see only their own areas (owner 2026-11-17, undoing 2026-11-16's \"see everyone\")"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-17T12:51:42.795Z
---

2026-11-16 ~7 AM, while D01 was missing, the owner asked "every superintendent needs to see everyone on the lineup" (commit a313c44).
The real cause was a Saturday with fewer areas hiding D01 (fixed in lineup.ts `latestByArea`, 4c3611c). On 2026-11-17 the owner said
"I only want them seeing their own area" — `sees` in lineup.ts = `mine` again (4f35317). Logins that see every company see every area.

**Why:** a rushed morning request flipped a rule the owner didn't actually want; the owner later asked "what did I do that changed" it.
**How to apply:** if a super can't see an area again, find the cause (areas/codes, missing section) before widening reach; when an urgent
request widens access, say so plainly and offer to undo once the real cause is fixed. Related: [[dashboard-lineup-columns]], [[dashboard-org-chart]].
