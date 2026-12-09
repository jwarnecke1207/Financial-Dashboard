---
name: dashboard-soil-map
description: USDA soil layer on the job map / Jobs map / RoboBid builder for the bore superintendent and bid team; Tarrant + Dallas; colors from zoom 9 (2026-11-30)
metadata:
  node_type: memory
  type: project
  originSessionId: 9fad63ec-6121-4059-9736-ae383de1369d
  modified: 2026-11-30T16:06:42.371Z
---

Owner asked 2026-11-30 to put soil types on the map used by the bore superintendent and the bid team, from a USDA Web Soil Survey
(SSURGO) download for Tarrant County (TX439). Built: "Show soil" colors (red hard rock within 6 ft, yellow watch out, green easier,
gray city fill), "Soil at a spot", "Soils along the route" by station. LIVE 2026-11-30 (2c7c37d).

**Why:** boring difficulty (shallow limestone, fat clay, cobbles, sand) matters for bore planning and bid pricing.
**How to apply:** Tarrant + Dallas shipped; since 2026-11-30 full access adds counties themselves (soil box > Counties, drop the
Web Soil Survey zip; kept in the data folder). Colors show zoomed out from zoom 9 (LIVE 2026-11-30, beba495; small areas left off zoomed out). Map colored by kind of soil (owner asked) with a How hard to bore switch; agreed next step is the nationwide USDA Soil Data Access service instead of county files
(adds an outside site to the CSP: needs the owner's OK; free). RoboBid is turned off (ROBOBID_ON = false). Bids page got a Map view 2026-11-30 (bids placed by Location
or by hand, with the soil layer and Soil here), committed f02bf1a. Related: [[dashboard-job-maps]], [[dashboard-3d-models]], [[dashboard-bids]].
