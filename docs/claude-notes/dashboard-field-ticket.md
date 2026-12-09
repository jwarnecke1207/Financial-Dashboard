---
name: dashboard-field-ticket
description: "Time Entry field ticket redone in the bore log style (own side panel, photos, no FCC signature) — 2026-11-13"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-13T15:33:22.260Z
---

Owner 2026-11-13: "on the time entry, i want the field ticket entry to be more in the style of the bore log entry" → picked the full bore log
style "but no signature panel for the fcc" (FCC name stays a typed box).

BUILT 2026-11-13, DEPLOYED 2026-11-13 (3b786047ca21). Owner then asked "put the photos in the job files too" → copied into the job's Files as "Field ticket" (built 2026-11-13, with
photos/files on Traffic Control setups and new permits; see [[dashboard-traffic-control]], [[dashboard-permits]]). Time Entry shows a status card (Not filled in / N answers
still needed / ✓ Filled in) + button; the ticket opens in a side panel like the bore log; photos upload after Save time into `ticket_files`.
Foremen (employee logins) still can't save time without the required answers; supers/admins optional.

**Why:** owner wanted the field ticket to feel like the bore log form.
**How to apply:** keep the FCC without a signature pad; related: [[dashboard-bore-logs]], [[dashboard-invoices]] (paper field tickets).
