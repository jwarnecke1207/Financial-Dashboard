---
name: dashboard-dependencies
description: "npm security audit state of server/ (2026-11-06): what was fixed, what's left and why (xlsx now from SheetJS CDN; archiver 8 is ESM-only)"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-06T17:12:21.966Z
---

2026-11-06 the user said "do it" to fixing the npm audit warnings (11: 1 critical, 2 high, 8 moderate).
- Fixed and DEPLOYED 2026-11-06 (npm audit fix, non-breaking): proxy-addr (critical), body-parser (high), nodemailer/mailparser, zip-stream; qs pinned via package.json "overrides": {"qs": "6.16.2"} (express 4.22.2 held 6.15.4).
- xlsx: the user installed SheetJS's own build themselves (package.json `"xlsx": "https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz"`, version 0.20.3) — the auto-mode classifier blocks Claude from installing from that URL, and the user's PowerShell blocks npm.ps1, so they use `npm.cmd`. Tested locally: permits/lineup/payroll/PD-RIG/team exports, lineup + permits re-import, .xls/CFB, readFile, date codes all OK. DEPLOYED 2026-11-06 (live build showed 5 moderate left). The Docker build's `npm ci` must be able to reach cdn.sheetjs.com.
- Left: glob/minimatch (moderate, npm counts 5 with parents) inside archiver 7's archiver-utils — only used for archive.glob/directory, which backup.ts never calls; archiver 8 is ESM-only ("type":"module") and a rewrite, so not upgraded.
**How to apply:** re-run `npm audit` after dependency changes; don't jump archiver to 8 without testing the Backups zip. Installing removes old node_modules files, which makes OneDrive ask "Delete N items?" — tell the user "Delete all items" is safe (it's node_modules).
