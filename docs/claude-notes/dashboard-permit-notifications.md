---
name: dashboard-permit-notifications
description: "Admins (full access) get no permit notifications — no menu counts (rushBadge/pmAlertBadge), no permit-request pop-up; permits team + supers keep theirs (2026-11-06)"
metadata:
  node_type: memory
  type: feedback
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-06T20:45:18.945Z
---

User: "i dont want any notifications about the permits" → asked who; answer "All admins".
- index.html: rushBadge() and pmAlertBadge() return '' when S.full; loadPmAlerts skips the toast when S.full. rushOnHome was already !S.full (Home banner only for the permits team).
- Permits page itself still lists expedites first (content, not a notification). Admins can still add the expedite tiles to Home themselves.
**Why:** the owner doesn't want permit alerts; the permits team still needs to notice new requests/expedites.
**How to apply:** any new permit alert/badge/toast must skip full-access logins.
Tested locally: admin 0 badges with 24 expedites + 2 new requests; zz_permits still 4 badges. DEPLOYED 2026-11-06.
Related: [[dashboard-permits]].
