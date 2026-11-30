import crypto from "crypto";
import express from "express";
import compression from "compression";
import path from "path";
import fs from "fs";
import "./db";
import { requireAuth, withPinPass } from "./auth";
import { pinsRouter, needPin } from "./routes/pins";
import { withRequestCompany, whoIs, seesMoney } from "./access";
import { authRouter } from "./routes/auth";
import { favoritesRouter } from "./routes/favorites";
import { dashRouter } from "./routes/dash";
import { jobCostsRouter } from "./routes/jobCosts";
import { importTimeRouter } from "./routes/importTime";
import { payrollRouter, forgetPayroll } from "./routes/payroll";
import { jobFilesRouter } from "./routes/jobFiles";
import { crewLineupRouter } from "./routes/crewLineup";
import { crewRosterRouter } from "./routes/crewRoster";
import { lineupRouter } from "./routes/lineup";
import { permitsRouter } from "./routes/permits";
import { permitCoScope } from "./permitCo";
import { tcpRouter } from "./routes/tcp";
import { permitRequestsRouter } from "./routes/permitRequests";
import { jobRequestsRouter } from "./routes/jobRequests";
import { attentionRouter } from "./routes/attention";
import { reportsRouter } from "./agent/reports";
import { bidsRouter } from "./routes/bids";
import { inboxRouter, resumePending } from "./agent/inbox";
import { askRouter } from "./agent/ask";
import { startMailAgent } from "./agent/mail";
import { startPayrollChecker } from "./payrollCheck";
import { notifyRouter } from "./routes/notify";
import { startAttentionPush } from "./routes/attention";
import { addSelfCheck, whenPrimary } from "./primary";
import { approvalRouter, marksRouter, forgetWeeks, plTabsOnce } from "./routes/approval";
import { backupRouter } from "./routes/backup";
import { reportExportRouter } from "./routes/reportExport";
import { timeChangesRouter } from "./entryChanges";
import { timeDupesRouter } from "./routes/timeDupes";
import { fleetRouter } from "./routes/fleet";
import { incidentsRouter } from "./routes/incidents";
import { auditsRouter } from "./routes/audits";
import { jsasRouter } from "./routes/jsas";
import { safetyRouter, safetyDocView } from "./routes/safety";
import { boreLogsRouter } from "./routes/boreLogs";
import { fieldTicketsRouter } from "./routes/fieldTickets";
import { jobMapsRouter } from "./routes/jobMaps";
import { soilsRouter } from "./routes/soils";
import { projectsRouter } from "./routes/projects";
import { bidProjectsRouter } from "./routes/bidProjects";
import { perFootRouter } from "./routes/perFoot";
import { giftsRouter } from "./routes/gifts";
import { pipeTimeRouter } from "./routes/pipeTime";
import { invoicesRouter } from "./routes/invoices";
import { leaksRouter } from "./routes/leaks";
import { oqRouter } from "./routes/oq";
import { modelsRouter, modelView } from "./routes/models";
import { fileStream } from "./docFiles";
import { startVideoCopies } from "./videoCopy";
import { legalRouter } from "./routes/legal";
import { mapsRouter, startGeocoder } from "./maps";
import { drawMajorAsBuilt, addMajorConstructionOrder, fileMajorDocs } from "./asbuiltMajor";
import { db } from "./db";

const app = express();
/* Security headers on everything the server sends (the security review, 2026-11-06). Pages only run code from this site (the page's own
   script is inline), styles and fonts also from Google Fonts, pictures from here or made in the page (data:/blob:), and nothing can show
   this site inside another one. File downloads set their own stricter policy, which replaces this one. On the live server, browsers are
   also told to always use HTTPS. Cross-site requests aren't allowed (no CORS headers): only this site's own pages talk to it. */
const LIVE = process.env.NODE_ENV === "production";
/* Scripts (the check-up, 2026-11-17): only this site's files and the page's own inline script, named by its sha256 below (worked out from
   index.html at start), no 'unsafe-inline'. So even if some text slipped through unescaped one day, a script hidden in it wouldn't run.
   A new inline <script> in index.html is picked up by itself; inline handlers (onclick="...") don't run: set them from the script. */
