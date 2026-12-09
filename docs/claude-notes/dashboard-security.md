---
name: dashboard-security
description: "Security review 2026-11-06: Azure side checked OK (firewall, disk SSE-PMK, auto-updates, IAM = only the user); app fixes CSP/headers, no CORS, JWT_SECRET required"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-06T18:49:39.091Z
---

Security review with the user 2026-11-06 (they asked "do you understand in full the security...").
- Azure, checked from the user's screenshots: NSG allows only 80/443 from Internet + SSH 22 from one office IP (32.140.182.214/32, allow-my-ip.ps1), default deny; OS disk Standard SSD LRS, SSE with platform-managed key; patching = Ubuntu unattended-upgrades (cloud-init, auto-reboot 04:30), Azure periodic assessment off; IAM = only the user (Owner + Foundry User). Advised: confirm MFA on their Microsoft account; add a second Owner when hand-off happens ([[dashboard-handoff]]). Updates-check result screenshot never came back.
- App fixes (user said "do it"): security headers + CSP in index.ts (self + Google Fonts, 'unsafe-inline' scripts since the page is one inline script, blob/data images, frame-ancestors none, HSTS + upgrade-insecure-requests only in production); removed cors(); auth.ts throws at start in production if JWT_SECRET is missing/dev/short. Tested every page in 4 companies with no CSP violations. DEPLOYED 2026-11-06: live started fine (so its JWT_SECRET is proper), headers confirmed, live sign-in page loads with no CSP errors.
**How to apply:** any new outside resource needs a CSP entry; Production Reads (ssh/db) are blocked for Claude, so live checks come via the user's screenshots.
