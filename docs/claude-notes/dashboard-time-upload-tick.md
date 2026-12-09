---
name: dashboard-time-upload-tick
description: "\"Upload time files\" tick on Logins > Given just to them lets a non-full login load FileMaker time files on Import (Hannah Perkins, LIVE 2026-11-19)"
metadata:
  node_type: memory
  type: project
  originSessionId: e4fe305d-44d6-4879-bdfe-7df33cd0feca
  modified: 2026-11-19T13:29:58.476Z
---

Owner 2026-11-19: Hannah Perkins needed to upload the FileMaker time files. The Import page only opened for full-access logins (MODULES `admin: 1`), so ticking Import on her role did nothing. Fix: a person-by-person "Upload time files" tick (gifts.ts key `timeup`, meta `time_upload_users`) gives Import's time files only (check, load, undo the last), whatever their company/areas. Jobs and team member loads stay full access. LIVE 2026-11-19 (8401679). The owner ticks it for Hannah on Logins.

**Why:** the owner wanted a simple tick rather than widening her role to every company.
**How to apply:** if someone else needs time uploads, point to this tick; Import is otherwise full access only.

Related: [[dashboard-bid-projects]] (same "Given just to them" box)