let scriptHashes: string[] = [];
const cspOf = () => [
  "default-src 'self'", `script-src 'self'${scriptHashes.map((h) => ` 'sha256-${h}'`).join("")}`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com", "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self'",
  "frame-src 'self' blob:", "worker-src 'self' blob:", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
  ...(LIVE ? ["upgrade-insecure-requests"] : []),
].join("; ");
let CSP = cspOf();
app.use((_req, res, next) => {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "microphone=(), payment=(), usb=()");
  if (LIVE) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  next();
});
app.disable("x-powered-by");
app.use(compression());
const jsonBody = express.json({ limit: "10mb" }); // a JSA with its drawn signatures runs to a few hundred KB
app.use((req, res, next) => (req.path === "/dash/bids/read" ? next() : jsonBody(req, res, next))); // a bid packet to read can be bigger: bids.ts reads its own body (45 MB)
// a payroll build is reused for a few seconds (payroll.ts); any change anywhere (every request that isn't a read) throws them away
app.use((req, _res, next) => { if (req.method !== "GET" && req.method !== "HEAD") { forgetPayroll(); forgetWeeks(); } next(); });

app.get("/health", (_req, res) => res.json({ ok: true }));
addSelfCheck(app); // "am I the real server?" (primary.ts)
// the company the page is showing, for logins held to some companies (access.ts)
app.use((req, _res, next) => { let n = ""; try { n = decodeURIComponent(String(req.headers["x-bobcat-company"] || "")); } catch { /* none */ } withRequestCompany(n.slice(0, 80), () => withPinPass(String(req.headers["x-bobcat-pin"] || ""), next)); }); // (and the page PIN pass: auth.ts, routes/pins.ts)

// READ_ONLY=1 while the data is being copied to a new server: pages and reports still open and sign-in and backups work,
// but nothing can be saved, so nothing entered during the copy is lost.
const readOnly = process.env.READ_ONLY === "1";
if (readOnly) app.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS" || req.path.startsWith("/auth") || req.path.startsWith("/backup")) return next();
  res.status(503).json({ error: "The dashboard is moving to its new server. Nothing can be saved for the next few minutes; try again shortly." });
});

app.use("/auth", authRouter);
app.use("/backup", backupRouter); // checks its own sign-in: a full-access login, or the nightly copy's BACKUP_KEY
app.use("/favorites", requireAuth, favoritesRouter);
/* Job Costing, the Document Inbox, Invoices and Bids (prices; the owner, 2026-11-11: "If they dont have access to the money, they shouldnt see the bid page at all") are all money: closed at the door for a login without the Money tag (full access or a role
   with it), whatever each route checks (the owner, 2026-11-11: "The only people that should be able to see anything with money are full access,
   estimator, and eventually accounting roles"). Areas with some money (Payroll, Payroll Approval, Fleet) check it per answer. */
const requireMoney: express.RequestHandler = (req, res, next) => (seesMoney(req.user ? whoIs(req.user.id) : null) ? next()
  : res.status(403).json({ error: "This shows money (costs, pay, invoices or bid amounts). Only full access and roles with the Money tag see it." }));
