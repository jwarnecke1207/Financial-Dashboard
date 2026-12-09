# CLAUDE.md — Bobcat Contracting Dashboard

Read `HANDOFF.md` first: accounts, everyday jobs, and the business rules (OQs, permits, payroll, fleet...). This file is
the technical background for working on the code. The owner is **Grayson Sanders** since 2026-12-09 (handed over by Joseph Warnecke,
who keeps full access); "the owner" in older notes below means Joseph. Background notes from Joseph's Claude, one decision per file:
`docs/claude-notes/` (index `MEMORY.md`): read the ones that touch your task; they're as of when written, so check the code before relying on one.

## Ground rules (from the owner; always apply)
- Never handle secrets: don't ask for, print, echo or write passwords/keys/tokens. The user sets them with
  `azure\set-secret.ps1 NAME`. Never `SELECT *` on `users`.
- Never open, list or read anything on the X: drive. Use only local copies the user names; don't open neighbouring
  files; ask before anything marked privileged/confidential. Delete scratch copies of user files with personal data after use.
- No Azure/Railway/Tenna sign-ins or account changes by Claude. Ask before anything that adds cost.
- **Deploy to production only after the user says "go".** Show what changed and test locally first.
- **Work in progress lives in the `wip` branch; `main` is only finished work** (owner, 2026-12-09: collaborators pull main and deploy it,
  so half-done work must never be on main). Every copy that makes changes works on `wip` (everyone who edits, 2026-12-09): before starting, `git pull --ff-only`
  then `git merge origin/main` (someone may have deployed); "save it to GitHub" = commit + `git push origin wip`; "go" = merge wip into
  main and deploy from main (the deploy skill, step 0). deploy.ps1 refuses any branch but main. Never commit unfinished work on main.
- Live data changes go through code + deploy (a one-time migration guarded by a `meta` key, logged), never by hand.
- No permanent deletes without asking; prefer soft delete / restorable copies.
- Talk to the user in plain words; they are the business owner, not a developer.

## Layout
- `server/src/index.ts` — Express app; serves `server/web/index.html` (cached at start, `__BOBCAT_VERSION__` replaced by
  a hash; keep exactly ONE `__BOBCAT_VERSION__` in index.html), `/version`, `/health`; mounts routers with `requireAuth`.
- `server/src/db.ts` — `node:sqlite` DatabaseSync, schema created/migrated at startup (`CREATE TABLE IF NOT EXISTS`,
  `ALTER TABLE ... ADD COLUMN` in try/catch). One-time data changes use a `meta` key so they run once.
