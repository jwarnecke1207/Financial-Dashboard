---
name: dashboard-drag-drop
description: every upload on the dashboard takes a dragged-and-dropped file (one shared handler in index.html, 2026-11-09)
metadata:
  type: project
---
User (2026-11-09): "anywhere where you can upload a file, id like to be able to drag and drop". Built as ONE document-level handler in server/web/index.html (before the apick toggle listener): a file dropped on a card / drawer / box containing an `input[type=file]` is put into that input (DataTransfer) and `input` + `change` events fire, so every existing upload works unchanged; the `accept` list is checked (wrong kind = toast), single-file inputs take the first file; the zone gets class `.drop-on` (dashed outline) while dragging; a page with exactly one picker takes a drop anywhere in main; drops elsewhere are blocked (browser never opens the file). Pages with their own drop zone (Bore Logs #bl-page, Document Inbox #ib-drop, job files #jf-drop) call preventDefault and keep theirs. New uploads need nothing extra: any file input is a drop target. Tested locally (Rates drawer, Lineup Load from Excel, Bore Logs own zone); DEPLOYED 2026-11-09.
