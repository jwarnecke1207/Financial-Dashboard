---
name: dashboard-permits
description: "Bobcat dashboard Permits page (built 2026-10-15): replaces the 'Bobcat Poly Permits.xlsx' Atmos permit tracker"
metadata:
  node_type: memory
  type: project
  originSessionId: cd47b636-4140-4889-a222-99a0140a9fb0
  modified: 2026-10-15T20:12:58.207Z
---

Permits page (Jobs menu, page id 'permits', server/src/routes/permits.ts, table `permits` + `fcc_contacts`) replaces the "Bobcat Poly Permits" workbook (tabs: Working Now, PlanoDallas/Ft Worth/Garland District, Completed, Projects, Bore Permits, Grade 1 Permits, TCPS ONOFF, FCC Info, Permits, Missing, Status Check list).

- One row per job; stages: permit needed → waiting on city → needs locates → ready to work → done/cancelled. Locate (811) ticket over 14 days old and permit expiring within 14 days are flagged. No deletes; cancel instead.
- 2026-10-16 user: Permits page is for ADMIN use. Superintendents get a separate "Permit Requests" page (page id 'requests', routes/permitRequests.ts, mounted /dash/permit-requests): submit addresses (shared area/type/FCC/needed-by/expedite/TCP + rows or pasted list), see their requests and their areas' permit stages read-only. Requests insert into permits with reviewed=0 → amber "New requests" box on Permits + amber menu count; saving or "Got it" marks reviewed. An address with an open permit isn't duplicated (note added). SUPER_DEFAULT now has requests:edit, not permits. Areas = job codes + Lineup areas (last 30 days). Workbook load needs every-company access.
- Import merges tabs by street address (src/addr.ts addrKey) + permit #; a different permit # at the same address is a separate job. Re-loading only fills blanks. Areas: Working Now headings, TCP job # (01-D04-...), same address on Lineup, else guessed from city (area_guess=1, shown "guessed", cleared on save).
- FCC = Atmos field coordinator; spelling from FCC Info when it has an email, else most used.
- Expedite (user 2026-10-15: "separate out and make sure they are the first thing noticed"): open rush jobs sit in a red card at the top of Permits (not in the Open list), a red count on the menu, and a banner at the top of Overview. Import marks rush from "Expedite", "asap", "PRIORITY", "rush" in the permit #/status/action cells.
- Supers with saved access (e.g. Ramon) need Permits ticked on Logins; NULL-access supers get it by default.

**Why:** the workbook had the same job on several tabs, districts that didn't match cities, and status in unlabeled columns.
**How to apply:** permit features go in permits.ts; link people by employee # ([[dashboard-people-by-employee-number]]); access via can(w,'permits') ([[dashboard-access-model]]).

Attachments (2026-11-03, the user asked "add an attach file for pdfs and pictures to be attached to the request"): table permit_files, with routes in permits.ts via addDocRoutes (folder data/permit-files/<permit id>). Endpoints: GET /dash/permits/:id/files, POST /dash/permits/:id/files/copy {files, to}, and permitWho for permissions. View: Permits in their areas, OR Requests (their own request or in their areas). Add: change access to either page. Remove: Permits change access in that area (soft remove to _removed).
- The request form has "📎 Attach PDFs or pictures". After POST (which returns ids) the files upload once to the first permit, then are copied server-side to the request's other addresses.
- The Requests list has a 📎 n button that opens a drawer. The Permits list shows a 📎n badge, and the permit drawer has an Attachments section. Shared client helpers: pmFiles / pmUpload.

Delete permits (2026-11-03). The user first asked to "clear out all of the permit info", then interrupted my read-only count and asked for "a delete permit option" instead. Nothing was cleared by me.
- POST /dash/permits/delete {ids} is office only (permits edit + unlimited). It moves the row plus its permit_files rows into deleted_permits (snapshot JSON) and removes them from permits/permit_files, because foreign_keys is ON. The files stay on disk.
- GET /dash/permits/deleted and POST /dash/permits/restore {ids} re-insert with the same ids.
- UI: "Delete permit" (two clicks) in the permit drawer; the bulk bar has "Delete N permits" and "Select all N that match" (this.matching = full filtered list); the "Deleted permits" header button opens a drawer with Bring back.

