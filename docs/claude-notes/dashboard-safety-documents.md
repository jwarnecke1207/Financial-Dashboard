---
name: dashboard-safety-documents
description: "Safety documents button (2026-11-18): manuals library + 4 paper safety forms filled on the dashboard, PDF looks like the paper"
metadata:
  node_type: memory
  type: project
  originSessionId: dfea59cb-4bcd-4d1e-97f9-689109699bf1
  modified: 2026-11-18T15:37:41.405Z
---

Owner's answers (2026-11-18): all four paper forms become dashboard forms (Pre-Excavation Check-list, Utility Damage Report, Excavation Safety Inspection Checklist, Hot Work Permit); the Safety button is for EVERYONE signed in (not a role switch); turned-in forms go to the job's Files + a Safety forms list (Safety company); manuals (Safety Handbook 1,180 pages, Laws & Rules, excavation procedures page) are dragged in by the owner after deploy, never put in git.

**Why:** owner wants foremen and supers to find manuals and fill forms in the field; the exported PDF must "look very similar" to the paper.

**How to apply:** the paper layouts were measured once into server/src/safetyLayouts.ts (don't hand-edit); new forms follow safetyForms.ts. Foreman/superintendent roles were deliberately left off the Safety forms list grant. Related: [[dashboard-handoff]], [[dashboard-money-access]].
