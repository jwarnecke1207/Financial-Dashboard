---
name: dashboard-upload-buttons
description: "Owner wants ONE \"Upload\" button per page plus the Bore Logs-style drop box wherever files are uploaded (LIVE 2026-11-12)"
metadata:
  node_type: memory
  type: feedback
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-12T17:23:04.930Z
---

Every page that takes uploads has a single "Upload" button and the Bore Logs drop box (shared `pageDrop(root, { input, text })` in
index.html: drag anywhere on the page, the box grows; click to pick). The dashboard tells file kinds apart itself (e.g. Traffic
Control: TCP tracker vs Site Barricade's open-jobs report) instead of offering one button per kind.

**Why:** the owner asked (2026-11-12): "anywhere there is multiple upload buttons, consolidate them into just an Upload button" and
"I like the drag and drop box on the bore logs so if we can put that wherever possible".

**How to apply:** any new upload goes through one Upload + pageDrop; (the kit note was left out of this copy) when its upload pages
are built. Untested: dragging real incident folders (synthetic tests can't fake folders).
