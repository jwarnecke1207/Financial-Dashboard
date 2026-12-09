---
name: dashboard-3d-models
description: "3D job models (Gregg Manor bid) built from Atmos drawings + USGS lidar + NAIP/OSM; dashboard page \"3D models\" for the owner and Jeremy Christian (2026-11-12)"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-11-13T01:53:52.754Z
---

2026-11-12: built a 3D model of the Gregg Manor Station to Lennar Extension bid (Atmos 080.81796, 1,337 ft 8" HDPE, ~353 ft bore under a
creek at 7+00). Depths read off the drawing profiles; ground = USGS 1 m lidar (2017) read by HTTP range requests (no 400 MB download);
photo = USGS NAIP exportImage; street map = OSM tiles (credited). Laser ground matched the drawings within ~1.5 ft; W98° bore point is a typo.
Standalone file for sharing: `CH Accounting\Gregg Manor 3D\Gregg Manor 3D.html` (kept OUT of the git repo: Atmos confidential).
The claude.ai artifact copy (1CJToh1FR2hCHQSa9RGi3S) was briefly "Anyone with the link" (further publishes were blocked; owner chose the file).
2026-11-12: the owner checked and it is NOT public any more; don't raise it again.
Dashboard page "3D models" (routes/models.ts) built for the owner + Jeremy Christian, with Azure Maps satellite + road names laid on the
model; the owner uploads the model file on the page after deploy. Denton Street (Hutchins, 080.99081) set aside: drawings have no profile.

Menu name is **RoboBid** (owner renamed it). 2026-11-12 Stage 1 loader BUILT (not yet deployed at time of writing): New model ->
draw route on Azure satellite, cover/bores/features/notes -> Build fetches lidar+NAIP+OSM on the server (~40 s). Stage 2 (Claude reads
the drawings to fill the builder) offered, not started.

**Why:** the owner wants bids/crew briefings in 3D; Jeremy Christian prices/uses these.
**How to apply:** new models = Claude builds the page per job (scratchpad scripts dem_window.py, osm_basemap.py), owner uploads it. Never put
model files or drawing data in git. See [[dashboard-bids]], [[dashboard-access-tests]].

2026-11-12 late: owner asked to hide RoboBid from everyone incl. themselves: models.ts ROBOBID_ON = false (router answers 404, canModels false;
access test expects refusal while off). Nothing deleted. Source pieces copied to CH Accounting\Gregg Manor 3D\source (12 files).
