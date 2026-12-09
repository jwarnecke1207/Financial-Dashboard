---
name: no-x-drive
description: "Never open, list or read anything on the X: drive (company shared drive); use only files the user copies locally and names"
metadata:
  node_type: memory
  type: feedback
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-02T17:30:33.163Z
---

Never access the X: drive (X:\Shared Documents\...). Don't open, list, search, copy or read files there, even when a path the user gives points into it. Instead, ask the user to copy what's needed to a local folder and work only from that local copy.

**Why:** on 2026-11-02 I opened the Safety folder beyond the one file the user gave. That included a workbook marked "privileged and confidential, prepared at the direction of counsel". The user said "get out of the X drive and do not go back into there."
**How to apply:** if a path starts with X:, stop and ask for a local copy. Only open the files the user names, never neighbouring files or folders, and ask before opening anything marked privileged or confidential. See [[dashboard-fleet]] for the incident reports work this came up in.