app.use("/dash/job-costs", requireAuth, requireMoney, needPin("costing"), jobCostsRouter);
app.use("/dash/import", requireAuth, importTimeRouter);
app.use("/dash/job-files", requireAuth, jobFilesRouter);
app.use("/dash/crew-lineup", requireAuth, crewLineupRouter);
app.use("/dash/crew-roster", requireAuth, crewRosterRouter); // the crew board: who is on which crew now, moved by hand (routes/crewRoster.ts)
app.use("/dash/lineup", requireAuth, lineupRouter);
app.use("/dash/permits", requireAuth, permitCoScope, permitsRouter); // each company's own permits (permitCo.ts)
app.use("/maps", mapsRouter); // map pictures for the Permits map: checks its own pass (see maps.ts)
app.use("/dash/permit-requests", requireAuth, permitCoScope, permitRequestsRouter);
app.use("/dash/notify", requireAuth, notifyRouter); // announcements and phone notifications (routes/notify.ts, push.ts)
app.use("/dash/tcp", requireAuth, permitCoScope, tcpRouter); // Traffic Control: setups, asks, the barricade rent check (routes/tcp.ts)
app.use("/dash/time-changes", requireAuth, timeChangesRouter); // every change to a time line: who, when, from/to (entryChanges.ts; full access)
app.use("/dash/report-export", reportExportRouter); // Download reports (full access): checks its own sign-in; the .zip goes by a one-use ticket like Backups
app.use("/dash/job-requests", requireAuth, permitCoScope, jobRequestsRouter); // new jobs sent in by supers, entered by the office (2026-11-10)
app.use("/dash/email-reports", requireAuth, reportsRouter); // reports emailed to the Document Inbox (its Reports tab, 2026-11-11)
app.use("/dash/attention", requireAuth, permitCoScope, attentionRouter); // "Needs your attention" on Home (2026-11-11); in the page's company like permits
app.use("/dash/bids", requireAuth, requireMoney, needPin("bids"), bidsRouter); // the bid schedule and job packets (2026-11-10)
app.use("/dash/inbox", requireAuth, requireMoney, inboxRouter);
app.use("/dash/ask", requireAuth, askRouter); // Ask the dashboard (agent/ask.ts): each look-up checks the asker's own access
if (!readOnly) plTabsOnce(); // Pipeline by customer: keeps any week already approved on the old buttons, once (approval.ts, 2026-11-18)
app.use("/dash/approval", requireAuth, approvalRouter);
app.use("/dash/day-marks", requireAuth, marksRouter);
if (!readOnly) whenPrimary(() => { resumePending(); startVideoCopies(); startMailAgent(); startPayrollChecker(); startAttentionPush(); startGeocoder(); setTimeout(() => { fileMajorDocs(); void drawMajorAsBuilt().then(addMajorConstructionOrder); }, 20e3); }); // only on the real server, not a restored copy (primary.ts) // the Major St. as-built on its job's map, once (2026-11-10)
app.use("/dash/payroll", requireAuth, payrollRouter);
app.use("/dash/time-dupes", requireAuth, timeDupesRouter);
app.use("/dash/fleet", requireAuth, fleetRouter);
app.use("/dash/incidents", requireAuth, incidentsRouter);
app.use("/dash/audits", requireAuth, auditsRouter);
app.use("/dash/jsas", requireAuth, jsasRouter);
app.use("/dash/safety", requireAuth, safetyRouter); // the Safety documents button: the library of manuals and the safety forms (routes/safety.ts, 2026-11-18)
app.get("/safety-doc/:id/:t/:name", safetyDocView); // a library PDF in the browser's own viewer, by a 2-hour pass from /dash/safety/docs/:id/open
app.use("/dash/invoices", requireAuth, requireMoney, invoicesRouter); // the owner's own invoice builder (only the logins in meta invoice_users)
app.use("/dash/job-map", requireAuth, jobMapsRouter); // pipe routes and welds / tie-ins drawn on each job's map
app.use("/dash/soils", requireAuth, soilsRouter); // the USDA soil layer on the job map and the RoboBid builder (src/soils.ts, 2026-11-30)
app.use("/dash/pipe-time", requireAuth, pipeTimeRouter); // Pipeline's week calendar on Time Entry: days tapped for a crew, the daily ticket, per diem asks for payroll (2026-11-18)
app.use("/dash/bid-projects", requireAuth, needPin("projects"), bidProjectsRouter);
app.use("/dash/per-foot", requireAuth, needPin("projects"), perFootRouter); // Poly's Per Foot and Neighborhood Replacement jobs: weekly updates, scope footage, price list (routes/perFoot.ts, 2026-11-19)
app.use("/dash/gifts", requireAuth, giftsRouter); // Logins: things given person by person on top of their access, full access too (the Architect; routes/gifts.ts, 2026-11-18) // bid jobs on Project Management, by bid list (routes/bidProjects.ts, 2026-11-18)
app.use("/dash/projects", requireAuth, needPin("projects"), projectsRouter); // Pipeline projects: footage by step, schedule, milestones, change orders (routes/projects.ts, 2026-11-17)
app.use("/dash/bore-logs", requireAuth, boreLogsRouter); // the drilling team's bore logs (Poly Distribution)
app.use("/dash/field-tickets", requireAuth, fieldTicketsRouter); // Poly's leak field tickets from Time Entry, like Bore Logs: by job / by foreman, approved by supers (2026-11-30)
app.use("/dash/leaks", requireAuth, leaksRouter); // Atmos leak sheets to jobs (office)
app.use("/dash/pin", requireAuth, pinsRouter); // page PINs: choose, type, the Architect resets (routes/pins.ts)
app.use("/dash/legal", requireAuth, needPin("legal"), legalRouter); // Legal: injury rates (OSHA 300) and corrective actions (the Architect and the logins given it: access.ts canLegal)
app.get("/file-stream/:folder/:fid(\\d+)/:t", fileStream); // a record's file (a video) in pieces, by a 4-hour link for that file (docFiles.ts; the owner, 2026-11-18)
app.get("/model-view/:id/:t", modelView); // a model's own page in its sandboxed frame, by a 30-minute ticket (models.ts; the check-up, 2026-11-17)
app.use("/dash/models", requireAuth, modelsRouter); // 3D job models (the Architect and the logins in meta model_users)
app.use("/dash/oq", requireAuth, oqRouter); // the OQ tracker (admins only for now)
app.use("/dash", requireAuth, dashRouter);