Workbook loader fixes (2026-11-03). The user's sheet was C:\Users\jwarnecke\Downloads\Untitled spreadsheet.xlsx, tab "Copy of Working Now" with 93 rows. It dry-runs to 90 permits:
- D04 15 + D04 Grade 1 18, D03 25, D02 16, D05 Bore 3, Projects 8, no area 5.
- readWorkbook strips "copy of" from tab names.
- Headings: any words-only line, or a 4-digit year line, sets the section.
- Rows with no address that hold only 9–12 digit locate #s are added to the previous job as "Also locate # ...".
- Permit # cell: "30d"/"180d" become the note "N-day permit"; a job-number pattern goes to job_no; under 2 digits in a row becomes a note.
- A text value in a date column becomes a note ("Date issued: ...").
- FCC holding only a locate # becomes locate_no. A one-word FCC name is allowed ("Omar").
- Contact "D04" sets the area. none/unknown are dropped.
- The dry run accepts ?rows=1 to return a preview list.
I can't load files on live (no user login), so the user loads it via "Load the permit workbook".

Requester alerts + Permit status (2026-11-03, the user asked "alert the person who submitted it" and for "a Permit Status thing on [superintendents'] home page").
- src/permitAlerts.ts has permitBefore(id), then the update, then permitAlert(id, before, byName, byId). It writes permit_alerts rows for req_by_id, unless that person made the change. Texts: Done / Cancelled / Reopened / Submitted to the city / Permit issued · # / Locates called in · ticket / Ready to work / The office has it.
- Hooked into permits PUT, bulk, the workbook-import "again" path, and inbox filePermit.
- Endpoints: GET /dash/permit-requests/alerts {unseen, list} and POST /alerts/seen {ids?}.
- Client:
  - pmUpdatesHtml card on the Field home (top), on Permit Requests (#rq-upd), and in homePermitStatus (#ov-pmst) on the General home for !S.unlimited && may('requests');
  - menu badge pmAlertBadge on Permit Requests, and a toast at sign-in (loadPmAlerts);
  - clicking an update marks it seen and opens Requests filtered to the address.
- In-app only. Email/text would need a mail account (INBOX_EMAIL not set).

PERMITS MAP (2026-11-03, the user asked): List/Map buttons on Permits (pq.mode, localStorage bobcat-pm-mode). Map uses Leaflet 1.9.4 (npm, served at /vendor/leaflet) with Azure Maps tiles proxied via GET /maps/tile/:style/:z/:x/:y?t=<12h pass from signClaims p:"tiles"> (key never in browser). AZURE_MAPS_KEY set by the user via set-secret.ps1 (account bobcat-maps, Gen2, rg bobcat-dashboard). src/maps.ts: geocodes table (permit key|city -> lat/lon/exact/found), geocodePermits() runs 1 min after start + every 10 min + when /dash/permits/map sees waiting ones, ~4/sec, open first, TX bbox check, stops on 401/429. Dots colored by stage (PM_MAP_C), expedite = big dark ring, faded dashed = street/town only; popup Open wired on popupopen (Leaflet stops click propagation). Map includes expedite jobs (filtered(true)). Addresses go to TomTom via Azure Maps (Azure Maps terms; the user decides on the account creation screen).
Geocoding limited (2026-11-03, the user asked "dont need to look up old ones"): only open permits + finished in last 90 days (worthLookUp: done_at, else req_date, else updated_at). Older unlooked ones come back as `old` ids; the map note says "N finished over 90 days ago, not on the map". Ones already looked up stay.

JOBS MAP (2026-11-03, the user asked; same map as Permits): List/Map buttons on Jobs (S.jobQ.mode, localStorage bobcat-job-mode) + "Today's lineup only" checkbox (S.jobQ.lineup). GET /dash/jobs-map (dash.ts, needPage jobs, visibleJobs scope) -> maps.ts jobPoints(): job location parsed from the description by jobPlace() ("HOUR - 1100 W Richardson St. - Longview, TX (D04-..)" -> free-form query), key "q|<place>"; only open jobs WORKED in last 90 days are looked up (jobs.created_at is the Oct-2026 import date for all, so not used); lists waiting/missing/noPlace/old. Lineup: lineupCrews(centralToday()) = today's crews with a street address, plotted at the lineup address (key addrKey|city), area color, search + area filters apply. Shared client helpers mapIn(o, el, pass, open) / areaColor / mapDot; popup buttons use data-mapopen. Geocoder order: today's lineup, open permits, recent jobs, recent finished permits. Live lineups mostly lack addresses (Nov 2026).
Azure Maps geocode gotcha (2026-11-04): with `query=` (free text, jobs) ONLY bbox/coordinates/view/top are allowed — countryRegion gives 400 "Conflicting Parameters". maps.ts sends bbox (AREA) for query, countryRegion for structured. A 400 now skips that one address (5 in a row stops the run).

LEAK SHEETS -> JOBS (2026-11-04, the user asked; office only = jobs edit + unlimited): Jobs page "Load leak sheets" (PDF, one Atmos leak per page: leak #, Town, Address, Date Found, Probable Source, Grade, Survey Job #, Mapsco...). src/routes/leaks.ts: POST /dash/leaks/read (pdf-parse per page, saves upload to dataDir/leak-uploads 1 day, suggests area from jobs in that town else the file's main area, next number per area = last run of 3+ numbers (gaps>500 split) +1, skipping taken numbers), POST /dash/leaks/create (jobs "address - Town, TX", notes = leak details, that page split with pdf-lib into Job files "Leak sheet <#>.pdf", optional "Needs Permits/Locates" -> permits row kind Leak, sources "Leak sheet", or fills job/leak # on an open permit at that address). Review drawer: Make / area / job # (editable) / company / Needs Permits/Locates.
JOB DELETE (2026-11-04, the user asked for a real delete "while we work out the bugs", understands the risk): Jobs bulk bar "Delete N jobs" (office = jobs edit + every company, two clicks, optional "and their Permits entry from the leak sheet"). POST /dash/jobs-delete: refuses jobs with time entries (job_id or orig_job_id), tickets, invoices or billing marks; deletes entry_notes, job_files rows + job-files/<id> folder, the job; clears permits.job_no / inbox_docs.job_id / per_diem_standing.job_number; leak-sheet permits go to deleted_permits; deleted_jobs keeps a record (not restorable from the UI). Consider removing once leak-sheet import is stable.
Leak sheet FCC (2026-11-04): "Tech Assigned to Repair Leak" ("Avila, Edward N") -> fccOf() "Edward Avila" (first + last, middle initial dropped, spelled as in fcc_contacts when it matches) -> jobs.contact and permits.fcc (fills a blank fcc on an existing permit). Editable "FCC / Contact" column in the review list. GOTCHA: writing \b through bash heredoc/python strings became a literal backspace (chr 8) in leaks.ts; fixed with a .py written by the Write tool. Check for chr(8) after shell-written patches.

PERMITS PER COMPANY (2026-11-05, deployed): "all of the permits are different. They shouldn't carry over companies" (Poly's showed in Pipeline). permits.subsidiary_id added (src/permitCo.ts); one-time meta permits_co_set put all 2,383 live permits in Poly Distribution. permitCoScope middleware on /dash/permits and /dash/permit-requests holds queries to the page's company via SQL functions in_co(subsidiary_id) / cur_co() (AsyncLocalStorage); company-held logins always their own; All companies (full access) = every company; /import (Poly workbook) forced to Poly. Leak sheets make permits with the job's company. New permit queries must use in_co(subsidiary_id); new inserts set subsidiary_id. Client: loadRush runs in chooseCompany (rush/new-request counts per company); map cache keyed by S.company (geoCo).
MAP FULL SCREEN (2026-11-06, deployed): mapIn() adds a Leaflet control '⛶ Full screen' (topleft) on the Permits + Jobs maps; mapFull(o,on) toggles .map-full (fixed, z 56) + body overflow; Esc exits; popup 'Open' exits first; go() clears overflow.
MAP PINCH ON IPAD (2026-11-06, deployed): mapIn() sets el.style.touchAction='none' and preventDefault on Safari gesturestart/change/end + 2-finger touchmove on the map element, so a pinch zooms the map (Leaflet's own touch zoom), not the page. Untested on a real iPad (no device here) — ask the user to confirm.

SEE EVERY AREA (2026-11-18, owner: "anyone with view and change access on the permits page to be able to see everything on the permits and traffic control, including the rent check"; owner's answers: own company only, changes stay in own areas). Anyone with the Permits page sees every permit + TCP setup + the rent check (no dollars) of their company; areasOf = change areas; menu expedite count, Needs your attention and new-request box stay on own areas; rent upload/notes stay office. See CLAUDE.md permitCo section.
