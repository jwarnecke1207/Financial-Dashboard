---
name: dashboard-laptop-and-collaborators
description: "Owner's laptop + collaborators deploying (2026-12-09): setup-laptop.ps1, own keys per PC, wip/main areas; keys still to add"
metadata:
  node_type: memory
  type: project
  originSessionId: 9a0624fb-aec1-40dd-bb3b-5c45b9f9b9eb
  modified: 2026-12-09T18:17:08.826Z
---

2026-12-09: the owner wants to update the dashboard from their laptop and let GitHub collaborators deploy.
- `azure/setup-laptop.ps1` (also in OneDrive `CH Accounting\Laptop setup` with a read-me + a copy of these memory notes): asks GitHub username,
  code in `C:\Code\bobcat-dashboard`, its own deploy key. Owner's copies work in `wip`, collaborators in `main` (rules in CLAUDE.md).
- Owner chose: laptop gets its own setup (not just Remote Control to the desktop); a work-in-progress area so collaborators never ship half-done work.
- Pending: the owner pastes the laptop's (and each collaborator's) `ssh-ed25519 ...` public key; add it to `/home/bobcat/.ssh/authorized_keys`
  on the VM from the desktop, only with the owner's OK in that message, one line per person (remove just that line when someone leaves).
- Added 2026-12-09 with the owner's OK: Grayson Sanders (collaborator), key comment "Grayson Sanders bobcat-deploy-DESKTOP-L3BTRDH",
  SHA256:vVxEXy6jErl/0xBPwnOe2bLB4EdoZeVtVx+H7NsONmA. Copy from before: authorized_keys.before-grayson-2026-12-09. Owner's laptop key not added yet.
  Gotcha: build the remote script as base64 (PowerShell 5.1 strips embedded double quotes passed to ssh, which split the key into 7 lines once).
- Deploys still only from the office IP (server firewall); `allow-my-ip.ps1` swaps the address, it doesn't add one.

**Why:** the dashboard was handed to Grayson Sanders (2026-12-09); others need to keep deploying.
**How to apply:** collaborators need GitHub access + their key on the server + office internet; never share the desktop's private key.