// The web dashboard lives in ../web (plain files, no build step).
const publicDir = path.join(__dirname, "..", "web");
if (fs.existsSync(publicDir)) {
  /* The page's version (the user asked 2026-11-05 for an end to Ctrl+F5 after each update): a hash of index.html, written into the page
     (__BOBCAT_VERSION__) and sent by /version. An open page asks every few minutes and, when it differs, offers a Refresh. */
  const indexFile = path.join(publicDir, "index.html"), raw = fs.readFileSync(indexFile, "utf8");
  const rulebook = fs.readFileSync(path.join(publicDir, "rules.js"), "utf8"); // the shared rules the page loads (web/rules.js): a change to them is a new version too
  const version = crypto.createHash("sha1").update(raw).update(rulebook).digest("hex").slice(0, 12), page = raw.replace("__BOBCAT_VERSION__", version);
  // the page's own inline scripts, as the browser reads them (line breaks as LF), for the security policy above
  scriptHashes = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => crypto.createHash("sha256").update(m[1].replace(/\r\n?/g, "\n")).digest("base64"));
  CSP = cspOf();
  app.get("/version", (_req, res) => { res.set("Cache-Control", "no-store"); res.json({ v: version }); });
  const sendPage = (_req: express.Request, res: express.Response) => { res.set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", ETag: `"${version}"` }); res.send(page); };
  app.get(["/", "/index.html"], sendPage);
  app.use(express.static(publicDir, { setHeaders: (res, f) => { if (path.basename(f) === "rules.js") res.setHeader("Cache-Control", "no-cache"); } })); // the rulebook: always checked for a newer copy
  app.use("/vendor/gridstack", express.static(path.dirname(require.resolve("gridstack")), { maxAge: "30d" })); // Home's drag-and-resize grid (npm gridstack)
  app.use("/vendor/leaflet", express.static(path.dirname(require.resolve("leaflet/dist/leaflet.js")), { maxAge: "30d" })); // the map library (npm leaflet)
  app.get("*", sendPage);
}

/* (SEED_IMPORT, the first deploy's one-time data load from server/seed, was taken out in the check-up, 2026-11-17: a load for the first deploy only.) */
/* (PROVISION_LOGIN, PROVISION_STANDING, PROVISION_WELDER_AMOUNT and PROVISION_ADMIN, one-time switches from the first weeks, were taken out
   in the check-up, 2026-11-17: two of them made logins and full admins from a server setting, outside Logins and its history. Logins are
   made on the Logins page; per diem amounts on Payroll settings.) */

/* A background job's promise that fails with nobody catching it would stop the whole server (Node's default); it's written to the log
   instead, so one bad email, map lookup or phone notification can't take the dashboard down (the check-up, 2026-11-17). */
process.on("unhandledRejection", (e) => { console.error("A background job failed (the server kept running):", e instanceof Error ? e.stack || e.message : e); });

const PORT = Number(process.env.PORT) || 4000;
export { app }; // the access tests read every address from it (test/access.test.ts)
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Time entry API listening on http://0.0.0.0:${PORT}`);
});
