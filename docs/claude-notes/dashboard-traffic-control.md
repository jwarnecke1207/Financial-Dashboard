---
name: dashboard-traffic-control
description: Traffic Control page (TCP setups + Site Barricade rent check) LIVE 2026-11-12; Jared runs it; replaces his TCP Tracker workbook
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-12T16:48:22.642Z
---

Traffic Control went live 2026-11-12 (now a tab on the Permits page, module 'tcp' hidden with parent 'permits'; status "Change…" picker per row; server routes/tcp.ts): Jared's "TCP Tracker Poly" workbook on the dashboard,
plus a rent check against Site Barricade's "Open Job Report" (their open rental contracts; Jared's "Status per Bobcat" note per contract).

**Why:** the owner said TCP and the open-job report "go along with the permits", are managed by the same person (Jared), and the dashboard
should eventually replace the sheet ("he will probably upload for a little bit but the idea is that it would replace it").

**How to apply:**
- Uploading the tracker must stay non-destructive and idempotent (match by street, then setup date; sheet cells win; never delete).
- Foremen/superintendents ask for setups/removals via the "tcpask" tag (Foreman + Superintendent roles got it once, meta tcpask_tag).
- Longhorn has no open-rentals report yet (owner "not sure"); add one if a file shows up.
- Live has no data until Jared uploads the tracker and the latest Site Barricade report.
- Related: [[dashboard-permits]], [[dashboard-job-requests]].