- `server/src/access.ts` — `whoIs(uid)` → `Who {full, pages, limit, company, codes, areas, allowed, mvaOnly}`;
  `can(w, page, level)`, `unlimited(w)`. Positions (`access_positions`, `user_positions`, `combine()` = union of pages,
  widest limit). `requestCompanyName()` = the page's company (X-Bobcat-Company, AsyncLocalStorage). OQ reach: inside the
  OQs company a login with the `oq` page sees only oq/jobs/employees, for every company. Time Entry roll-out pause
  (`meta entry_rollout`). Every access change → `accessLog.ts` (`logAccess`/`logAccessChange`), and a restorable copy:
  dash.ts `accessCopy(uid)` before, `keepCopy(c, uid, copy, why)` after (table `access_copies`; put back from a person's History).
  One role per login. Bore-log approval is the `boreapprove` page tag, never a role name.
- `server/src/routes/*.ts` — one router per area (dash, payroll, approval, lineup, permits, permitRequests, leaks, fleet,
  incidents, audits, jsas, oq, jobCosts, importTime, timeDupes, backup, auth, boreLogs, jobMaps...).
  `jobMaps.ts`: lines/events on a job's map (`job_map_items`, photos in `job_map_files` via `docFiles.ts`); view = Jobs page +
  `jobAllowed`, change = page `jobmap`. Front end: `jobMapCard()` / `JM` (Leaflet drawing, no plugin; stations from `jmNear`).
  `boreLogs.ts`: `fileBoreLog(id, by)` keeps one PDF per bore log in its job's `job_files` (`bore_log_id`, category "Bore log";
  form + photos + scanned PDF pages via pdf-lib), called after every save/status/document change (`addDocRoutes` `after`).
  `src/wdr.ts` reads exported Atmos WDR as-built PDFs (pdf-parse with a spacing-aware pagerender); `/dash/job-map/wdr/read`
  and `/wdr/draw` match and draw them (`wdrPlan`, `wdrMatches`); front end `wdrDrawer()`. Hand-drawn (scanned) as-builts (owner, 2026-11-17): a PDF that isn't a WDR export goes to `/asbuilt/read` and `/asbuilt/draw`
  (`src/asbuiltRead.ts`: Claude Opus 5.5 reads street, cross streets, stations, mains, bores, services, fittings, old main; `placeHand` lays them
  along the street between the cross streets with Azure Maps, else two houses with stations; about 10-30 cents a read, kept 2 h by file hash so
  Draw doesn't pay again; src `asbuilt:hand:<hash>`).
- Soil map (owner, 2026-11-30: "incorporate soil types into the map used by the bore superintendent and the Bid team"): `server/soils/<AREA>.json`
  (public USDA SSURGO, one file per county, made by `src/soilsBuild.ts` from the county's Web Soil Survey zip: on the dashboard (soil box > Counties, full access, `POST /dash/soils/load`, kept in
  `<data>/soils`, wins over the shipped copy, each load in `soil_loads`; owner 2026-11-30) or by hand `npx tsx scripts/soils-build.ts <zip>` into server/soils, which the Dockerfile copies;
  Tarrant TX439 and Dallas TX113 so far (Dallas: the owner sent its download, 2026-11-30)) read once by `src/soils.ts` (grid lookup, `soilGrade`: hard / watch / ok / none and plain notes, `soilKind`: the kind of soil the
  map is colored by unless "How hard to bore" is picked, owner 2026-11-30; the words and colors
  are the page's `SOIL_W` / `SOIL_C`). `routes/soils.ts` `/dash/soils` (`/at`, `/area`, POST `/along`; logins with Jobs, Job maps, Bore Logs,
  Bids, Projects or RoboBid). Zoomed out (owner, 2026-11-30: "without having to zoom in so far"): `/area?z=&f=2` from zoom 9, soils.ts `tierRings` thins each area per zoom level (`TIER_EPS`/`TIER_MIN`, in screen pixels, cached) and f=2 sends rings as whole-number steps + only kind/grade per soil; the page (`soilFetch`, `SOIL_MINZ`) refetches when the zoom level changes and draws on one canvas (`so.draw`). Front end `soilLayer(o, L, opts)` on the job map (JM), the Jobs page map and the RoboBid builder; a map with its own
  click handler passes `ownClick` and calls `soilTap` first. Next step agreed with the owner: the nationwide USDA service instead of county files.
  Bid map (owner, 2026-11-30): Bids page List / Map (`bdq.mode`, `mapDraw` / `pinStart`); `GET /dash/bids/map` places each bid by its Location
  (maps.ts `placePoints`: typed places looked up like a job's, cached in geocodes, 8 a call) or its hand pin (`bids.pin_lat/pin_lon`, `PUT /dash/bids/:id/pin`);
  the popup's Soil here calls `soilShow`.
- `server/src/permitCo.ts` — permits per company: SQL functions `in_co(subsidiary_id)` / `cur_co()`; every permits query
  must use `in_co(subsidiary_id)` and inserts set `subsidiary_id`.
  Seeing vs changing (owner, 2026-11-18: "anyone with view and change access on the permits page to be able to see everything on the permits and
  traffic control, including the rent check"; their own company, changes stay in their areas): any login with the Permits page sees every permit,
  every Traffic Control setup and the Site Barricade rent check of its company (list, map, search, export, compare, Permits home, files, Ask).
  permits.ts `areasOf` = the areas a login may CHANGE (page: `d.mine`, `canEd`/`inMine`; another area's job opens read only). Held to their areas
  on purpose: the expedite menu count, Needs your attention (`permitSummary(w, true)`), new requests to mark seen. The rent check has no dollars;
  its upload and notes stay with the office (`unlimited`). Access test: `pvA01` (View) and `pmA01` (Change), marker RENT CHECK.
  Compare with the workbook (owner, 2026-11-16): `POST /dash/permits/compare`, any login with the Permits page, read only, every area of its company
  (2026-11-18): jobs that disagree field by field, workbook-only jobs, open dashboard jobs not in the workbook; matched like Load (`cluster`).
  Loading the workbook stays Change + every company.
  `permits.no_permit` = locates only (no city permit; the leak sheet load's Locates box): the step skips the permit stages. The step rule
  is the rulebook's `permitStage` (web/rules.js); the page (`pmStage`), permits.ts, permitAlerts.ts and Ask all use it.
- OQ dates typed on the dashboard (owner, 2026-11-20: "on the OQs page, i need the user to be able to edit the dates"; every kind: expiration by
  customer, each ISN task's date, Orientations, Evaluations, Testing Schedule; Change on the OQ pages; next upload: the newer date wins): `src/oqEdits.ts`
  writes the date where the uploads keep theirs (oq_people / oq_tasks / oq_lists data) and keeps `oq_date_edits` (value + base = the uploaded date it
  replaced); both importers pass their dates through `incoming().take()` first (a typed date stays unless the upload has a different, LATER date, which
  wins and closes the edit). `PUT /dash/oq/dates`. Page: the person panel's Edit dates (`oqDateEdits`, `oqDatesWire`: fieldSave per date; a customer
  ISN decides "follows the task dates below"; `p.wb` = the tracker's own dates), a list line for someone not on the tracker opens `oqListDates`.
- `server/src/oqIsn.ts` — ISN exports, rank tasks (`meta oq_rank_tasks`), re-prints (`oq_reprints`).
- `server/src/fleetHours.ts` — Tenna hours/miles/PM/work orders/fuel/idling imports.
- `server/web/index.html` — the entire front end (~9k lines, vanilla JS). Key pieces: `S` (state), `api()` (fetch
  wrapper adding auth + X-Bobcat-Company), `MODULES` (pages), `may(page, level)`, `allowedModules()`, `NOT_ROLLED_OUT`,
  `go(id)`, `chooseCompany()`, the hidden detail pages `job` / `employee` / `customer` (`openJob`, `openEmp`, `openCust` -> S.jobPage / S.empPage / S.custPage, kept in NAV, pop-out and Back; a customer's Edit details is `editCust`), `S.architect` (only the Architect opens Logins: server `isArchitect` / `needArchitect`), `openDrawer()`, `tapTile()` + `drillDrawer()` (every tile must drill down),
  `RANK_WORD`, OQ helpers (`oqPrep`, `oqTaskPerson`, `oqReqFor`, `oqStatus`, `oqPills`).
- `azure/` — `deploy.ps1`, `set-secret.ps1`, `restore.ps1`, `allow-my-ip.ps1`, `vm.json` (host, user `bobcat`, key path).
- `backup/` — nightly copy scripts (run on a PC by the user). Locked (owner, 2026-11-19, the security check: "Lock, keep in OneDrive"): `BackupLock.ps1`
  locks each nightly zip (`*.zip.locked`) and each uploaded file (`Locked files\`) on the PC before it goes into the OneDrive folder (AES-256-CBC +
  HMAC; unlock key in `%LOCALAPPDATA%\BobcatDashboardBackup\lock-key.txt`, DPAPI; the owner keeps the recovery copy: `Set-Up-Nightly-Backup.ps1
  -ShowLockKey`, never run it for them). Open with `Unlock-Backup.ps1`; `azure\restore.ps1` unlocks by itself. The unlocked zips/Files from before stay
  until the owner says ("keep them for now"). Backups page: only the Architect downloads (`backup.ts`). Two-step backup codes are an HMAC with a key
  from JWT_SECRET (mfa.ts `keyed`), the push key is sealed (push.ts), the sign-in log keeps only 2 letters of a username nobody has (mfa.ts `logAttempt`).

## Conventions
- **The rulebook** (owner, 2026-11-12): business rules the page AND the server both need live once, in `server/web/rules.js` (plain JS,
  no imports; the page loads it as `window.RULES` before its own script, the server through `src/rules.ts`, which only adds types).
  Today: permit steps, positions together, who needs which OQ tasks, the field ticket form (`TICKET_FORM`, `ticketWhen`, `ticketLines`: Time Entry,
  the ticket's panel and its PDF), foremen's time entry window (`entryWindow`: this week + last week until
  9 AM Central Monday; who it holds and the server checks = `src/entryWindow.ts` `timeHeld` / `checkEntryDays`, on new, changed, deleted time and 0s). Never copy a rule out of it; put a new shared rule in it.
  `test/rules.test.ts` (first part of `npm run test:access`, so every deploy) fails on a copy (telltale pieces of each rule), on the page
  not loading it, and on a rule giving a different answer than the owner decided (its examples: change them with a rule on purpose).
  A change to rules.js is a new page version (index.ts hashes it with index.html), so open pages offer Refresh.
- Speed (owner, 2026-11-13): picking a company downloads the time history once per device: `/dash/data ?tv=` (db.ts `histRev`, triggers on
  imported time, entry_notes, day_marks, jobs, users) answers `keep` when the page's copy (IndexedDB `bobcat-hist`, `HC` in index.html, per login/company/
  archive) is still right; sign-out wipes it. A new table that feeds `time`/`notes`/`marks` needs a hist_rev trigger too. Home tiles ask for slim answers: `/dash/permits/map?open=1` (open permits' dot info + rulebook step) and `/dash/bore-logs?lite=1` (no rods); keep new Home tiles slim too.
- Shared helpers (don't copy them into new files): server `src/shared.ts` (`HttpError`, `addDays`, `mondayOf`, `centralToday`, `LOGO` for PDFs),
  `src/fuzzy.ts` (`lev`, `fuzzy`, `norm`); front end `saveBlob(blob, name)` to save a file. Small saves call `reloadLists()`,
  imports/merges/deletes `reloadAll()`. Payroll builds are reused 20 s (`forgetPayroll` on every write, index.ts).
- Money (owner rule, 2026-11-11): any dollar amount (costs, pay, rates, per diem, invoices, bid prices, fuel cost) is only for full
  access and roles with the `money` page: check `seesMoney(w)` on the server (refuse or null the fields) and `seesMoney()` on the page.
  A section borrowed from another page (Job files' bore logs, an employee's trucks, lineup crews...) needs that page's access too.
- Switches (owner, 2026-11-17: Logins is "too complicated"): an on/off feature for a role (a tag) is an `ACCESS_PAGES` entry with `sw` (1 = use its `note`, or the text) + an id in `PAGE_IDS`; the role editor shows it under Extras (plain on/off cards), not in the page table. Today: Ask the dashboard, Ask for traffic control, Send announcements, Load as-built reports, New JSA button, Enter job requests, Approve bore logs, Permits split by area (`pmareas`: the Permits list's area headings; given once to roles changing Permits that aren't superintendent/foreman, and Safety/OQ; meta `pmareas_tag`). Lineup split by area (`lusplit`, 2026-11-17: area headings + one-area buttons on the daily Lineup, `sectionsHtml`; off for every role until ticked). Lineup: every area (`luall`, 2026-11-18, for the Locusview login): with Lineup, see every area's
  crews (Day, Map, Calendar, the Home map); lineup.ts `sees()`; changing still needs the area to be theirs (`mine()`).
- New page: add a `MODULES` entry, an access page id in `PAGE_IDS` (access.ts) + `ACCESS_PAGES` (index.html) or reuse
  one via `page:`, and enforce it server-side with `can()`. Pages that belong to Fleet/Safety/OQs set `cos: [...]`.
- Match/link people by employee number (`users.external_id`); show names prominently.
- Each employee's ISN # is `users.isn` (owner, 2026-11-13): `src/isnSync.ts` fills it from the OQ tracker (oq_people.isn, New Hires) by employee #
  at start, after a tracker upload and after an employee change; the tracker wins, the Employees box is for people not on it. A form that
  asks for an ISN # fills it from there (the incident report's Find the employee does).
- Store rank codes, show words (`rankWord`).
- Pages must fit a 375 px phone (wide tables inside `.tablewrap`).
- Tiles: `tapTile` + `drillDrawer`, list total = tile number.
- Every page's tile rows (`.kpis`) can be shown/hidden/reordered per person (`tilesScan` watches the page; `users.tile_prefs`); Home's
  grid has chart tiles (`HT_CHARTS`: `chCols` columns over time, `chRank` ranked bars, one hue `--bar`/`--bar-mute`; `alt` pairs a
  number tile with its chart). The two round buttons top right (`tbSync`): Pop out (the only one) and Edit (Arrange / Add tiles /
  Light-Dark, `themeSet`; kept on the login in `users.theme` via `PUT /dash/me/theme` so it follows the person to every device, with localStorage `bobcat-theme` as the device's copy), on every screen once signed in (Choose a company too); the menu offers only
  what the person can do there. Columns on any table: `colsScan`/`colsApply`/`colsDrawer`, saved in the same `tile_prefs` under
  `<page>#t<colHash of the titles>`; header cells keep `data-cio`/`data-cid`; tables whose header spans columns are skipped.
- Needs your attention: full-access logins pick which kinds of lines show (`ATT_CATS` in routes/attention.ts, `users.att_off`,
  `GET/PUT /dash/attention/cats`); each line opens its page with its filter (`ATT_PAGE`/`ATT_OPEN`, `S.keepFilters`). Full access can
  give a person more kinds of lines on top of their access (`users.att_give`, `AUTO` gates in attention.ts, `/people`, `/for/:uid`,
  logged with logAccess); given lines use the person's own reach, and money lines still need the Money tag.
  A role can give lines too: the Notifications column in Logins > Roles (`access_positions.notify`, `roleNotify`/`setRoleNotify`/
  `roleCats` in attention.ts, `GET /dash/attention/role-cats`; owner 2026-11-12); ticking it ticks View; only the Logins role editor sends
  `notify` (Roles and access leaves it alone); changes are logged on the role. `jobreq` comes with access only for full reach + Change on Jobs. With a side panel open,
  the two round buttons move beside it (`tbAside`). New job numbers: superintendents (role name has "superintendent") get a line for
  jobs added in their areas (`newJobsFor`: `lineupAreas`, `jobs.created_at` after `users.jobs_seen_at` / meta `job_news_start`, last
  14 days); it opens `newJobsDrawer()`, whose Got it sets `jobs_seen_at`. OQs running out for my people (`oqdue`): `src/oqDue.ts`
  uses the same required-task rules as the OQ pages, from the rulebook (web/rules.js: oqReqFor, oqNoneFor, oqCounted...); supers = their company + `lineupAreas`, foremen = `crewOf` (oq.ts); opens in the box
  (`attOqDue`).
- Everyone has Home (`allowedModules`: overview always); without the `overview` page in their access it's `homeBasic()` (attention box +
  page buttons, no time data). Don't make Home load data a page's own access doesn't give.
- Announcements and phone notifications (`routes/notify.ts`, `src/push.ts`, `web/sw.js`, `web/manifest.webmanifest`): announcements go
  to everyone or companies/areas/roles (recipients fixed at send: `announcement_to`; read receipts `announcement_reads`); senders = full
  access or the `announce` tag (the Safety team role has it: owner 2026-11-13, meta `safety_announce_2026`). Web push is done by hand (RFC 8291 encryption checked against the RFC's example; VAPID key pair made
  once in meta `vapid_keys`, never shown); only real push-service hosts are sent to (`PUSH_HOSTS`). `pushAttention()` every 30 min,
  6 AM-7 PM Central, sends new or grown attention lines (`users.push_att_state`). The service worker caches nothing.
- 3D job models (`routes/models.ts`, page `models`, named RoboBid in the menu, under Jobs): self-contained model pages Claude builds per job (drawings + USGS 1-m lidar
  + NAIP photo + OpenStreetMap; the sources and the build steps live in the session scratchpad, not the repo: the drawings are customer-
  confidential, so models and their data never go in git). Stored in table `models_3d` (soft delete), uploaded by the Architect, shown in a
  `sandbox="allow-scripts"` iframe (srcdoc; no sign-in or dashboard data inside). The server swaps the model's CDN three.js tags for the
  dashboard's npm `three@0.128.0` inline. Who: the Architect + meta `model_users` (like Invoices; Jeremy Christian added once by name); the Architect gives or takes it on the RoboBid page (`/dash/models/people`, logged on the person's History).
  The page sends the model an Azure Maps satellite + road-names picture (`m3dSatellite`, tiles `satellite` + `hybrid` via /maps/tile)
  after the model posts `model-ready` with its UTM box. Access tests plant a CANARY-MODEL model that only the Architect may open.
  RoboBid builder (Stage 1 of the loader, 2026-11-12): a model can be BUILT (kind 'built'): the owner/Jeremy draw the route on the Azure
  satellite map, enter cover, bores (in/out station, angle, cover under the low point) and features; `POST /dash/models/build` saves the
  spec and fetches the ground (`robobid/dem.ts`: USGS 1 m lidar by HTTP range requests, TNM search retried), NAIP photo and OSM roads
  (`robobid/build.ts`) into `<data>/models/<id>.json`; a rebuild with the same route skips the fetch. `web/robobid/viewer.html` is the
  general viewer (MODEL injected at `/*__MODEL__*/`); stations run along the drawn route from the start station. Stage 2 (Claude reads
  the drawings and fills the builder) is not built.
- Crew board (owner, 2026-11-13: crews as draggable name bars; "my moves should be the final say"; only superintendents and office adjust):
  `routes/crewRoster.ts`, tables `crew_roster_crews` (area, label, foreman_id; soft delete) and `crew_roster_people` (one row per person: crew or
  none, position, equip, notes), every move in `crew_roster_moves` (put back), the whole board copied to `crew_roster_copies` before a
  workbook load or restore. View = Crews page (held to areas: only its areas' crews, `lineupAreas`); move = Change on Crews, within own
  areas unless unlimited; workbook load (`POST /dash/crew-roster/import` preview, `/import/apply`) = Change + every company. The
  "Crew Master Tracking Sheet" reader: a sheet per area, numbered crews, swapped Name/Position columns, headings (Dump Truck Drivers,
  Extras) start groups, one-word names never auto-match, `ALIASES` holds the owner's nickname answers. Foremen's crews for the OQ heads-up
  (`crewOf`, oq.ts) come from the board when they lead a crew there. Front end: Crews page tab "Crew board" (`RB`, `rbDraw`, `rbBind`
  pointer-drag by the ⠿ grip, Move button for keyboard); "Who worked together" is the old weekly time-sheet grouping (`findCrews`).
  Owner 2026-11-13: a view-only Foreman role sees only their own crew (`ownCrews`); people dismissed on Employees drop off the board by
  themselves (`dropDismissed`, logged as a 'dismissed' move, put-back-able); "Add people not on the sheet" (`/extras`, office only) puts active
  field employees with time in a board area in the last 30 days into that area's "Extras (not on the crew sheet)" crew, after a ticked list.
  Workbook preview (owner, 2026-11-13): a name matching someone dismissed on Employees gets Extras for now / Terminated; Extras for now puts them on
  the area's Extras crew and brings them back on Employees (`bringBack` in /import/apply, logged with logAccess); Terminated leaves them off.
- Lineup (owner, 2026-12-01): New Leak is off the form, the calendar and the Excel download (`LU_COLS`); a value saved before rides along on its row (`data-nl`, sent back on save), the workbook upload still reads it. Seen ticks ("specifically myself and brett dupes ... notate which ones weve already seen"; answers: Daily lineup + Calendar, each person's own, a line changed after the tick shows unseen again): lineup.ts `lineup_seen` (user, date, crew key, `crewSig` fingerprint of the line), `seenFor` adds `reviewer`/`seen` to /day and /week, `PUT /dash/lineup/seen`; a reviewer's own edit keeps their tick (`keepMySeen`). Who: the Architect + meta `lineup_seen_users` (Logins > Given just to them "Lineup: Seen ticks"; Brett Dupes once by name, meta `lineup_seen_added:brett dupes`). Page `seenHtml`/`seenTick`, instant (own screen only); a seen line is blue (`lu-seenrow` / calendar `lc-seen`, owner 2026-12-01). Access test: the "Lineup Seen ticks" block.
- Foreman recommendations (owner, 2026-11-16: superintendents "make a guy a foreman ... show it to the admin as a recommendation"): crewRoster.ts
  `setForeman` (every foreman pick goes through it): a pick by a login without full access, of someone whose rank isn't FOR, changes the board at
  once and adds a pending row in `crew_foreman_recs`. Full access: a box on the Crews board + attention key `frec`; Accept sets users.rank = 'FOR'
  (logAccess), Deny puts back the crew's foreman from before (`prev_foreman_id`). A newer pick or the person leaving the crew drops it.
  Moves from another area (same day): `movePerson` lets a superintendent put anyone on their own crews, even from another area's crew or "not on a crew";
  without full access that move is a recommendation (`crew_roster_moves.rec` = pending, `rec_from_area`), shown as "Moved in from D04" and in the same
  box (`/move-recs`); Deny sends them back. Taking someone off another area's crew to nowhere is still refused. Attention counts both (`pendingCrewRecs`).
- Field ticket on Time Entry (owner, 2026-11-13: "the full bore log style but no signature panel for the fcc"): `TK_GROUPS` is the form;
  `TK` keeps the answers (`TK.v`) and photos (`TK.files`) while the form shows a status card and opens the ticket in a side panel laid out
  like the bore log (plain headings, sized boxes, numbered Yes/No lines). They save with Save time; photos then go to `POST /dash/ticket-docs/
  :ticket/files` (table `ticket_files`, `ticketAccess` in dash.ts: whoever saved it the same day, or full access; taking one off = full access).
  Each one is also copied into the job's Files as "Field ticket" (`ticketFilesToJob`, job_files.ticket_file_id; owner 2026-11-13).
- Field Tickets page (owner, 2026-11-30: "i need a form like the bore logs page but it has the field tickets from the time entry page"; answers:
  Poly's leak tickets only, supers + foremen + office, approved like bore logs, By job + By foreman): `routes/fieldTickets.ts` (`/dash/field-tickets`),
  page `fieldtickets` (`ftq`, MODULES after Bore Logs, POLY_ONLY). Reach: `ftSees`/`ownOnly` (unlimited = every ticket in the page's company; held
  to areas = `jobAllowed`; a foreman with View = tickets they saved or have time on). Approve / Undo / fix answers (PUT, cleaned by the rulebook's
  TICKET_FORM field types) = Change, held to reach; approved = full access only; `tickets.approved_by/at`, every fix/approval in `ticket_changes`
  (before/after). `meta ticket_approvals_from` (older = "before approvals", not counted); access given once by meta `fieldtickets_access_2026`.
  `ticketAccess` (dash.ts) lets a login with only this page open a ticket's photos through `ftSees`. Attention key `ftkok` (category `ftk`).
  Access test markers A01/A02/BETA TICKET + a "Field Tickets" block (shown to fail when foremen see everyone's).
  Paper tickets + the New button + Home (owner, 2026-11-30): Invoices' paper reader is shared (invoices.ts `splitTicketPdf`, `readPaperTicket`,
  `turnTicket`, `savePaperTicket`, `paperFail`); fieldTickets.ts `/paper/*` and `/paper` (reach-checked `jobFor`, foremen `checkEntryDays`),
  `/new` (typed: the rulebook's TICKET_FORM, required answers for non-staff, 409 on a second one the same job/day unless `again`), `/jobs`, `/mine`,
  `/:id/scan`. Who: `mayNew` = tag `ftnew` (switch; meta `ftnew_access_2026`: Foreman + Superintendent roles) or Change here; whoever saved a ticket
  opens it and fixes it until approved (`fixes`; dash.ts `ticketAccess` lets the saver in). Page: `ftLoader(o)` takes {base, files, checkAll, foreman,
  pre, done}; shared `ftOpen`/`ftPdf`/`ftPhotos`/`ftFormHtml`/`ftFormRead`; `ftNew()`; Home `myFtBox()` (from attHomeBox); the round New button
  `#nw-fab`/`nwItems`/`nwFabSync` (beside `#sd-fab`; New JSA moved in from Choose a company, the sidebar and Home).
- Download reports (owner, 2026-11-16; Admin, full access only, page `reportdl`): `routes/reportExport.ts` lists bore logs, incident reports,
  Daily Safety Audits and JSAs by date added or report date; the ticked ones come down as one .zip (one-use ticket, like Backups): a folder
  per kind, a folder per report with its PDF and every file on it, plus Contents.txt. Each kind's PDF + files come from its own route
  (`boreReport`, `incidentReport`, `auditReport`, `jsaReport`, field tickets `ticketReport` in dash.ts + `src/ticketPdf.ts`, permits `permitReport` + `src/recordPdf.ts`, a plain record PDF to reuse); a new kind of report
  gets one of those and a `KINDS` entry.
- Leak sheets on Job Requests (owner, 2026-11-16): a PDF added to a request is read with the Jobs page's leak sheet reader (leaks.ts
  `readLeakSheets`, shared): leak # (`job_requests.leak_no`), details (`leak_info`, the job's notes on Enter job; the leak # goes to Permits too),
  address, city, FCC, area. Several leaks = one request per leak (`POST /dash/job-requests/:id/leaks`; extra requests keep the requester, company,
  type, area, work order; each gets its own pages). The form reads on drop (`/read-leaks`); an older request has Read the leak sheets (`/:id/read-leaks`).
- Photos and files on a record (owner, 2026-11-13): front end `docsBox(el, {base, id, canAdd, canRm})` (saved record) and `docsPend` + `docsSend`
  (a new one, sent after the save); server `addDocRoutes` + `GET base/:id/files`. Used by Permits (`permit_files`, also on a new permit) and
  Traffic Control setups (`tcp_files`, tcp.ts `tcpFileWho`: add = change on Permits or the ask tag, remove = change on Permits). Reuse it.
  Videos and big files (owner, 2026-11-18): `GET base/files/:id/link` (same checks as opening it) gives `/file-stream/<folder>/<id>/<ticket>`
  (docFiles.ts `fileStream`, 4 hours, that file + login, Range requests, `?dl=1` downloads); the page's `docLink`/`docSave`, and `fileViewer`'s
  `link` option, play videos and download from it instead of pulling the whole file into the page. Used on Bids and job files (jobFiles.ts
  `/file/:id/link`, its own checks, then `streamLink`; another table registers with `addStreamSource`).
  Videos that won't play in every browser (owner, 2026-11-18: a 5.3K H.265 drone video on a bid): `src/videoCopy.ts` looks at each video once with
  ffmpeg (in the Dockerfile) and makes a 1080p H.264 copy `<stored>.web.mp4` (column `web_copy`: "-" plays as is, "!" failed); View plays the copy,
  Download the original. One at a time, lowest priority, 2 threads; kicked by uploads and every 30 min (whenPrimary `startVideoCopies`).
- A page that takes uploads has ONE Upload button and the drop box (`pageDrop(root, { input, text })`, the Bore Logs box: drag files
  anywhere on the page, click to pick); the server tells file kinds apart (e.g. TCP tracker vs the open-jobs report), not extra buttons.
- Uploads: any `input[type=file]` is also a drop target (one shared handler in index.html; the card/drawer around it lights up).
  A page with its own drop zone must call `preventDefault()` on drop so the shared one leaves it alone.
- Save buttons (owner, 2026-11-13: "make the save button standard on just about everything"): an edit waits on the page until the person
  presses Save (with Cancel to drop it); don't write to the server straight from a change/drag/blur. A page holding unsaved edits gives its
  MODULES entry `unsaved()` (and `discard()`): `go()` then warns once before leaving, and add a `beforeunload` check. Crew board: RB.pending /
  RB.fore, `PUT /dash/crew-roster/save` (all or nothing), a sticky Save bar, Undo last save; "Still to sort out" list at the bottom.
  Lineup: changed areas and bore rigs wait in `this.timers` (no timer) for the `#lu-savebar` Save; day/tab change warns (`leaveOk`).
  A single field (a pick list, a box, a tick, a name picked from a search) uses `fieldSave(el, save)`: Save and Cancel appear beside it;
  `fieldsWaiting()` makes leaving warn. Payroll Approval is an Approve / Undo approval button (`approveGo`). Job pin: Save location.
  Left instant on purpose (only the person's own screen): Home for, hiding a Needs-your-attention line, the phone notification tick.
- Time changes (owner, 2026-11-16: "for every time entry line that gets changed ... who, when, and what is was changed from/to"; page `timechanges`,
  Time menu, full access): `src/entryChanges.ts`. Edits: `entrySnap(ids)` before the UPDATE, `logEntryChanges(snap, by, how)` after, one row per
  changed line in `time_entry_changes` (Time History edit, Payroll fix, payroll's Deny); a new way of changing time must call both. Deletes are
  read from `deleted_entries`, so every delete must keep its copy there (all do, including an employee's own).
- Legal (owner, 2026-11-16: "a new subsidiary called legal that has all of the stuff that safety currently has plus this stuff ... only people that it is
  specifically given to"): a company (db.ts) shown on Choose a company only to the Architect + meta `legal_users` (access.ts `canLegal`; given/taken on the
  Injury rates page by the Architect, logged). Not every full-access login. Inside Legal a given login gets Safety's pages for every company (`LEGAL_REACH`:
  Change where they already change them, else View). `routes/legal.ts`: injury cases (`legal_injuries`: OSHA 300 column, treatment ticked; the rule is the
  rulebook's `oshaRule`/`oshaGap`, 29 CFR 1904.7), rates per OSHA log (Bobcat Contracting = Pipeline + Poly; hours = the log's official OSHA hours for the
  month in `legal_hours` (typed, or loaded from the workbook's Input-Lagging tab), else dashboard time by the employee's company, else a month with no hours
  shown as a warning; the time isn't loaded for every company for the whole year yet, owner 2026-11-16), corrective actions (`legal_cas`, proof files `legal_ca_files`). Every save logged before/after (`legal_changes`);
  removes are soft. Incident reports feed it (step 1, 2026-11-16): `injuryFromIncident` (legal.ts, called after every incident save) makes a
  "to classify" case for a report ticked FA Only by Physician / Beyond FA Only or medical needed = yes, or links a case for the same person within 3 days
  (`sameCase`); a case once made is never changed by the report. 2026 reports were done once (meta `legal_incidents_2026`). Corrective actions carry
  `incident_id`; the incident panel shows Legal's people a Legal box (`lgIncBox`, `/for-incident/:id`). Needs your attention (step 2): category `legal` (keys lginj, lgca,
  lgproof, lghrs; `legalAttention()` in legal.ts) shows only to canLegal logins and is never given or ticked for a role (no AUTO entry). Step 3: incident
  reports have a Safety review (division, event type, cause, fault + note, DOT, police #, evidence; choices = rulebook `INC_REVIEW`); the workbook's
  Incident Register loads by the same upload (`regRows`/`regMatch`/`regFill`/`regNew` in legal.ts: matched within a day by employee #, last name, job #; fills
  blank boxes only; unmatched = a closed report "from the register"; `incidents.register_ref`, set by the loader only; analyst notes never loaded). The safety workbook loads by upload (`/import` preview, `/import/apply`; facts only, never its analyst notes). Access test marker CANARY-LEGAL.
  Claims (owner, 2026-11-24, Glen's claims tracker): `legal_claims` (soft remove, history kind `claim`, the top note meta `legal_claims_note`), page `legalclaims`; dollars for every Legal login (owner, not the Money tag); the tracker loads by the same `/import` (`claimsPreview`: tabs with DOL + Claimant headings, read by heading; `wb_key` = date of loss + claimant's first word) then `/claims/import/apply`; attention key `lgclaim` (next date within 7 days); `/for-incident` lists linked claims.
- Org chart (owner, 2026-11-16: "provide like an org chart that I can move people around and give them the right access"; problems: people can't see
  enough, too many clicks; a box = who reports to whom, "Their title = their pages. Their spot = whose stuff they see"; moves shown first, then Save): page
  `orgchart` (Admin, the Architect only, `m.arch`; `OC` in index.html: Chart / List, drag onto a boss or tap -> title + Reports to). Server dash.ts `/org`,
  `/org/check` (runs the changes in a transaction it rolls back: who gains/loses what), `/org/save` (title = applyAccess with that role, a copy kept;
  moves in `org_reports` + `org_moves`; logged on each History, including a boss's changed reach). access.ts `reportsReach`/`withReports` (in whoIs):
  a boss held to a company also sees the job codes and areas of everyone under them in that company (all levels; someone whole-company under them =
  whole company); only adds; own-time-only and every-company bosses unchanged; reports in other companies add nothing yet. Access test checks it.
- Projects (owner, 2026-11-17: Pipeline is "more of a project based entity ... several miles and several months"; page `projects`, `cos: ['Pipeline']`,
  Jobs menu): `routes/projects.ts`. A project = one job: start, target finish, route length, steps typed per project (no default list; planned ft,
  `amount` $ Money only), milestones; foremen add feet per step per day (`project_feet`, one row per step/day/person, a day note in
  `project_day_notes`) with the `projfeet` tag, held to the rulebook's `entryWindow` like time (`timeHeld`). The server works out every number
  (`summary`): % per step, overall % weighed by the steps' dollars when every step has one (else equal), expected % = straight line start -> target,
  schedule (behind/ahead = 2 points), milestones late; Money: contract = steps' amounts, change orders (`project_cos`), revised, earned = overall x
  revised, cost/billed from `job_costs`. View = jobs it can see (`jobAllowed`); Change = set up + fix anyone's feet; removes are soft; every change in
  `project_log`. Supers got Change, foremen View + projfeet once (meta `projects_access_2026`). Job page card: `pjJobCard`. Access test: PROJECT $.
- Bid jobs on Project Management (owner, 2026-11-18: project management "will really only be for Bid jobs (jobs that have a number in the bid price column
  that were awarded to Bobcat)"; "this is David Latimer's sheet ... he is the only person who should see them ... set up in a way that i can segregate it"):
  `src/bidBooks.ts` (tables `bid_books`, `bid_book_people`, `bid_projects`, `bid_project_log`; `jobKey` ATM4029 = 01-ATM-04029; `bidJobFor`/`hiddenBidJobs`/
  `myBidJobIds`) + `routes/bidProjects.ts` (`/dash/bid-projects`). A bid list = one person's sheet; the Architect makes it and picks who sees it (logged with
  logAccess); only the Architect and the list's people see its bid jobs, whatever their job codes (other full-access logins don't). Filled by uploading
  that person's Bid Projects workbook (preview, then load; rows awarded to Bobcat with a number in Bid Price; T&M left out; jobs no longer in the file
  come off, kept; a load by anyone but the Architect takes only their own company's jobs, `keyAllowed` in bidBooks.ts, security check 2026-11-19) or by putting a won bid with a price (Bids page) on a list. Target profit % is ONE per list (`bid_books.target_pct`, set at the
  top of the list like Fleet's fuel price, Money; a load never touches it): target cost = bid price x (1 - %), cost used = Job Costing's cost / target
  cost; revenue = Job Costing's revenue (+ invoices since), with bars on each line (revenue of bid, cost used, profit % with the target marked). projects.ts: a footage project on a bid job follows its list
  (`mayJob`); a NEW project only on a bid job; projects on other jobs are kept ("Not a bid job"). Access test: the "Bid jobs" block.
  Poly Distribution (owner, 2026-11-19: "a project management tab for Poly Distribution ... only need the bid jobs ... Use the bids page and the job
  costing"; answers: one Poly list the owner picks people for, filled by itself; money view only, no footage): lists have a company
  (`bid_books.subsidiary_id`; the ones before = Pipeline, meta `bid_books_company_2026`; inside a company only its lists show, a list made there is
  its own; null = every company). Poly's list "Poly Distribution" (`bid_books.auto`, made once: meta `poly_bid_book`) fills itself: `syncAutoBooks`
  (bidBooks.ts, run when /dash/bid-projects opens) puts every bid marked Won whose job is a Poly job, or that isn't a job yet (the Bids page is Poly's
  schedule; its workbook-loaded wins never became jobs), on it; takes off (kept) one no longer won, keeps one the Architect took off or moved by hand; no
  workbook into it. A line's key = the job's letters-number, else `BID-<bid id>`. Filling in (owner 2026-11-19: "any project that doesnt have a bid
  price, it can be edited by anyone who has access to this page but keep a log"): `PUT /dash/bid-projects/:id/fill` {price (Money), job} by anyone
  who sees the line, only while the Bids page has none (`bid_projects.price_typed`/`job_typed`, typed_by/at; the Bids page's own wins once it has
  one), logged in bid_project_log; page: the panel's Fill in box (Save/Cancel) + a "To fill in" tile.
  More (owner 2026-11-19): "pull all of the Poly Distribution Bid Jobs into here": every open Poly job whose description starts with BID (the
  rulebook's `isBidJob` / `jobKindCodes`: the job-kind codes moved from index.html to web/rules.js, so the Jobs tags and this agree) is on the list too
  (source 'job', its bid price typed); a won bid on the same job shares the line. "cross reference [the bid's address] with the bid jobs and give
  suggestions ... If there is no match even close, give it the option to request job number": bidProjects.ts `suggester` (share of the bid's
  name+location words found in a BID job's description, 34%+, top 3); page buttons put one in the Job number box; none -> Request a job number
  opens Job Requests pre-filled (`jr.prefill`). "a way to notate when the job is complete": `PUT /:id/done` (`bid_projects.done_at/done_by`,
  logged); each list = two compact boxes that scroll on their own, Open then Completed (`.pj-box`, owner 2026-11-19: "two compact,
  scrollable sections ... still being easily accesible"); the Completed tile jumps to its box. "an easy way to give access ... an extra thing on the login": a bid list ticked on Logins > Given
  just to them is the whole access: the page (menu `bidListHere`, bidProjects `me`, pins.ts projects PIN) and that list's dollars (`listMoney`),
  no Project Management page or Money tag needed; footage projects still need the page. `jobKey` also reads Poly's area codes (01-D04-00664 = D04-664).
  Page: MODULES `cos: ['Pipeline', POLY_CO]`; in Poly no footage (no Work done column, Behind tile, + New project, job page Project card) and the
  menu shows it only to the Architect and people on a Poly list (`pmOff` in `polyOff`, /dash/me `bidCos` = `bidCosOf`), so Poly's supers and
  foremen (who have the page for Pipeline) don't get an empty page. Access test marker CANARY-POLYBID (654,321.98, job 01-D04-07777).
  Per Foot and Neighborhood Replacement (owner, 2026-11-19: "make tabs on the Poly Project Management page called Per Foot and Neighborhood
  Replacement. For the per foot jobs, they have a footage on the scope and we charge by foot of pipe laid. They have this weekly update template";
  answers: the field fills it on the dashboard, the form's past updates load once, footage = feet laid THAT week, NR in the name = NR, same prices):
  `routes/perFoot.ts` (`/dash/per-foot`, PIN "projects"; tables `pf_jobs` scope_ft/done, `pf_updates` one row per weekly update (week = Monday,
  qty JSON: soil, pipe [{size, ft}], slShort/slLong/sl (old form)/slIns, plates by day / plateDays, tr; amount + detail = billed at the price list
  when saved), `pf_log`; prices in meta `pf_prices`, START_PRICES = the form's on 2026-11-19, money only, never in rules.js). Which tab and the
  dollars: the rulebook's `perFootTab` / `pfAmount`. Who: see = the Projects page held to `jobAllowed`, or a bid list in that company / the
  Architect (every job); dollars = Money or that list; weekly update = Change on Projects, or View + `projfeet` (foremen, held to the rulebook's
  `entryWindow` like time), or the list; scope, complete, fixing anyone's = Change or the list; price list + loading the form's Submissions sheet
  (`POST /load` preview/apply, by Submission ID; newest revision only, test entries and BID/Hourly jobs left out, 1 ft = 0) = the Architect, the
  list, or full reach + Money + Change. Page: in Poly, Project Management has tabs (`pfTab`/`pfTabBar`: Bid jobs only for the Architect and the
  list, `pfBidTab`), `pfList`, `pfJobDrawer`, `pfUpdateDrawer` (the template's fields; live total for Money), `pfPricesDrawer`, `pfLoadSheet`;
  `pmOff` now also lets anyone with the page in (`pmHas`). Access test: marker PER FOOT $ (24,680.13; jobs 91-A0x-0779x) + its own block.
  Logins' "Given just to them" (owner 2026-11-18: "even for full access, gives me the option to give and take specific things"): `routes/gifts.ts`
  (`/dash/gifts/:uid`, the Architect only): bid lists, Legal, Invoices, Upload time files (`timeup`, meta `time_upload_users`, importTime.ts `canTimeUpload`: check/load/revert time files on Import whatever their reach; owner 2026-11-19, Hannah Perkins; Import otherwise opens only for full access), RoboBid (while on) ticked person by person, Save/Cancel, "Make a bid list for them";
  logged with logAccess. A new thing given person by person gets an `items()` entry there.
- Poly vs Pipeline (owner, 2026-11-17: "the poly division and pipeline division do not share a lineup, jobs, or invoice format. We are going to have
  to build this different"): inside Pipeline the page treats Poly's pages as closed: `POLY_ONLY` (lineup, borelogs, invoices) via `polyOff` in `may()`
  and `allowedModules()`, so their menu items, Home tiles and borrowed pieces go too. Also off in Pipeline: the Crew board tab and Poly's lineup crews
  on Crews (time-sheet grouping only), the leak-sheet loader on Jobs, Leak timing, and the leak field ticket (rulebook `ticketFor(company)`: page
  `tkNeeded`, server POST /dash/entries). Server pages are unchanged (it's not a security line). Pipeline's own lineup, job details and invoices are to
  be built: lineup = crews by project/spread, equipment per crew, station range, daily work plan; jobs = PM/super/customer rep, bid items with unit
  prices, location/county/permits; billing = percent complete, time and materials, lump-sum milestones (not unit price).
- Payroll Approval for Pipeline goes by customer (owner, 2026-11-18): from `CUST_FROM` (week of 11/9) a Pipeline employee's hours go under
  `PL-` + the job's customer code (jobs.cust, else the code in the job number: PL-MAG; Pipeline's own Atmos jobs PL-ATM; their days on Poly's
  jobs PL-POLY "Poly jobs"), in payTab.ts, so Payroll's tabs and exports follow. Buttons are named from Customers (else the code). Reach: a login
  held to Pipeline gets PL- of its job codes/areas; held to all of Pipeline (no codes), every PL- button. Two customers in a week = split, like
  Poly's areas. A week approved on the old buttons before the change keeps them (approval.ts `plTabsOnce`, meta `pl_customer_keep_weeks`).
- Safety documents (owner, 2026-11-18: "a button similar to the ask the dashboard button ... open the pdf of the documents or it takes you to the form";
  "export the forms so that they look very similar to whats in these files, just filled out"): a round Safety button (`#sd-fab`, beside Ask) for EVERYONE
  signed in (owner's answer), its panel `sdOpen`/`sdBody` (search: forms, documents, chapters, pages inside the PDFs). `routes/safety.ts`: the library
  (`safety_docs`, PDFs added by full access only, never in git; pages read once into `safety_doc_pages` + chapters from a "Title .... 87-1" table of contents;
  opened by `/safety-doc/:id/:ticket/:name`, a 2-hour pass, so #page= works) and the forms (`safety_forms`, `safety_form_files`). Forms: `src/safetyForms.ts`
  (fields + where each answer prints), drawn on the paper's measured layout `src/safetyLayouts.ts` (generated from the owner's blank forms; don't hand-edit)
  by `src/safetyPdf.ts`. Owner 2026-11-19: "take the fillable forms out. just make it so they can download the blank pdfs": the Safety button's forms are Download blank PDF only (`/blank/:form`, status "blank": no number, no DRAFT mark); POST /dash/safety refuses (410); the forms saved before stay. (Before: Save = draft (maker + full access see it; the Safety forms team only once it was turned in: `turnedIn`/`teamSees` in safety.ts); Turn it in locks it (then full access / Change on `safetyforms`); a turned-in form's
  PDF is kept in its job's Files ("Safety form", job_files.safety_form_id). Page `safetyforms` (Safety company) lists every one turned in; given once to
  roles with JSAs that aren't foreman/superintendent roles (meta `safetyforms_page`). Download reports kind `safety`. Access test marker SAFETY FORM.
- Pipeline time (owner, 2026-11-18: the paper Daily Timesheet; "a weekly view that looks like a calendar that they can just tap the days"): in Pipeline,
  Time Entry opens on the week calendar (`PW` in index.html; tab "One entry" = the old form). `routes/pipeTime.ts`: POST /week (job, days, crew with
  letter/start/end/pd, `days[date]` = that day's desc/equipment/materials (page: `S.pw.base` + `own[day]`, "Same as" the day before, `pwEff`); desc = each line's note; overlapping time is skipped), tickets in `pipe_tickets` (one per job/day/saver,
  soft remove), PUT /ticket/:id (its maker, superintendents and the office only: `editsTicket`). Letters and the sheet's equipment are the rulebook's `PIPE_LETTERS`/`pipeRank`/`pipeLetter`/`PIPE_EQUIPMENT`.
  Per diem ticked = `per_diem_asks` (pending); payroll (`reviewsPay` + Money) approves with an amount (-> `per_diem_extra`) or denies; Payroll page
  `loadPdAsks`, attention key `pdask`.
- Time edits reviewed by payroll (owner, 2026-11-13: "the person doing payroll gets a tag that says edited and the ability to accept or deny"):
  `src/editReview.ts`. A time change by anyone but payroll (`reviewsPay`: Change on Payroll + every company) sets `edit_review='pending'` with
  `review_base` = the entry just before (`baseOf` before the UPDATE, then `markEdited`); call both on any new way of changing time. Payroll: the
  `#p-edits` list and an Edited tag on pay lines (line tuple [9]) dropping down before/after (`peDetail`) with Accept / Deny (`/dash/payroll/edits`);
  Deny puts `review_base` back; every decision logged in `entry_edit_reviews`. Supers see "waiting for payroll" / "denied" pills; attention key `tedit`.
- Paid holidays (owner, 2026-12-02: "recognize certain days as paid holidays ... thanksgiving, Christmas Eve, Christmas, and New Years Day ... no matter what is entered, they get 8 hours"): the days are the rulebook's `paidHolidays`/`paidHoliday` (4th Thursday of November, Dec 24, Dec 25, Jan 1; a Saturday/Sunday one isn't paid; from `HOLIDAY_FROM` = Thanksgiving 2026, which the owner wanted included). payroll.ts `holidaysIn` (inside `buildFresh`, nothing in the database changes): hourly people (not salaried, not let go by then) with time anywhere in that Mon-Sun week get one "Holiday Pay" line of 8 hrs; that day's typed hours, per diem, rig and 0 aren't paid (hand-added one-offs still are); job = the -00000 overhead of the area they worked most that week (same company number first), else their most-worked job; tab = the pay area they worked most that week (`holTab`, so that approval covers it); the day is left out of the overtime 40 (`otRows`); hours file earning code HOL (`HOLIDAY_CODE`). Payroll Approval: no one is "missing" on a paid holiday (areaWeek), cells carry `hol`, the day heading names it.
- "Your pages" ribbon (owner, 2026-11-13; moved out of the menu into a ribbon across the top of every page 2026-11-16): pins, plus with more than
  8 pages the most-opened (up to 6) (`navTop`, `navCount` in go(), `PUT /dash/me/nav`, users.tile_prefs.nav); `navRibbon()` is drawn by go() above the
  page heading, worked out when the menu is built (S.navTop) so it doesn't shuffle; it stops before the round buttons (`--tbw`, set in tbSync); not in
  pop-out windows. The menu keeps every page in its group. Pins: the ribbon's ✎ or the pencil menu's Your pages.
- What a number means (owner, 2026-11-16: "little tags when you hover ... what its calculating or where the info is from"): `HELP` in index.html
  (by page id: tile labels / Home `.ht-l` / column titles -> a short note; "re:" keys are patterns), applied by `helpScan` with the tiles/columns
  watch: a CSS-only "i" (`.hlp`, no text, so saved tile and column layouts keep their keys), hover to read, tap the i on a phone. A new tile or
  column that's calculated or from an upload gets a HELP note. Never on the OQ pages (`HELP_NO`: no data sources on OQ screens).
- Legal's Home (owner, 2026-11-16: called "Home", arrangeable like the others): `legalhome`, Legal's first page = a Home grid (`homeTileRow(el, 'legal')`)
  of HT tiles lg_* and charts ch_lg_* (group Legal, ok = S.canLegal, src `legal` = `GET /dash/legal/home`; `ratesFor` shared with Injury rates). Its
  layout is saved apart from the main Home: `PUT /dash/me/tiles {home:'legal'}` -> users.tile_prefs['home:legal'] (`htSave`); standard = HT_STD.legal.
- Page PINs (owner, 2026-11-16: "PIN numbers tied to logins for certain pages ... everytime he goes to that page, he should have to type it in. 4 numbers
  ... I can reset their PINs ... lock after 5 wrong attempts"): `routes/pins.ts`. One PIN per login (`user_pins`, hashed), chosen the first time a PIN page
  opens, typed on every visit; 5 wrong in a row locks it; only the Architect resets it (Logins, the person's panel: `pinLine`, `POST /dash/pin/reset/:uid`);
  set/lock/reset logged with logAccess. Typing it gives a pass (auth.ts `signPinPass`, 4 h, stops on reset/lock) sent as X-Bobcat-Pin by the page's fetch
  wrapper (`PIN.pass`), dropped when they leave (go/showLanding/signOut). Server: `needPin(area)` on the area's router (index.ts) + `pinUnlocked(uid)`
  (Legal's reach in access.ts needs it too). Pages with a PIN: `PIN_AREAS` = Legal (the whole company: `chooseCompany` asks; the incident panel's Legal
  box has Type your PIN; Legal's Home tiles show only inside Legal) and Bids (owner 2026-11-16; MODULES `pin: 'bids'`, go() asks; Home's Upcoming bids tile shows a lock). Project Management (`/dash/projects`, `/dash/bid-projects`) and Job Costing (`/dash/job-costs`) (owner 2026-11-18, the same PIN; the job page's Project and Job costing cards show Type your PIN). One PIN per login opens them all. Ask the dashboard's job costing look-up is offered only with the PIN pass (`pinUnlocked`, agent/ask.ts; security check 2026-11-19). A new PIN page: a PIN_AREAS entry, needPin on its router, the page asks with
  `pinAsk(area)`, and anything else that calls its router must handle `e.pin`. Access test checks no PIN = 423, someone else's pass, the lock, the reset.
- Buttons (owner, 2026-11-12): anything that does something is a button (`btn sm`, or `<a href="#" class="btn sm">`), never an
  underlined text link; plain links are only for names and numbers you open (a job number, a person). Side by side, no dots between.
- Colors are CSS variables in three theme blocks (light, dark media query, `[data-theme=dark]`); add new ones to all three.
- Don't show where data came from on OQ screens (user rule).
- Security headers are set for every response in `server/src/index.ts` (Content-Security-Policy, no framing, nosniff, HSTS on
  the live server). The page may only load from this site plus Google Fonts: a new outside script, style, font, image or
  API call must be added to the CSP there or the browser blocks it. No CORS (only the site's own pages call the server).
- Scripts (check-up, 2026-11-17): the policy allows this site's files and index.html's inline `<script>` by its sha256 (worked out at start,
  index.ts `scriptHashes`), never 'unsafe-inline': no inline handlers (`onclick="..."`), no `<script>` written into another window (print with
  `printWhenReady(w)`). A 3D model is shown from `/model-view/<id>/<ticket>` (models.ts `modelView`, its own policy), not srcdoc.
- The deploy test loads the page in a simulated browser (jsdom, test/access.test.ts end): signed in, Choose a company, a company's Home; any
  script error fails the deploy (2026-11-17: a const used before its line stopped the live page on "Loading").
- The server refuses to start in production without its own `JWT_SECRET` (auth.ts); never set it to the dev key.
- Everyone picks a new password (owner, 2026-11-20: "if i need to change everyone's password at once"): Logins > Sign-in security, the Architect only
  (`POST /dash/logins/new-passwords`, confirm "NEW PASSWORDS"; `/cancel` takes it back): every password login (on, not Microsoft-only, not the presser)
  gets `users.pw_change` + `endSignIns`, logged. While the flag is on, `requireAuth` answers 428 {pwChange} to everything but GET /dash/me and
  /dash/me/password; the page (`api()` on 428, `start()` on me.user.pwChange) shows `pwScreen(true)`. `POST /dash/me/password` {next, current}: 8+ chars,
  not the username, not the old one; current needed unless asked; ends their other sign-ins and returns a new token. "Password" next to Sign out
  (`data-mypw`) = Change my password (`pwScreen(false)`). Access test block "everyone picks a new password".
- Sign-ins end at once (check-up, 2026-11-17): `requireAuth` refuses a login that's turned off, dismissed or merged away, and a sign-in older than
  `users.tokens_after`; a new way of resetting a password or two-step sign-in must call `endSignIns(uid)`. Only the Architect changes the Architect's
  record, dismisses or moves a full-access login, merges into a full-access record, or moves a username/password in a merge; `isArchitect`'s
  fallback (full access = Architect) applies only before anyone was ever made the Architect. Inside OQs, Jobs and Employees are view only.
- Sign-in answers (check-up, 2026-11-17): a made-up username and a wrong password get the same words and the same bcrypt time; 30 wrong
  passwords in 15 minutes from one address (the last X-Forwarded-For entry, Caddy's) make that address wait (routes/auth.ts `ipBlocked`).
- Speed (check-up, 2026-11-17): the time history starts at `archiveBefore()` (dash.ts: the first of the month 15 months back, never before
  2026-01-01; part of the cached copy's `tv`); the page's 30-second check asks `/dash/live?win=1` and gets only the last 6 weeks of typed time
  (`from`), keeping the older lines it has; Needs your attention reuses a week's numbers 20 s (`weekDataSoon`, forgotten on every save, like Payroll).
- "Today" on the server is `centralToday()` (shared.ts), never the UTC ISO date, a fixed hour shift or SQLite date('now') (the check-up, 2026-11-17;
  test/rules.test.ts fails on them). Background jobs: an unhandled promise rejection is logged, not fatal (index.ts); the mail checker
  listens for connection errors and stars an email it can't read instead of stopping (agent/mail.ts).
- Safety workbook (Legal's loader, check-up 2026-11-17): read by heading, not position. `layout()` in legal.ts remembers each tab's headings at
  the columns read the first time (meta `legal_wb_heads`), follows a heading that moved (said in the preview) and refuses a tab whose heading is gone.
- Import log (owner, 2026-11-19: "in the same way the failed sign on panel looks"): importTime.ts `import_log` (loads, failed checks/loads, undos;
  `logged(kind, fn)` wraps the time/jobs/team loaders, `logImport` on undo) + the older time_imports/team_imports rows; `GET /dash/import/log`.
  Page `importLog()` / `importLogDrawer()`: a card like Logins' Sign-in security (Loads / Failed tries / Undone tiles, last 30 days) + the log panel.
  A new kind of import on that page goes through `logged()`.
- Daily Safety Audits (owner, 2026-11-19: "the safety guys to be able to edit their own entries"): audits.ts `mineAudit` (created_by_id) + Change on Audits
  changes the audit, adds and takes off its files, any time; void/bring back/delete stay full access. Every change keeps the row before in `audit_edits`.
- Invoice rates are per fiscal year (Oct 1 - Sep 30): `rates(date)` in invoices.ts; saving a new `fy` keeps the old set in meta `invoice_rates_years`.
- Keep the person's place (owner, 2026-11-20: "Anywhere that a line expands to more info, keep the screen on that. dont send it to the top"): a click
  that opens/closes a line or shows more lines and redraws a list goes through `keepPlace(fn)` (index.html, by fieldSave): the page, the side panel and
  every `.tablewrap` (each scrolls on its own, so a redraw resets it) are put back after fn, also after an async fn, and again 80 ms later. Used by the
  Lineup calendar, pay lines, Payroll Approval cards, Bore Logs groups, every Show more, a project's Show all days. Better still: open the line in place
  (insert the rows after it, like Payroll Approval's table).
- Spreadsheet downloads: every CSV cell goes through `csvCell()` (index.html, next to `saveBlob`), which defuses cells starting with = + - @.
- Background jobs (Document Inbox mail, phone notifications, payroll checker, geocoder) start only on the REAL server: `src/primary.ts`
  asks the public address (`/health/self`) for this process's random id; a restored copy hears the live server's id and stays quiet
  (rechecks every 5 min; no answer for 10 min = start anyway). Not in development. New background jobs go inside `whenPrimary` in index.ts.

## Enforced by hooks (`.claude/settings.json`, scripts in `.claude/hooks/`)
- `guard.js` (PreToolUse) refuses: anything on X:, `SELECT * FROM users` in a command, printing or reading secrets
  (env, `.env`, `docker inspect`), running `set-secret.ps1`, and `deploy.ps1` unless the owner's own message said "go" in
  the last 2 hours (`go.js`, UserPromptSubmit, records it in `.claude/state/`). Don't work around a block; ask the owner.
- `checks.js` (Stop) runs the checks below whenever server code or index.html changed, and sends Claude back until they pass.
- Skills: `/deploy` (deploy, confirm, push) and `/test-copy` (local server on a copy of test data, test logins).

## Access and Money tests (`server/test/access.test.ts`, `npm run test:access`, about a minute)
- Builds a made-up company in a temp folder (Alpha Co areas A01/A02, Beta Co; never real data), starts the server on it and signs in as
  full access, an estimator (Money), the Permits team, an A01 superintendent and foreman, a Beta-only office login, an employee, a turned-off
  and an inactive login. It asks every GET address the app has (read from `app._router`, so new routes are covered automatically), the ones
  with an id or date filled with each made-up job/permit/person, in each company. Planted markers (`MARK`: odd dollar amounts, odd hours,
  CANARY words in jobs, permits, notes, file names and people) must never show for a login whose `forbid` lists them; full access must see
  all of them (else the test itself is broken). Also: no sign-in -> 401 on every /dash address, no 500s, view-only can't change, previews
  and Logins are the Architect's.
- `azure/deploy.ps1` runs it first and deploys nothing if it fails; `-SkipTests` leaves it out for wording/name/layout-only changes (owner, 2026-11-12). A new kind of data that one login mustn't see: plant a marker for it.
  A rule changed on purpose: change `forbid` or add to `EXPECT` (with the reason) in the same commit.
- Checked by breaking access.ts on purpose (everyone sees money; every company; every job's files): each was caught (2026-11-12).

## Editing and checking
- Edits to the big files are usually small exact-string patches (a Python script with `assert s.count(a) == 1`,
  preserving the file's line endings). Shell heredocs can turn `\b` into a literal backspace — after any shell-written
  patch run `grep -c $'\x08' server/web/index.html` (must be 0).
- After changes:
  - `cd server && npx tsc --noEmit`
  - extract the largest `<script>` from index.html to a temp file and `node --check` it.
- Local test server: `DATA_DIR=<a test folder, never live data>`, `JWT_SECRET=dev-only-secret-change-me`, `PORT=4010`,
  `npx tsx src/index.ts`. Restart after editing index.html. Test tokens: `jwt.sign({id, amr: 'mfa'}, secret)` (amr must
  be the string "mfa"). The browser keeps the token in localStorage `bobcat-token`.
  PDF reading (pdf-parse) fails under tsx ("bad XRef entry"): to test a PDF reader, `npm run build` and run `node dist/index.js` instead.
  Give pdf-parse a plain Uint8Array copy, never a Node Buffer (leaks.ts `pagesOf`): a Buffer can sit inside a shared memory block and break the read.
- Deploy: `powershell -ExecutionPolicy Bypass -File .\azure\deploy.ps1`, then check `/version` and grep the live HTML for
  the change.
  It stops first if GitHub has changes this copy lacks, or if the live version (`/srv/bobcat/deployed-commit` on the VM, written by every
  deploy: commit, clean/uncommitted, folder) isn't in this copy (owner, 2026-11-17): pull, re-check, deploy again, and push right after.
